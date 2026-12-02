/**
 * The Tether wire protocol, shared by the PC agent, the relay and the mobile app.
 *
 * Two layers:
 *  1. Relay frames (ClientFrame / RelayFrame): what the relay reads to authenticate devices,
 *     pair them and route messages. They never carry chat content.
 *  2. App messages (AgentMessage / AppMessage): what the agent and the app say to each other.
 *     They travel inside `send` / `msg` frames as a SealedBox, encrypted end to end with
 *     NaCl box (X25519 + XSalsa20-Poly1305), so the relay only forwards ciphertext.
 *
 * Kept in one file on purpose: it is imported as TypeScript source by Node (tsx) and by
 * Metro (React Native), and a single file avoids relative-import differences between them.
 */
import nacl from "tweetnacl";
import naclUtil from "tweetnacl-util";

export const PROTOCOL_VERSION = 1;

// ============================================================================
// Relay frames
// ============================================================================

export type Role = "agent" | "app";

/** Base64 ciphertext and nonce of one end-to-end encrypted message. */
export interface SealedBox {
  nonce: string;
  data: string;
}

export interface PeerInfo {
  deviceId: string;
  /** Base64 X25519 public key, used to seal messages for this device. */
  publicKey: string;
  name: string;
  role: Role;
  online?: boolean;
}

/**
 * What the relay may show in a push notification when the app is offline. It goes through the
 * relay and Expo's push service in clear text, so keep it free of code and chat content.
 */
export interface PushHint {
  title: string;
  body: string;
  category?: WaiterKind | "done" | "error";
  sessionId?: string;
  /** Lets lock-screen action buttons (Allow / Deny / Reply) answer the right waiter. */
  waiterId?: string;
}

/** Device → relay. */
export type ClientFrame =
  /** First connection ever: the relay answers with `registered` (keep the token secret). */
  | { t: "register"; v: number; role: Role; name: string; publicKey: string }
  /** Every later connection. */
  | { t: "hello"; v: number; deviceId: string; token: string }
  /** Agent: ask for a short-lived pairing code to show as a QR code. */
  | { t: "pair.start" }
  /** App: claim a code read from the QR code. */
  | { t: "pair.claim"; code: string }
  /**
   * App: push tokens, so the relay can wake the phone. `token` is the Expo push token; `fcmToken` is
   * the raw Firebase token (Android), used when the relay sends through Firebase directly, which lets
   * the app draw the notification itself, with Allow / Deny / Reply buttons.
   */
  | { t: "push.token"; token: string; fcmToken?: string }
  | { t: "unpair"; peer: string }
  | { t: "send"; to: string; box: SealedBox; push?: PushHint }
  | { t: "ping" };

/** Relay → device. */
export type RelayFrame =
  | { t: "registered"; deviceId: string; token: string }
  /** Authenticated; lists the devices this one is paired with. */
  | { t: "ready"; deviceId: string; peers: PeerInfo[] }
  | { t: "pair.code"; code: string; expiresAt: number }
  | { t: "paired"; peer: PeerInfo }
  | { t: "unpaired"; peer: string }
  | { t: "presence"; peer: string; online: boolean }
  | { t: "msg"; from: string; box: SealedBox }
  | { t: "error"; code: ErrorCode; message: string }
  | { t: "pong" };

export type ErrorCode = "bad_frame" | "unauthorized" | "version" | "bad_code" | "not_paired" | "rate_limited" | "internal";

/** Parse a JSON frame; null when it isn't an object with a string `t`. */
export function decodeFrame<T extends { t: string }>(raw: unknown): T | null {
  try {
    const v = JSON.parse(typeof raw === "string" ? raw : String(raw));
    return v && typeof v === "object" && typeof v.t === "string" ? (v as T) : null;
  } catch {
    return null;
  }
}

// ============================================================================
// App messages (end-to-end encrypted)
// ============================================================================

export type WaiterKind = "reply" | "permission" | "question";

export interface SessionView {
  id: string;
  title: string;
  /** Last folder name of cwd. */
  project: string;
  cwd: string;
  /** Claude is working on a prompt right now. */
  busy: boolean;
  /** Being driven by the agent's own runner (started from the phone or Telegram). */
  running: boolean;
  lastActive: number;
  lastMessage?: string;
  muted: boolean;
  /** Stable colour index (0-7) so a chat looks the same everywhere. */
  color: number;
  /** What this chat is waiting on you for, if anything. */
  waiting: WaiterKind[];
}

export interface QuestionView {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

/** Something a chat is blocked on until you answer: a reply, a permission or a question. */
export interface WaiterView {
  id: string;
  sessionId: string;
  kind: WaiterKind;
  createdAt: number;
  /** reply: Claude's last message, files it changed this turn, and one-tap replies. */
  lastMessage?: string;
  filesChanged?: string[];
  quickReplies?: { label: string; text: string }[];
  /** permission: the tool and a readable summary of what it wants to do. */
  tool?: string;
  summary?: string;
  /** permission: a dangerous command (rm, git push --force…); "always allow" is not offered. */
  risky?: boolean;
  /** question: one AskUserQuestion question, `index` of `total`. */
  question?: QuestionView;
  index?: number;
  total?: number;
}

export type Answer =
  | { kind: "reply"; text: string }
  /** Let the chat stop instead of continuing. */
  | { kind: "reply"; stop: true }
  | { kind: "permission"; allow: true; /** allow this tool for the rest of the chat */ always?: boolean }
  | { kind: "permission"; allow: false; message?: string }
  | { kind: "question"; labels: string[] }
  | { kind: "question"; text: string };

/**
 * One step of a chat, read from its transcript, for the live view: something you said, something
 * Claude wrote (Markdown), or a tool call with its status and the start of its output.
 * A tool event is sent again under the same `id` when it finishes.
 */
export interface TimelineEvent {
  id: string;
  at: number;
  kind: "user" | "assistant" | "tool";
  text?: string;
  /** tool: its name, and what it's doing in a few words ("Edit auth.ts", "npm test"). */
  tool?: string;
  summary?: string;
  status?: "running" | "done" | "error";
  output?: string;
}

/** Agent → app. */
export type AgentMessage =
  /** The live view of a watched chat. `reset`: replace what you have (first batch). */
  | { type: "timeline"; sessionId: string; events: TimelineEvent[]; reset: boolean }
  | {
      type: "snapshot";
      agent: { name: string; version: string; platform: string };
      away: boolean;
      projects: string[];
      sessions: SessionView[];
      waiters: WaiterView[];
    }
  | { type: "session"; session: SessionView }
  | { type: "waiter.new"; waiter: WaiterView }
  | { type: "waiter.end"; id: string; sessionId: string; outcome: string }
  | { type: "away"; on: boolean }
  /** Answer to an AppMessage that carried `req`. */
  | { type: "result"; req: string; ok: boolean; message: string };

/** App → agent. `req` is echoed back in a `result`. */
export type AppMessage =
  /**
   * First message after pairing: proves the app scanned the QR code on the PC. The secret is in
   * the QR code only, never sent to the relay, so the relay can't pair a device of its own.
   */
  | { type: "pair.proof"; secret: string; name: string }
  | { type: "sync" }
  /** Follow a chat live (the agent reads its transcript only while someone watches). */
  | { type: "session.watch"; sessionId: string }
  | { type: "session.unwatch"; sessionId: string }
  | { type: "answer"; waiterId: string; answer: Answer; req?: string }
  | { type: "session.new"; project: string; prompt: string; req?: string }
  /** Continue a chat that isn't waiting (runs in the background on the PC). */
  | { type: "session.send"; sessionId: string; text: string; force?: boolean; req?: string }
  | { type: "session.stop"; sessionId: string; req?: string }
  | { type: "session.mute"; sessionId: string; muted: boolean; req?: string }
  | { type: "away.set"; on: boolean; req?: string };

// ============================================================================
// End-to-end encryption
// ============================================================================

export interface KeyPair {
  /** Base64. */
  publicKey: string;
  /** Base64. Never leaves the device. */
  secretKey: string;
}

/**
 * React Native has no crypto.getRandomValues by default: pass a secure source
 * (e.g. expo-crypto's getRandomBytes) before generating keys or sealing.
 */
export function setRandomSource(getRandomBytes: (n: number) => Uint8Array) {
  nacl.setPRNG((out, n) => out.set(getRandomBytes(n).subarray(0, n)));
}

export function generateKeyPair(): KeyPair {
  const k = nacl.box.keyPair();
  return { publicKey: naclUtil.encodeBase64(k.publicKey), secretKey: naclUtil.encodeBase64(k.secretKey) };
}

export function seal(message: AgentMessage | AppMessage, peerPublicKey: string, mySecretKey: string): SealedBox {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const data = nacl.box(naclUtil.decodeUTF8(JSON.stringify(message)), nonce, naclUtil.decodeBase64(peerPublicKey), naclUtil.decodeBase64(mySecretKey));
  return { nonce: naclUtil.encodeBase64(nonce), data: naclUtil.encodeBase64(data) };
}

/** Decrypt and parse; null if it was tampered with, sealed for someone else, or isn't JSON. */
export function open<T extends AgentMessage | AppMessage>(box: SealedBox, peerPublicKey: string, mySecretKey: string): T | null {
  try {
    const plain = nacl.box.open(naclUtil.decodeBase64(box.data), naclUtil.decodeBase64(box.nonce), naclUtil.decodeBase64(peerPublicKey), naclUtil.decodeBase64(mySecretKey));
    if (!plain) return null;
    const v = JSON.parse(naclUtil.encodeUTF8(plain));
    return v && typeof v === "object" && typeof v.type === "string" ? (v as T) : null;
  } catch {
    return null;
  }
}

/** Short, human-checkable fingerprint of a public key, e.g. "3F9A-C21B". Show it on both sides when pairing. */
export function fingerprint(publicKey: string): string {
  let hex = "";
  for (const c of nacl.hash(naclUtil.decodeBase64(publicKey)).subarray(0, 4)) hex += c.toString(16).padStart(2, "0");
  return `${hex.slice(0, 4)}-${hex.slice(4)}`.toUpperCase();
}

// ============================================================================
// Pairing link (shown as a QR code by the agent, scanned by the app)
// ============================================================================

export interface PairingLink {
  /** Relay WebSocket URL, e.g. wss://relay.example.com */
  relay: string;
  code: string;
  /**
   * The agent's public key. The app checks that the peer the relay pairs it with has this key,
   * so a compromised relay can't slip its own key in.
   */
  key: string;
  name: string;
  /** One-time secret the app sends back sealed (see `pair.proof`). Never shown to the relay. */
  secret: string;
}

const PAIR_PREFIX = "tether://pair?";

export function pairingUrl(p: PairingLink): string {
  const q = (["relay", "code", "key", "name", "secret"] as const).map((k) => `${k}=${encodeURIComponent(p[k])}`).join("&");
  return PAIR_PREFIX + q;
}

/** Manual parsing: React Native's URLSearchParams is incomplete on some versions. */
export function parsePairingUrl(url: string): PairingLink | null {
  const s = url.trim();
  if (!s.startsWith(PAIR_PREFIX)) return null;
  const out: Record<string, string> = {};
  for (const part of s.slice(PAIR_PREFIX.length).split("&")) {
    const i = part.indexOf("=");
    if (i > 0) {
      try {
        out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1));
      } catch {
        return null;
      }
    }
  }
  if (!out.relay || !out.code || !out.key || !out.secret) return null;
  if (!/^wss?:\/\//.test(out.relay)) return null;
  return { relay: out.relay, code: out.code, key: out.key, name: out.name || "PC", secret: out.secret };
}
