import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "./config.js";

export interface Session {
  id: string;
  cwd: string;
  title?: string;
  lastActive: number;
  /** A prompt is being worked on right now. */
  busy: boolean;
  busySince?: number;
  /** Being driven by the bridge's own SDK runner right now. */
  runnerActive: boolean;
  lastMessage?: string;
  /** "bridge" = started from Telegram with /new; otherwise a Claude app session. */
  origin?: "app" | "bridge";
  /** Index into the colour list, picked once so each chat keeps its colour. */
  color?: number;
  /** Muted chats never ping or wait. */
  muted?: boolean;
  /** Tools you allowed for the rest of this chat with "Allow all". */
  autoAllow?: string[];
  endedAt?: number;
  /** The chat's transcript file, used to recognise it after the app restarts it. */
  transcript?: string;
  /** Telegram topic (thread) for this chat, when the bot has threaded mode on. */
  topicId?: number;
  topicName?: string;
}

interface Persisted {
  away: boolean;
  /** Away mode was turned on by the idle timer (so coming back turns it off). */
  awayAuto?: boolean;
  /** Which one-time hints (reply / perm / ask) were shown since the last /away. */
  hintsShown?: string[];
  /** You sent /back while the PC was idle: don't auto-away again until the PC sees input. */
  autoAwaySuppressed?: boolean;
  current?: string;
  /** Chat you picked in /status; plain messages go there even when another chat is waiting. */
  pinned?: string;
  sessions: Record<string, Session>;
  /** Old session id -> new id, when the Claude app restarts a chat under a new id. */
  aliases: Record<string, string>;
  /** Highest Telegram message id seen, for /clear. */
  maxMsgId?: number;
  /** Messages up to this id were already deleted by /clear. */
  clearedUpTo?: number;
  /** Telegram message_id -> session id */
  msgMap: Record<string, string>;
  /** Telegram topic id -> session id */
  topics: Record<string, string>;
}

const FILE = join(DATA_DIR, "state.json");

function load(): Persisted {
  for (const f of [FILE, FILE + ".bak"]) {
    if (!existsSync(f)) continue;
    try {
      const s = JSON.parse(readFileSync(f, "utf8")) as Persisted;
      s.aliases ??= {};
      s.msgMap ??= {};
      s.topics ??= {};
      // Nothing can be running right after a restart of the bridge.
      for (const x of Object.values(s.sessions)) {
        x.runnerActive = false;
        x.busy = false;
      }
      return s;
    } catch {
      /* try the backup, then start empty */
    }
  }
  return { away: false, sessions: {}, msgMap: {}, aliases: {}, topics: {} };
}

export const state = load();

function writeNow() {
  const keys = Object.keys(state.msgMap);
  if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete state.msgMap[k];
  const sess = Object.values(state.sessions).sort((a, b) => b.lastActive - a.lastActive);
  for (const s of sess.slice(100)) delete state.sessions[s.id];
  try {
    // Write to a temp file and swap, so a crash mid-write can't wipe the state.
    if (existsSync(FILE)) writeFileSync(FILE + ".bak", readFileSync(FILE));
    writeFileSync(FILE + ".tmp", JSON.stringify(state, null, 2));
    renameSync(FILE + ".tmp", FILE);
  } catch (e) {
    console.error("state save failed:", (e as Error).message);
  }
}

let saveTimer: NodeJS.Timeout | undefined;
/** Called after any state change (the Tether app link uses it to push fresh snapshots). */
export const onChange = new Set<() => void>();
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeNow, 200);
  for (const f of onChange) f();
}
process.on("exit", () => {
  if (saveTimer) writeNow();
});

/** Follow aliases left when the Claude app restarted a chat under a new id. */
export function resolveId(id: string | undefined): string | undefined {
  // Stop at a live chat, so a stale or circular alias can't redirect it.
  for (let i = 0; id && !state.sessions[id] && state.aliases[id] && i < 10; i++) id = state.aliases[id];
  return id;
}

const COLORS = 8;
function pickColor(): number {
  const used = new Set(
    Object.values(state.sessions)
      .sort((a, b) => b.lastActive - a.lastActive)
      .slice(0, COLORS - 1)
      .map((s) => s.color),
  );
  for (let c = 0; c < COLORS; c++) if (!used.has(c)) return c;
  return Math.floor(Math.random() * COLORS);
}

export function touch(id: string, cwd?: string, patch: Partial<Session> = {}): Session {
  let s = state.sessions[id];
  if (!s) {
    s = { id, cwd: cwd ?? "", lastActive: Date.now(), busy: false, runnerActive: false, color: pickColor() };
    state.sessions[id] = s;
  }
  if (cwd) s.cwd = cwd;
  if (patch.busy === true && !s.busy) s.busySince = Date.now();
  Object.assign(s, patch);
  s.lastActive = Date.now();
  save();
  return s;
}

/** Busy for more than 3 hours means we missed the end (crash, interrupt); treat it as idle. */
export const isBusy = (s: Session) => s.busy && Date.now() - (s.busySince ?? 0) < 3 * 3600_000;

export function recentSessions(n = 10): Session[] {
  return Object.values(state.sessions)
    .sort((a, b) => b.lastActive - a.lastActive)
    .slice(0, n);
}
