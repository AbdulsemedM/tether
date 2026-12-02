/**
 * Link to the Tether mobile app, through the relay.
 *
 * Two ways to reach a relay:
 *  - RELAY_URL: a relay hosted elsewhere (VPS…). The agent only connects out; no port is opened.
 *  - RELAY_EMBEDDED=1: the relay runs inside this process (no extra RAM for a second process) and
 *    accepts only loopback and Tailscale addresses, so the phone reaches it over your tailnet.
 * Either way the agent talks to paired phones with end-to-end encrypted messages. The app sees the
 * same waiters (replies, permissions, questions) as Telegram; whichever answers first wins.
 */
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { hostname, networkInterfaces, platform } from "node:os";
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION, decodeFrame, generateKeyPair, seal, open, pairingUrl, fingerprint,
  type AgentMessage, type AppMessage, type ClientFrame, type RelayFrame, type KeyPair, type PeerInfo, type PushHint, type SessionView, type WaiterView,
} from "@tether/protocol";
import { DATA_DIR, loadProjects } from "./config.js";
import { state, save, onChange, recentSessions, resolveId, type Session } from "./state.js";
import { chatTitle, project, cut, toPlain } from "./format.js";
import { answerWaiter, cancelWaiters, listWaiters, log, setAway, waiterEvents, waitingKinds } from "./bot.js";
import { newSession, lateReply, stop } from "./runner.js";
import { TranscriptFollower, readTail, transcriptPath } from "./timeline.js";

// ---------- live view: one transcript follower per (phone, chat) being watched ----------

const following = new Map<string, TranscriptFollower>();
const followKey = (peer: string, sessionId: string) => `${peer}|${sessionId}`;

function startWatch(peer: string, sessionId: string) {
  // A phone watches one chat at a time: drop its other followers.
  stopWatches(peer);
  const s = state.sessions[resolveId(sessionId) ?? ""];
  if (!s) return;
  const file = transcriptPath(s.id, s.cwd, s.transcript);
  const { events, size } = readTail(file);
  sendTo(peer, { type: "timeline", sessionId, events, reset: true });
  following.set(followKey(peer, sessionId), new TranscriptFollower(file, size, (evs) => sendTo(peer, { type: "timeline", sessionId, events: evs, reset: false })));
}

/** Stop following for a phone (all chats, or one). */
function stopWatches(peer: string, sessionId?: string) {
  for (const [k, f] of following)
    if (k.startsWith(`${peer}|`) && (!sessionId || k === followKey(peer, sessionId))) {
      f.stop();
      following.delete(k);
    }
}

const EMBEDDED = process.env.RELAY_EMBEDDED === "1";
const EMBEDDED_PORT = Number(process.env.RELAY_PORT || 8790);
/** Where the agent connects. Embedded: its own relay over loopback. */
const RELAY_URL = EMBEDDED ? `ws://127.0.0.1:${EMBEDDED_PORT}` : process.env.RELAY_URL?.trim() || "";
const NAME = process.env.AGENT_NAME?.trim() || hostname();
/** Put chat titles in push notifications. Off by default: pushes go through the relay and Expo in clear text. */
const PUSH_TITLES = process.env.PUSH_SHOW_TITLES === "1";
const VERSION = "0.1.0";
const PAIR_TTL = 10 * 60_000;

interface Identity {
  keys: KeyPair;
  deviceId?: string;
  token?: string;
  /** Phones that proved they scanned our QR code. Only these can control the PC. */
  trusted: Record<string, { publicKey: string; name: string; since: number }>;
}

const FILE = join(DATA_DIR, "tether.json");

function loadIdentity(): Identity {
  if (existsSync(FILE)) return JSON.parse(readFileSync(FILE, "utf8"));
  const id: Identity = { keys: generateKeyPair(), trusted: {} };
  saveIdentity(id);
  return id;
}

function saveIdentity(id: Identity) {
  writeFileSync(FILE + ".tmp", JSON.stringify(id, null, 2));
  renameSync(FILE + ".tmp", FILE);
}

const me = loadIdentity();
let ws: WebSocket | undefined;
let ready = false;
/** deviceId → info, for peers the relay says we're paired with. */
const peers = new Map<string, PeerInfo>();
/** Pairing in progress: the code the relay gave us, the secret in our QR code, and who will tell us when it's done. */
let pending: { secret: string; expiresAt: number; resolveCode?: (code: string) => void } | undefined;
/** Paired by the relay, but not yet proven with the QR secret. */
const unproven = new Set<string>();

// ---------- views ----------

function sessionView(s: Session): SessionView {
  return {
    id: s.id,
    title: chatTitle(s),
    project: project(s),
    cwd: s.cwd,
    busy: s.busy,
    running: s.runnerActive,
    lastActive: s.lastActive,
    lastMessage: s.lastMessage ? cut(s.lastMessage, 600) : undefined,
    muted: !!s.muted,
    color: s.color ?? 0,
    waiting: waitingKinds(s.id),
  };
}

function snapshot(): AgentMessage {
  return {
    type: "snapshot",
    agent: { name: NAME, version: VERSION, platform: platform() },
    away: state.away,
    projects: Object.keys(loadProjects()),
    sessions: recentSessions(30).map(sessionView),
    waiters: listWaiters(),
  };
}

function pushFor(w: WaiterView): PushHint {
  const s = state.sessions[w.sessionId];
  const what = { reply: "finished and is waiting for you", permission: "needs your permission", question: "has a question for you" }[w.kind];
  return {
    title: NAME,
    body: PUSH_TITLES && s ? `${chatTitle(s)} ${what}` : `A chat ${what}`,
    category: w.kind,
    sessionId: w.sessionId,
    waiterId: w.id,
  };
}

// ---------- sending ----------

function frame(f: ClientFrame) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(f));
}

function sendTo(deviceId: string, msg: AgentMessage, push?: PushHint) {
  const t = me.trusted[deviceId];
  if (!t) return;
  frame({ t: "send", to: deviceId, box: seal(msg, t.publicKey, me.keys.secretKey), push });
}

/** Send to every trusted phone. With `push`, phones that are offline get a notification. */
function broadcast(msg: AgentMessage, push?: PushHint) {
  if (!ready) return;
  for (const id of Object.keys(me.trusted)) if (push || peers.get(id)?.online) sendTo(id, msg, push);
}

// ---------- handling app messages ----------

async function handleApp(from: string, m: AppMessage) {
  const reply = (req: string | undefined, ok: boolean, message: string) => req && sendTo(from, { type: "result", req, ok, message });
  const session = (id: string) => state.sessions[resolveId(id) ?? ""];
  switch (m.type) {
    case "sync":
      return sendTo(from, snapshot());
    case "session.watch":
      return startWatch(from, m.sessionId);
    case "session.unwatch":
      return stopWatches(from, m.sessionId);
    case "answer": {
      const err = answerWaiter(m.waiterId, m.answer);
      return reply(m.req, !err, err ?? "Sent.");
    }
    case "session.new": {
      const text = await newSession(m.project, m.prompt);
      return reply(m.req, text.startsWith("🚀"), toPlain(text));
    }
    case "session.send": {
      const s = session(m.sessionId);
      if (!s) return reply(m.req, false, "That chat is gone.");
      const r = await lateReply(s, m.text, m.force);
      // confirm = "this chat may be open in the Claude app"; the app can resend with force.
      return reply(m.req, !r.confirm, toPlain(r.text));
    }
    case "session.stop": {
      const s = session(m.sessionId);
      return reply(m.req, !!s && stop(s), s ? "Stopping…" : "That chat is gone.");
    }
    case "session.mute": {
      const s = session(m.sessionId);
      if (!s) return reply(m.req, false, "That chat is gone.");
      s.muted = m.muted;
      if (m.muted) cancelWaiters(s.id, "muted");
      save();
      return reply(m.req, true, m.muted ? "Muted." : "Unmuted.");
    }
    case "away.set":
      await setAway(m.on, false);
      return reply(m.req, true, m.on ? "Away mode on: chats will wait for you." : "Away mode off.");
    case "pair.proof":
      return; // handled before trust, see onMessage
  }
}

function onMessage(from: string, box: { nonce: string; data: string }) {
  const trusted = me.trusted[from];
  if (trusted) {
    const m = open<AppMessage>(box, trusted.publicKey, me.keys.secretKey);
    if (!m) return log(`tether: undecryptable message from ${from.slice(0, 6)}`);
    return void handleApp(from, m).catch((e) => log("tether: handler failed:", e));
  }
  // Not trusted yet: the only thing we accept is the proof that it scanned our QR code.
  const peer = peers.get(from);
  if (!peer || !unproven.has(from) || !pending || pending.expiresAt < Date.now()) return;
  const m = open<AppMessage>(box, peer.publicKey, me.keys.secretKey);
  if (m?.type !== "pair.proof" || m.secret !== pending.secret) {
    log(`tether: pairing proof from ${from.slice(0, 6)} was wrong; unpairing it`);
    unproven.delete(from);
    return frame({ t: "unpair", peer: from });
  }
  pending = undefined;
  unproven.delete(from);
  me.trusted[from] = { publicKey: peer.publicKey, name: cut(String(m.name || "Phone"), 40), since: Date.now() };
  saveIdentity(me);
  log(`tether: paired with ${me.trusted[from].name} (${fingerprint(peer.publicKey)})`);
  sendTo(from, snapshot());
}

function onFrame(f: RelayFrame) {
  switch (f.t) {
    case "registered":
      me.deviceId = f.deviceId;
      me.token = f.token;
      saveIdentity(me);
      return;
    case "ready":
      ready = true;
      peers.clear();
      for (const p of f.peers) peers.set(p.deviceId, p);
      // Forget phones the relay no longer pairs us with.
      for (const id of Object.keys(me.trusted)) if (!peers.has(id)) delete me.trusted[id];
      saveIdentity(me);
      log(`tether: connected to relay as ${NAME}; ${Object.keys(me.trusted).length} phone(s) paired`);
      return broadcast(snapshot());
    case "pair.code":
      pending?.resolveCode?.(f.code);
      return;
    case "paired":
      peers.set(f.peer.deviceId, { ...f.peer, online: true });
      if (pending && f.peer.role === "app") unproven.add(f.peer.deviceId);
      return;
    case "unpaired":
      stopWatches(f.peer);
      peers.delete(f.peer);
      delete me.trusted[f.peer];
      return saveIdentity(me);
    case "presence": {
      const p = peers.get(f.peer);
      if (p) p.online = f.online;
      if (f.online) sendTo(f.peer, snapshot());
      // Phone gone (closed the app, lost signal): stop reading transcripts for it.
      else stopWatches(f.peer);
      return;
    }
    case "msg":
      return onMessage(f.from, f.box);
    case "error":
      log(`tether: relay error ${f.code}: ${f.message}`);
      if (f.code === "unauthorized") {
        // The relay forgot us (e.g. its data was reset): register again next time.
        delete me.deviceId;
        delete me.token;
        saveIdentity(me);
      }
      return;
  }
}

// ---------- connection ----------

let backoff = 1000;
function connect() {
  ready = false;
  const sock = new WebSocket(RELAY_URL);
  ws = sock;
  sock.on("open", () => {
    backoff = 1000;
    if (me.deviceId && me.token) frame({ t: "hello", v: PROTOCOL_VERSION, deviceId: me.deviceId, token: me.token });
    else frame({ t: "register", v: PROTOCOL_VERSION, role: "agent", name: NAME, publicKey: me.keys.publicKey });
  });
  sock.on("message", (raw) => {
    const f = decodeFrame<RelayFrame>(raw.toString());
    if (f) onFrame(f);
  });
  sock.on("close", () => {
    if (ws !== sock) return;
    ready = false;
    setTimeout(connect, backoff).unref();
    backoff = Math.min(backoff * 2, 30_000);
  });
  sock.on("error", (e) => log(`tether: relay connection: ${e.message}`));
}

/** This PC's Tailscale IPv4 (100.64.0.0/10), if Tailscale is connected. */
function tailscaleIp(): string | undefined {
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) {
      const m = a.family === "IPv4" && a.address.match(/^100\.(\d+)\./);
      if (m && Number(m[1]) >= 64 && Number(m[1]) <= 127) return a.address;
    }
}

/** The relay URL the phone should use (goes in the QR code). */
function phoneRelayUrl(): string {
  if (process.env.RELAY_PUBLIC_URL?.trim()) return process.env.RELAY_PUBLIC_URL.trim();
  if (!EMBEDDED) return RELAY_URL;
  const ip = tailscaleIp();
  if (!ip) throw new Error("Tailscale isn't connected on this PC. Open Tailscale, sign in, then run `npm run pair` again.");
  return `ws://${ip}:${EMBEDDED_PORT}`;
}

/** Make a pairing link for the QR code (called from POST /pair, used by `npm run pair`). */
export async function startPairing(): Promise<{ url: string; code: string; fingerprint: string; expiresAt: number }> {
  if (!RELAY_URL) throw new Error("Set RELAY_EMBEDDED=1 (with Tailscale) or RELAY_URL in .env first, then restart the agent.");
  if (!ready) throw new Error("Not connected to the relay yet. Check the agent log (data/bridge.log).");
  const relay = phoneRelayUrl();
  const secret = randomBytes(18).toString("base64url");
  const expiresAt = Date.now() + PAIR_TTL;
  const code = await new Promise<string>((resolve, reject) => {
    pending = { secret, expiresAt, resolveCode: resolve };
    frame({ t: "pair.start" });
    setTimeout(() => reject(new Error("The relay didn't answer.")), 10_000).unref();
  });
  return { url: pairingUrl({ relay, code, key: me.keys.publicKey, name: NAME, secret }), code, fingerprint: fingerprint(me.keys.publicKey), expiresAt };
}

export async function startRemote() {
  if (!RELAY_URL) return log("tether: no relay configured (RELAY_EMBEDDED / RELAY_URL), the mobile app link is off");
  if (EMBEDDED) {
    try {
      // Loaded only in this mode, so a remote-relay setup doesn't carry the relay code in memory.
      const { startRelay, isLoopbackOrTailscale, fcmSender } = await import("@tether/relay");
      // data/fcm-service-account.json (never in git): send pushes straight to Firebase, so Android
      // notifications get their Allow / Deny / Reply buttons. Without it, pushes go through Expo.
      const fcm = fcmSender(process.env.FCM_SERVICE_ACCOUNT || join(DATA_DIR, "fcm-service-account.json"));
      log(`tether: pushes via ${fcm ? "Firebase directly" : "Expo push service"}`);
      await startRelay({ port: EMBEDDED_PORT, host: "0.0.0.0", dataDir: join(DATA_DIR, "relay"), allow: isLoopbackOrTailscale, fcm, log: (...a) => log("relay:", ...a) });
      log(`tether: embedded relay on port ${EMBEDDED_PORT} (loopback + Tailscale only)${tailscaleIp() ? `; phone URL ws://${tailscaleIp()}:${EMBEDDED_PORT}` : "; Tailscale not connected yet"}`);
    } catch (e) {
      return log(`tether: embedded relay failed to start: ${(e as Error).message}`);
    }
  }
  waiterEvents.on("new", (w) => broadcast({ type: "waiter.new", waiter: w }, state.sessions[w.sessionId]?.muted ? undefined : pushFor(w)));
  waiterEvents.on("end", (e) => broadcast({ type: "waiter.end", ...e }));
  // Any state change: send a fresh snapshot to online phones, at most every 1.5 s.
  let timer: NodeJS.Timeout | undefined;
  onChange.add(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      broadcast(snapshot());
    }, 1500);
  });
  connect();
}
