import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { config, isExcluded } from "./config.js";
import { state, touch, save, type Session } from "./state.js";
import { esc, cut, filesChanged } from "./format.js";
import {
  bot, initBot, askReply, notifyFinished, askPermission, autoAllowed, askQuestions, sendFor, cancelWaiters, moveSession, log, COMMANDS, refreshTopics,
} from "./bot.js";
import { newSession, lateReply, stop, runningIds } from "./runner.js";
import { startAutoAway, isAway } from "./idle.js";
import { startRemote, startPairing } from "./remote.js";

type HookInput = {
  hook_event_name: string;
  session_id: string;
  cwd?: string;
  source?: string;
  session_title?: string;
  prompt?: string;
  last_assistant_message?: string;
  stop_hook_active?: boolean;
  background_tasks?: unknown;
  message?: string;
  notification_type?: string;
  tool_name?: string;
  tool_input?: any;
  transcript_path?: string;
};

function readTranscript(path?: string): string[] {
  if (!path) return [];
  try {
    return readFileSync(path, "utf8").trimEnd().split("\n");
  } catch {
    return [];
  }
}

/** The chat title the Claude app shows (latest "custom-title" entry in the transcript). */
function titleFromTranscript(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"custom-title"')) continue;
    try {
      const t = JSON.parse(lines[i]).customTitle;
      if (t) return t;
    } catch {}
  }
}

const stripTags = (t: string) => t.replace(/<([a-z_-]+)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/\s+/g, " ").trim();

/** Fallback when the hook gives no last_assistant_message: last assistant text in the transcript. */
function lastAssistantText(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0 && i > lines.length - 400; i--) {
    let e: any;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (e.type !== "assistant") continue;
    const t = (e.message?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("\n");
    if (t.trim()) return t;
  }
  return "";
}

/**
 * True when the turn that just ended was started by the app (a background task finishing, a timer…),
 * not by something you typed. Those turns shouldn't ping you. Fails open: unknown → false.
 */
/** Files Claude edited since your last prompt (from the transcript), newest last, no duplicates. */
function editedFiles(lines: string[]): string[] {
  const files: string[] = [];
  for (let i = lines.length - 1; i >= 0 && i > lines.length - 2000; i--) {
    let e: any;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (e.isSidechain) continue;
    const c = e.message?.content;
    if (e.type === "user") {
      const toolOnly = Array.isArray(c) && c.length && c.every((x: any) => x.type === "tool_result");
      if (!toolOnly && !e.isMeta) break; // reached your prompt
      continue;
    }
    if (e.type !== "assistant" || !Array.isArray(c)) continue;
    for (const x of c)
      if (x.type === "tool_use" && ["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(x.name)) {
        const f = x.input?.file_path ?? x.input?.notebook_path;
        if (f && !files.includes(f)) files.unshift(f);
      }
  }
  return files;
}

function backgroundTurn(lines: string[]): boolean {
  for (let i = lines.length - 1; i >= 0 && i > lines.length - 600; i--) {
    let e: any;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (e.type !== "user" || e.isSidechain) continue;
    const c = e.message?.content;
    if (Array.isArray(c) && c.length && c.every((x: any) => x.type === "tool_result")) continue; // tool output; keep looking
    if (e.isMeta) continue;
    const text = typeof c === "string" ? c : (c ?? []).filter((x: any) => x.type === "text").map((x: any) => x.text).join(" ");
    if (/<task-notification>|<side-sessions-event>|<ci-monitor-event>/.test(text)) return stripTags(text) === "";
    return false; // a real prompt from you
  }
  return false;
}

const hasBackgroundWork = (b: unknown) => (Array.isArray(b) ? b.length > 0 : typeof b === "number" ? b > 0 : false);

/** First message uuid in a transcript; the app keeps message uuids when it restarts a chat under a new id. */
function firstUuid(path?: string): string | undefined {
  for (const l of readTranscript(path).slice(0, 200)) {
    const m = l.match(/"uuid":"([0-9a-f-]{36})"/);
    if (m) return m[1];
  }
}

/**
 * When the app restarts a chat, it ends the old session id and starts a new one in the same folder.
 * Only link them on proof: the new transcript contains the old chat's messages, or (fallback) has the
 * same title. Folder + timing alone could merge two different chats.
 */
function linkRestartedChat(s: Session, source: string | undefined, lines: string[]) {
  if (source === "clear") return;
  const candidates = Object.values(state.sessions)
    .filter((x) => x.id !== s.id && x.cwd && x.cwd === s.cwd && x.endedAt && Date.now() - x.endedAt < 60_000 && x.origin !== "bridge")
    .sort((a, b) => b.endedAt! - a.endedAt!);
  const prev = candidates.find((x) => {
    const u = firstUuid(x.transcript);
    if (u) return lines.some((l) => l.includes(u));
    return !!x.title && x.title === s.title;
  });
  if (!prev) return;
  log(`chat ${prev.id.slice(0, 8)} continues as ${s.id.slice(0, 8)} (${source})`);
  // Carry over identity, but not "Allow all": permissions are granted per chat run.
  Object.assign(s, { title: s.title ?? prev.title, color: prev.color, muted: prev.muted, lastMessage: prev.lastMessage, topicId: prev.topicId, topicName: prev.topicName });
  delete state.aliases[s.id];
  state.aliases[prev.id] = s.id;
  moveSession(prev.id, s.id);
  delete state.sessions[prev.id];
  save();
}

/** Returns the JSON the hook should print to stdout ({} = do nothing). */
async function handleHook(h: HookInput, signal: AbortSignal): Promise<object> {
  if (isExcluded(h.cwd)) return {};
  log(`hook ${h.hook_event_name}${h.tool_name ? ` (${h.tool_name})` : ""} ${h.session_id.slice(0, 8)} away=${state.away}`);
  const needsTranscript = ["UserPromptSubmit", "Stop", "PermissionRequest", "PreToolUse", "SessionStart"].includes(h.hook_event_name);
  const lines = needsTranscript ? readTranscript(h.transcript_path) : [];
  const title = h.session_title || titleFromTranscript(lines);
  const s = touch(h.session_id, h.cwd, { ...(title ? { title } : {}), ...(h.transcript_path ? { transcript: h.transcript_path } : {}) });

  switch (h.hook_event_name) {
    case "SessionStart":
      touch(s.id, h.cwd, { busy: false, endedAt: undefined });
      linkRestartedChat(s, h.source, lines);
      return {};
    case "UserPromptSubmit": {
      const clean = h.prompt ? stripTags(h.prompt) : "";
      if (!s.title && clean) s.title = cut(clean, 40);
      touch(s.id, h.cwd, { busy: true, busySince: Date.now() }); // every new prompt restarts the "busy" window
      return {};
    }
    case "SessionEnd":
      touch(s.id, h.cwd, { busy: false, endedAt: Date.now() });
      cancelWaiters(s.id, "session ended");
      return {};
    case "Notification":
      // "Waiting for your input" means the turn is over, even if it was interrupted (no Stop hook then).
      if (h.notification_type === "idle_prompt") touch(s.id, h.cwd, { busy: false });
      // Permission prompts get their own buttons via PermissionRequest, and Stop already reports idle chats.
      if (!s.muted && h.notification_type !== "permission_prompt" && h.notification_type !== "idle_prompt" && (await isAway()))
        await sendFor(s, "note", esc(h.message ?? h.notification_type ?? ""));
      return {};
    case "Stop": {
      const last = h.last_assistant_message || lastAssistantText(lines);
      touch(s.id, h.cwd, { busy: false, lastMessage: last });
      if (s.muted || !(await isAway())) return {};
      // A continuation from your Telegram reply counts as yours; otherwise check what started the turn.
      if (!h.stop_hook_active && backgroundTurn(lines)) {
        log(`skip ping: ${s.id.slice(0, 8)} turn was started by a background event, not by you`);
        return {};
      }
      // Waiting here would block the background work from reporting back, so just notify.
      if (hasBackgroundWork(h.background_tasks)) {
        await notifyFinished(s, last, filesChanged(editedFiles(lines), s.cwd));
        return {};
      }
      const files = editedFiles(lines);
      const reply = await askReply(s, last, signal, filesChanged(files, s.cwd), files);
      if (reply === null) return {};
      touch(s.id, h.cwd, { busy: true });
      return { decision: "block", reason: `The user replied from Telegram: ${reply}` };
    }
    case "PermissionRequest": {
      const tool = h.tool_name ?? "?";
      if (autoAllowed(s, tool, h.tool_input) && (await isAway())) {
        log(`auto-allowed ${tool} for ${s.id.slice(0, 8)}`);
        return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
      }
      if (s.muted || !(await isAway())) return {};
      const a = await askPermission(s, tool, h.tool_input, signal);
      if (!a) return {};
      return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { ...a, ...(a.behavior === "deny" ? { interrupt: false } : {}) } } };
    }
    case "PreToolUse": {
      if (s.muted || h.tool_name !== "AskUserQuestion" || !(await isAway())) return {};
      const answers = await askQuestions(s, h.tool_input?.questions ?? [], signal);
      if (!answers) return {};
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { ...h.tool_input, answers } } };
    }
    default:
      return {};
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((res, rej) => {
    let b = "";
    req.setEncoding("utf8"); // keeps multi-byte characters intact across chunks
    req.on("data", (c: string) => (b += c));
    req.on("end", () => res(b));
    req.on("error", rej);
  });
}

const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.headers["x-bridge-secret"] !== config.secret) {
    res.writeHead(404).end();
    return;
  }
  // `npm run pair`: make a QR code link for the Tether app.
  if (req.url === "/pair") {
    try {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(await startPairing()));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: (e as Error).message }));
    }
    return;
  }
  if (req.url !== "/hook") {
    res.writeHead(404).end();
    return;
  }
  const abort = new AbortController();
  // If Claude gives up on the hook (timeout, session closed), stop waiting.
  res.on("close", () => abort.abort());
  try {
    const h = JSON.parse(await readBody(req)) as HookInput;
    const out = await handleHook(h, abort.signal);
    if (Object.keys(out).length) log(`hook ${h.hook_event_name} ${h.session_id.slice(0, 8)} → ${JSON.stringify(out).slice(0, 120)}${res.writableEnded || res.destroyed ? " (connection already closed!)" : ""}`);
    if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  } catch (e) {
    console.error("hook error:", e);
    if (!res.writableEnded) res.writeHead(200).end("{}");
  }
});
server.requestTimeout = 0;
server.headersTimeout = 0;
server.timeout = 0;
server.on("error", (e: NodeJS.ErrnoException) => {
  console.error(e.code === "EADDRINUSE" ? `Port ${config.port} is in use: another bridge is already running.` : e);
  process.exit(e.code === "EADDRINUSE" ? 3 : 1); // start-bridge.cmd stops retrying on 3
});

// A stray error must not take the bridge down.
process.on("unhandledRejection", (e) => console.error("unhandled rejection:", e));
process.on("uncaughtException", (e) => console.error("uncaught exception:", e));

initBot({ newSession, lateReply, stop, runningIds });
// Shows the commands in Telegram's "/" menu.
bot.api.setMyCommands(COMMANDS).catch((e) => log("setMyCommands failed:", e.description ?? e));

server.listen(config.port, "127.0.0.1", () => console.log(`Hook server on 127.0.0.1:${config.port}`));
bot.start({
  onStart: (me) => {
    console.log(`Telegram bot @${me.username} running. Away mode: ${state.away ? "ON" : "OFF"}`);
    if (!config.allowedUserId) console.log("TELEGRAM_USER_ID not set: send /start to the bot to get it.");
    startAutoAway();
    void startRemote();
    void refreshTopics();
    setInterval(() => void refreshTopics(), 5 * 60_000).unref();
  },
});

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    bot.stop();
    server.close();
    process.exit(0);
  });
