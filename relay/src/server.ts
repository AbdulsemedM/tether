import { createServer, type Server } from "node:http";
import { randomInt } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { PROTOCOL_VERSION, decodeFrame, type ClientFrame, type RelayFrame, type PushHint, type ErrorCode } from "@tether/protocol";
import { Store, peerInfo, type Device } from "./store.ts";
import { sendPush } from "./push.ts";
export { fcmSender } from "./push.ts";

export interface RelayOptions {
  port: number;
  host?: string;
  dataDir: string;
  /** Replaced in tests. */
  push?: (token: string, hint: PushHint) => Promise<void>;
  /**
   * Send through Firebase directly (see fcmSender in push.ts). Used for phones that registered a
   * Firebase token; others still go through Expo's push service.
   */
  fcm?: (fcmToken: string, hint: PushHint) => Promise<void>;
  log?: (...a: unknown[]) => void;
  /** Only accept connections from these addresses (e.g. Tailscale + loopback when the relay runs on a PC). */
  allow?: (ip: string) => boolean;
}

/** Loopback or Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48). For a relay embedded in the PC agent. */
export function isLoopbackOrTailscale(ip: string): boolean {
  const a = ip.replace(/^::ffff:/i, "");
  if (a === "127.0.0.1" || a === "::1") return true;
  const m = a.match(/^100\.(\d+)\./);
  if (m) return Number(m[1]) >= 64 && Number(m[1]) <= 127;
  return /^fd7a:115c:a1e0:/i.test(a);
}

const PAIR_CODE_TTL = 10 * 60_000;
const MAX_FAILED_CLAIMS = 5;
// No 0/O/1/I/L: codes may be typed by hand when a camera isn't handy.
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

type Conn = WebSocket & { alive?: boolean; device?: Device; failedClaims?: number };

export function startRelay(o: RelayOptions): Promise<{ server: Server; close: () => Promise<void> }> {
  const log = o.log ?? ((...a: unknown[]) => console.log(new Date().toISOString(), ...a));
  const push = o.push ?? sendPush;
  const store = new Store(o.dataDir);
  /** deviceId → its live connection (one per device; a new one replaces the old). */
  const live = new Map<string, Conn>();
  /** pairing code → agent that asked for it */
  const codes = new Map<string, { agent: string; expiresAt: number }>();

  const server = createServer((req, res) => {
    if (req.url === "/health") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, v: PROTOCOL_VERSION }));
    res.writeHead(404).end();
  });
  // Drop disallowed peers at the TCP level, before HTTP or WebSocket parsing.
  if (o.allow) server.on("connection", (sock) => !o.allow!(sock.remoteAddress ?? "") && sock.destroy());
  const wss = new WebSocketServer({ server, maxPayload: 1 << 20 });

  const send = (ws: WebSocket | undefined, f: RelayFrame) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(f));
  };
  const fail = (ws: Conn, code: ErrorCode, message: string, close = false) => {
    send(ws, { t: "error", code, message });
    if (close) ws.close(4000, code);
  };

  function newCode(): string {
    let c = "";
    for (let i = 0; i < 8; i++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    return `${c.slice(0, 4)}-${c.slice(4)}`;
  }

  function announce(d: Device, online: boolean) {
    for (const p of store.peersOf(d.deviceId)) send(live.get(p.deviceId), { t: "presence", peer: d.deviceId, online });
  }

  function online(ws: Conn, d: Device) {
    const prev = live.get(d.deviceId);
    if (prev && prev !== ws) prev.close(4001, "replaced");
    ws.device = d;
    live.set(d.deviceId, ws);
    send(ws, { t: "ready", deviceId: d.deviceId, peers: store.peersOf(d.deviceId).map((p) => peerInfo(p, live.has(p.deviceId))) });
    announce(d, true);
    log(`${d.role} ${d.deviceId.slice(0, 6)} (${d.name}) online`);
  }

  function handle(ws: Conn, f: ClientFrame) {
    const me = ws.device;
    if (!me) {
      if (f.t !== "register" && f.t !== "hello") return fail(ws, "unauthorized", "Send hello or register first.", true);
      if (f.v !== PROTOCOL_VERSION) return fail(ws, "version", `Relay speaks protocol v${PROTOCOL_VERSION}, you sent v${f.v}. Update.`, true);
      if (f.t === "register") {
        if ((f.role !== "agent" && f.role !== "app") || typeof f.publicKey !== "string" || f.publicKey.length !== 44)
          return fail(ws, "bad_frame", "register needs role and a 32-byte base64 publicKey.", true);
        const { device, token } = store.register(f.role, String(f.name ?? f.role), f.publicKey);
        send(ws, { t: "registered", deviceId: device.deviceId, token });
        return online(ws, device);
      }
      const d = store.authenticate(String(f.deviceId), String(f.token));
      if (!d) return fail(ws, "unauthorized", "Unknown device or wrong token. Register again.", true);
      return online(ws, d);
    }

    switch (f.t) {
      case "ping":
        return send(ws, { t: "pong" });

      case "pair.start": {
        if (me.role !== "agent") return fail(ws, "bad_frame", "Only agents create pairing codes.");
        for (const [c, v] of codes) if (v.agent === me.deviceId || v.expiresAt < Date.now()) codes.delete(c);
        const code = newCode();
        const expiresAt = Date.now() + PAIR_CODE_TTL;
        codes.set(code, { agent: me.deviceId, expiresAt });
        return send(ws, { t: "pair.code", code, expiresAt });
      }

      case "pair.claim": {
        if (me.role !== "app") return fail(ws, "bad_frame", "Only apps claim pairing codes.");
        const code = String(f.code).toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/^(.{4})(.{4})$/, "$1-$2");
        const c = codes.get(code);
        if (!c || c.expiresAt < Date.now()) {
          ws.failedClaims = (ws.failedClaims ?? 0) + 1;
          return fail(ws, ws.failedClaims >= MAX_FAILED_CLAIMS ? "rate_limited" : "bad_code", "That code is wrong or expired. Make a new one on the PC.", ws.failedClaims >= MAX_FAILED_CLAIMS);
        }
        codes.delete(code); // single use
        const agent = store.get(c.agent);
        if (!agent) return fail(ws, "bad_code", "That PC is no longer registered.");
        store.pair(agent.deviceId, me.deviceId);
        send(ws, { t: "paired", peer: peerInfo(agent, live.has(agent.deviceId)) });
        send(live.get(agent.deviceId), { t: "paired", peer: peerInfo(me, true) });
        log(`paired agent ${agent.deviceId.slice(0, 6)} with app ${me.deviceId.slice(0, 6)}`);
        return;
      }

      case "push.token":
        if (me.role !== "app" || typeof f.token !== "string") return fail(ws, "bad_frame", "Only apps register push tokens.");
        return store.setPushToken(me.deviceId, f.token.slice(0, 200), typeof f.fcmToken === "string" ? f.fcmToken.slice(0, 400) : undefined);

      case "unpair":
        store.unpair(me.deviceId, String(f.peer));
        send(live.get(String(f.peer)), { t: "unpaired", peer: me.deviceId });
        return send(ws, { t: "unpaired", peer: String(f.peer) });

      case "send": {
        const to = String(f.to);
        if (!store.arePaired(me.deviceId, to)) return fail(ws, "not_paired", "You aren't paired with that device.");
        if (typeof f.box?.nonce !== "string" || typeof f.box?.data !== "string") return fail(ws, "bad_frame", "send needs a sealed box.");
        const target = live.get(to);
        if (target) return send(target, { t: "msg", from: me.deviceId, box: { nonce: f.box.nonce, data: f.box.data } });
        // Offline app: wake the phone if the agent asked for it. The message itself isn't queued;
        // the app asks for a fresh snapshot when it reconnects.
        const dev = store.get(to);
        if (f.push && dev?.role === "app" && (dev.pushToken || dev.fcmToken)) {
          const hint: PushHint = {
            title: String(f.push.title).slice(0, 100),
            body: String(f.push.body).slice(0, 200),
            category: f.push.category,
            sessionId: f.push.sessionId,
            waiterId: f.push.waiterId,
          };
          // Firebase directly when we can (notification gets its action buttons), else Expo.
          const sent = o.fcm && dev.fcmToken ? o.fcm(dev.fcmToken, hint) : dev.pushToken ? push(dev.pushToken, hint) : Promise.resolve();
          sent.catch((e) => log("push failed:", e?.message ?? e));
        }
        return;
      }

      default:
        return fail(ws, "bad_frame", "Unknown frame.");
    }
  }

  wss.on("connection", (ws: Conn) => {
    ws.alive = true;
    ws.on("pong", () => (ws.alive = true));
    ws.on("message", (raw) => {
      const f = decodeFrame<ClientFrame>(raw.toString());
      if (!f) return fail(ws, "bad_frame", "Frames are JSON objects with a string t.");
      try {
        handle(ws, f);
      } catch (e) {
        log("frame error:", e);
        fail(ws, "internal", "Relay error.");
      }
    });
    ws.on("close", () => {
      const d = ws.device;
      if (d && live.get(d.deviceId) === ws) {
        live.delete(d.deviceId);
        announce(d, false);
        log(`${d.role} ${d.deviceId.slice(0, 6)} offline`);
      }
    });
  });

  // Drop connections that stopped answering pings (phone went to sleep, network changed…).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients as Set<Conn>) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 30_000);

  return new Promise((resolve) => {
    server.listen(o.port, o.host ?? "0.0.0.0", () => {
      log(`Tether relay listening on ${o.host ?? "0.0.0.0"}:${o.port}`);
      resolve({
        server,
        close: () =>
          new Promise<void>((r) => {
            clearInterval(heartbeat);
            for (const ws of wss.clients) ws.terminate();
            wss.close();
            store.flush();
            server.close(() => r());
          }),
      });
    });
  });
}
