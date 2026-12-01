// grammy is only loaded by startTelegram() when a bot token is set, so an app-only agent stays light.
import type { Bot, Context } from "grammy";
import { InlineKeyboard } from "./keyboard.js";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Answer, WaiterView } from "@tether/protocol";
import { config, loadProjects } from "./config.js";
import { state, save, recentSessions, resolveId, isBusy, type Session } from "./state.js";
import { esc, md, fold, mdChunks, header, chatName, chatTitle, toPlain, toolAction, toolSummary, cut, wellFormed, topicColor, DANGEROUS, type StatusKey } from "./format.js";

/** The Telegram bot, or undefined when Telegram is off (no TELEGRAM_BOT_TOKEN). Then every send is a no-op. */
let bot: Bot | undefined;
export const telegramOn = () => !!bot;

/** A Telegram API error (grammy's GrammyError), checked by shape so grammy needn't be loaded. */
const isTgError = (e: unknown): e is { error_code: number; description: string } =>
  typeof (e as any)?.error_code === "number" && typeof (e as any)?.description === "string";

export const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

/** Longest Claude text shown inline; the rest is behind "Show full". */
const MAX_BODY = 2800;
const fullTexts = new Map<string, string>();
const pendingResumes = new Map<string, { sessionId: string; text: string }>();
const shortId = () => randomBytes(4).toString("hex");
const quote = (t: string, n = 80) => esc(t.length > n ? cut(t, n) + "…" : t);

// ---------- waiters: things a hook / runner is waiting for you to answer ----------

type Waiter = {
  id: string;
  sessionId: string;
  kind: "reply" | "permission" | "question";
  /** Resolve with a value; `outcome` replaces the buttons on the message (e.g. "↩️ You replied …"). */
  resolve: (v: unknown, why?: string, outcome?: string) => void;
  options?: string[];
  multi?: boolean;
  picked?: Set<number>;
  msgId?: number;
  /** The message as sent, so it can be edited to show the outcome. */
  html?: string;
  /** Buttons to keep after answering (e.g. "Show full"). */
  keepKb?: InlineKeyboard;
  /** What the Tether app shows for this waiter. */
  view?: WaiterView;
};
const waiters = new Map<string, Waiter>();

/** Waiters opening and closing, for the Tether app link (src/remote.ts). */
export const waiterEvents = new EventEmitter<{ new: [WaiterView]; end: [{ id: string; sessionId: string; outcome: string }] }>();
export const listWaiters = () => [...waiters.values()].flatMap((w) => (w.view ? [w.view] : []));

function pendingFor(sessionId: string): Waiter | undefined {
  let last: Waiter | undefined;
  for (const w of waiters.values()) if (w.sessionId === sessionId) last = w;
  return last;
}
export const waitingKinds = (sessionId: string) => [...waiters.values()].filter((w) => w.sessionId === sessionId).map((w) => w.kind);

const DEFAULT_OUTCOME: Record<string, string> = {
  "/back": "🖥️ <i>Released, you're back at the PC</i>",
  "hook connection closed": "⚪ <i>Closed in the Claude app</i>",
  "hook connection already closed": "⚪ <i>Closed in the Claude app</i>",
  "session ended": "⚪ <i>Chat ended in the Claude app</i>",
  "Done button": "✓ <i>Let it stop</i>",
  "back at PC": "🖥️ <i>You're back at the PC, so it's over to the Claude app</i>",
};

const TIMEOUT_OUTCOME: Record<Waiter["kind"], string> = {
  reply: "⌛ <i>No reply in time, so the chat stopped</i>",
  permission: "⌛ <i>No reply in time, so it was left to the Claude app</i>",
  question: "⌛ <i>No reply in time, so it was left to the Claude app</i>",
};

function wait<T>(w: Omit<Waiter, "resolve">, signal?: AbortSignal): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v: unknown, why = "answered", outcome?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The live entry: moveSession may have changed its session id since it was created.
      const entry = waiters.get(w.id);
      waiters.delete(w.id);
      log(`waiter ${w.kind} ${w.sessionId.slice(0, 8)} ended: ${why}`);
      // Show what happened in place of the buttons, so old pings don't look like they still need you.
      const out = outcome ?? (why === "timeout" ? TIMEOUT_OUTCOME[w.kind] : DEFAULT_OUTCOME[why]);
      if (w.view) waiterEvents.emit("end", { id: w.id, sessionId: entry?.sessionId ?? w.sessionId, outcome: toPlain(out ?? why) });
      const b = bot;
      if (w.msgId && b) {
        const kb = w.keepKb?.inline_keyboard.length ? w.keepKb : undefined;
        const edit = out && w.html
          ? b.api.editMessageText(config.allowedUserId, w.msgId, `${w.html}\n\n${out}`, { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true } })
          : Promise.reject(new Error("no outcome"));
        edit.catch(() => b.api.editMessageReplyMarkup(config.allowedUserId, w.msgId!, { reply_markup: kb }).catch(() => {}));
      }
      resolve(v as T | null);
    };
    const timer = setTimeout(() => done(null, "timeout"), config.waitSeconds * 1000);
    if (signal?.aborted) return done(null, "hook connection already closed");
    signal?.addEventListener("abort", () => done(null, "hook connection closed"));
    waiters.set(w.id, { ...w, resolve: done });
    log(`waiter ${w.kind} ${w.sessionId.slice(0, 8)} waiting`);
    if (w.view) waiterEvents.emit("new", w.view);
  });
}

/** Cancel everything a session is waiting on (e.g. the session ended). */
export function cancelWaiters(sessionId: string, why: string) {
  for (const w of [...waiters.values()]) if (w.sessionId === sessionId) w.resolve(null, why);
}

/** Move waiters and message routing from an old session id to a new one (app restarted the chat). */
export function moveSession(oldId: string, newId: string) {
  for (const w of waiters.values())
    if (w.sessionId === oldId) {
      w.sessionId = newId;
      if (w.view) w.view.sessionId = newId;
    }
  for (const [k, v] of Object.entries(state.msgMap)) if (v === oldId) state.msgMap[k] = newId;
  if (state.current === oldId) state.current = newId;
  if (state.pinned === oldId) state.pinned = newId;
  for (const [k, v] of Object.entries(state.topics)) if (v === oldId) state.topics[k] = newId;
}

// ---------- topics: one Telegram thread per chat ----------

let topicsOn = false;
/** Threaded mode is a bot setting in @BotFather; re-checked now and then so turning it on just works. */
export async function refreshTopics() {
  if (!bot) return;
  try {
    const me: any = await bot.api.getMe();
    if (!!me.has_topics_enabled !== topicsOn) log(`topics (one thread per chat): ${me.has_topics_enabled ? "on" : "off"}`);
    topicsOn = !!me.has_topics_enabled;
  } catch {}
}
export const topicsEnabled = () => topicsOn;

const creating = new Map<string, Promise<number | undefined>>();
/** The chat's topic, created on first use and renamed when the chat's title changes. */
async function topicFor(s: Session): Promise<number | undefined> {
  if (!topicsOn || !bot) return undefined;
  const name = cut(chatTitle(s), 120);
  if (s.topicId) {
    if (s.topicName !== name) {
      s.topicName = name;
      save();
      bot.api.editForumTopic(config.allowedUserId, s.topicId, { name }).catch((e) => log(`rename topic: ${e.description ?? e}`));
    }
    return s.topicId;
  }
  if (creating.has(s.id)) return creating.get(s.id);
  const p = bot.api
    .createForumTopic(config.allowedUserId, name, { icon_color: topicColor(s) as any })
    .then((topic) => {
      s.topicId = topic.message_thread_id;
      s.topicName = name;
      state.topics[String(topic.message_thread_id)] = s.id;
      save();
      log(`topic ${topic.message_thread_id} created for ${s.id.slice(0, 8)}`);
      return topic.message_thread_id;
    })
    .catch((e) => (log(`create topic failed: ${e.description ?? e}`), undefined))
    .finally(() => creating.delete(s.id));
  creating.set(s.id, p);
  return p;
}

function forgetTopic(s: Session) {
  if (s.topicId) delete state.topics[String(s.topicId)];
  s.topicId = undefined;
  s.topicName = undefined;
  save();
}

// ---------- sending ----------

/** Claude's Markdown as Telegram HTML, cut if long (with a "Show full" button). */
function body(text: string): { html: string; kb?: InlineKeyboard } {
  const t = text.trim() || "(no text)";
  if (t.length <= MAX_BODY) return { html: fold(md(t)) };
  const key = shortId();
  fullTexts.set(key, t);
  if (fullTexts.size > 200) fullTexts.delete(fullTexts.keys().next().value!);
  const head = cut(t, MAX_BODY);
  // Don't leave a code block open where we cut.
  const fixed = (head.match(/```/g)?.length ?? 0) % 2 ? head + "\n```" : head;
  return { html: fold(md(fixed)) + "\n<i>… cut</i>", kb: new InlineKeyboard().text("📄 Show full", `full:${key}`) };
}

function merge(...kbs: (InlineKeyboard | undefined)[]): InlineKeyboard | undefined {
  const rows = kbs.flatMap((k) => k?.inline_keyboard ?? []).filter((r) => r.length);
  return rows.length ? new InlineKeyboard(rows) : undefined;
}

type SendOpts = { kb?: InlineKeyboard; silent?: boolean; thread?: number };

/** Send HTML; if Telegram rejects the markup, send the same text plain. */
async function sendHtml(html: string, o: SendOpts = {}) {
  if (!bot) throw new Error("Telegram is off");
  const opts = { reply_markup: o.kb, link_preview_options: { is_disabled: true }, disable_notification: o.silent, message_thread_id: o.thread };
  try {
    return await bot.api.sendMessage(config.allowedUserId, wellFormed(html), { ...opts, parse_mode: "HTML" });
  } catch (e) {
    if (!isTgError(e) || e.error_code !== 400 || /thread/i.test(e.description)) throw e;
    log(`HTML rejected (${e.description}); sending plain`);
    return await bot.api.sendMessage(config.allowedUserId, cut(wellFormed(toPlain(html)), 4000), opts);
  }
}

/** Edit a message we sent; ignores "message is not modified" and other edit failures. */
export async function editHtml(msgId: number, html: string, kb?: InlineKeyboard) {
  if (!bot) return;
  await bot.api
    .editMessageText(config.allowedUserId, msgId, html, { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true } })
    .catch((e) => {
      if (!String(e?.description ?? "").includes("not modified")) log(`edit failed: ${e?.description ?? e}`);
    });
}

/**
 * Send a message about a session: a header naming the chat and status, then the body.
 * Replies to it route back to that session.
 */
export async function sendFor(s: Session, status: StatusKey, bodyHtml = "", o: SendOpts & { extra?: string } = {}) {
  if (!bot || !config.allowedUserId) return undefined;
  let thread = await topicFor(s);
  let html = `${header(s, status, o.extra, !!thread)}${bodyHtml ? `\n\n${bodyHtml}` : ""}`;
  let msg;
  try {
    msg = await sendHtml(html, { ...o, thread });
  } catch (e) {
    // You deleted the chat's topic: make a new one and send again.
    if (!isTgError(e) || !thread || !/thread/i.test(e.description)) throw e;
    forgetTopic(s);
    thread = await topicFor(s);
    html = `${header(s, status, o.extra, !!thread)}${bodyHtml ? `\n\n${bodyHtml}` : ""}`;
    msg = await sendHtml(html, { ...o, thread });
  }
  state.msgMap[String(msg.message_id)] = s.id;
  state.current = s.id;
  save();
  return { msg, html };
}

/** Session text from Claude (Markdown). */
export async function sendText(s: Session, status: StatusKey, text: string, o: SendOpts & { footer?: string; after?: string } = {}) {
  const b = body(text);
  const r = await sendFor(s, status, b.html + (o.after ? `\n${o.after}` : "") + (o.footer ? `\n\n<i>${o.footer}</i>` : ""), { ...o, kb: merge(o.kb, b.kb) });
  return r && { ...r, keepKb: b.kb };
}

export async function sendPlain(html: string, silent = false) {
  if (!bot || !config.allowedUserId) return;
  await sendHtml(html, { silent });
}

/** The reply hint is shown once after each /away, not on every ping. */
function hint(kind: "reply" | "perm" | "ask", text: string): string | undefined {
  if (state.hintsShown?.includes(kind)) return undefined;
  state.hintsShown = [...(state.hintsShown ?? []), kind];
  save();
  return text;
}

// ---------- asking ----------

function replyButtons(id: string): InlineKeyboard {
  const kb = new InlineKeyboard();
  config.quickReplies.forEach((q, n) => kb.text(q.label, `w:${id}:q${n}`));
  kb.row().text("✓ Let it stop", `w:${id}:done`).text("🔕 Mute chat", `w:${id}:mute`);
  return kb;
}

/** Session finished: show its last message and wait for your next instruction. */
export async function askReply(s: Session, lastMessage: string, signal?: AbortSignal, after?: string, files: string[] = []): Promise<string | null> {
  const id = shortId();
  const view: WaiterView = { id, sessionId: s.id, kind: "reply", createdAt: Date.now(), lastMessage: cut(lastMessage, 20000), filesChanged: files, quickReplies: config.quickReplies };
  const tip = topicsOn ? "↩️ Type here to continue this chat, or tap a button." : "↩️ Reply to this message to continue the chat, or tap a button.";
  const r = await sendText(s, "done", lastMessage, { kb: replyButtons(id), after, footer: hint("reply", tip) });
  return wait<string>({ id, sessionId: s.id, kind: "reply", msgId: r?.msg.message_id, html: r?.html, keepKb: r?.keepKb, view }, signal);
}

/** Finished, but not waiting (e.g. the chat still has background work running). */
export async function notifyFinished(s: Session, lastMessage: string, after?: string) {
  await sendText(s, "bg", lastMessage, { after, footer: "It will ping you again when that work is done." });
}

export type PermissionAnswer = { behavior: "allow" } | { behavior: "deny"; message: string };

export async function askPermission(s: Session, toolName: string, input: any, signal?: AbortSignal): Promise<PermissionAnswer | null> {
  const id = shortId();
  const kb = new InlineKeyboard().text("✅ Allow", `w:${id}:0`).text("⛔ Deny", `w:${id}:1`);
  const risky = DANGEROUS.test(String(input?.command ?? ""));
  if (!risky) kb.row().text("♾ Allow all in this chat", `w:${id}:all`);
  const footer = hint("perm", "Or reply with a reason to deny.");
  const html = `<b>${esc(toolAction(toolName))}</b>${risky ? "  ⚠️" : ""}\n${toolSummary(toolName, input)}${footer ? `\n\n<i>${footer}</i>` : ""}`;
  const r = await sendFor(s, "perm", html, { kb });
  const view: WaiterView = { id, sessionId: s.id, kind: "permission", createdAt: Date.now(), tool: toolName, summary: toPlain(toolSummary(toolName, input)), risky };
  const a = await wait<PermissionAnswer & { all?: boolean }>({ id, sessionId: s.id, kind: "permission", msgId: r?.msg.message_id, html: r?.html, view }, signal);
  if (a && "all" in a && a.all) {
    s.autoAllow = [...new Set([...(s.autoAllow ?? []), toolName])];
    save();
  }
  return a && (a.behavior === "allow" ? { behavior: "allow" } : a);
}

/** "Allow all in this chat" was tapped for this tool earlier (never for risky commands). */
export function autoAllowed(s: Session, toolName: string, input: any): boolean {
  return !!s.autoAllow?.includes(toolName) && !DANGEROUS.test(String(input?.command ?? ""));
}

type Question = { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] };

/** Ask AskUserQuestion questions one by one. Returns { [questionText]: label } or null. */
export async function askQuestions(s: Session, questions: Question[], signal?: AbortSignal) {
  const answers: Record<string, string> = {};
  for (const [n, q] of questions.entries()) {
    const id = shortId();
    const kb = new InlineKeyboard();
    q.options.forEach((o, i) => kb.text(o.label, `w:${id}:${i}`).row());
    if (q.multiSelect) kb.text("✔ Done", `w:${id}:done`);
    const opts = q.options.map((o) => `• <b>${esc(o.label)}</b>${o.description ? `\n   <i>${esc(o.description)}</i>` : ""}`).join("\n");
    const footer = q.multiSelect ? "Tap all that apply, then Done. Or reply with your own answer." : hint("ask", "Tap an option, or reply with your own answer.");
    const r = await sendFor(s, "ask", `<b>${esc(q.question)}</b>\n\n${opts}${footer ? `\n\n<i>${footer}</i>` : ""}`, {
      kb,
      extra: questions.length > 1 ? `${n + 1} of ${questions.length}` : "",
    });
    const a = await wait<string>(
      {
        id, sessionId: s.id, kind: "question", options: q.options.map((o) => o.label), multi: !!q.multiSelect, picked: new Set(), msgId: r?.msg.message_id, html: r?.html,
        view: { id, sessionId: s.id, kind: "question", createdAt: Date.now(), question: q, index: n + 1, total: questions.length },
      },
      signal,
    );
    if (a === null) return null;
    answers[q.question] = a;
  }
  return answers;
}

/**
 * Answer a waiter from the Tether app. Same results as the Telegram buttons; whichever answers
 * first wins. Returns an error message, or null when it worked.
 */
export function answerWaiter(id: string, a: Answer): string | null {
  const w = waiters.get(id);
  if (!w) return "Already answered or expired.";
  if (w.kind !== a.kind) return `That is a ${w.kind}, not a ${a.kind}.`;
  if (a.kind === "reply") {
    if ("stop" in a) w.resolve(null, "Done button", "✓ <i>Let it stop (from the app)</i>");
    else w.resolve(a.text, "answered", `↩️ <i>You replied from the app: ${quote(a.text)}</i>`);
  } else if (a.kind === "permission") {
    if (a.allow && a.always && !w.view?.risky) w.resolve({ behavior: "allow", all: true }, "answered", "♾ <i>Allowed for the rest of this chat (from the app)</i>");
    else if (a.allow) w.resolve({ behavior: "allow" }, "answered", "✅ <i>Allowed from the app</i>");
    else
      w.resolve(
        { behavior: "deny", message: a.message ? `The user denied this and said: ${a.message}` : "The user denied this from the Tether app." },
        "answered",
        `⛔ <i>Denied from the app${a.message ? `: ${quote(a.message)}` : ""}</i>`,
      );
  } else {
    const text = "labels" in a ? a.labels.join(", ") : a.text;
    w.resolve(text, "answered", `☑ <i>Answered from the app: ${esc(text || "nothing")}</i>`);
  }
  return null;
}

// ---------- away mode ----------

/** Turn away mode on/off. Turning it off releases chats waiting in the Claude app. */
export async function setAway(on: boolean, auto: boolean) {
  if (state.away === on) {
    if (!auto) {
      state.awayAuto = false; // a manual /away pins it, so coming back doesn't clear it
      state.autoAwaySuppressed = !on;
    }
    save();
    return 0;
  }
  state.away = on;
  state.awayAuto = on && auto;
  // A manual /back pauses auto away until the PC sees input again (otherwise the idle timer undoes it).
  if (!auto) state.autoAwaySuppressed = !on;
  if (on) state.hintsShown = [];
  save();
  return on ? 0 : releaseAppWaiters("/back");
}

const isAppWaiter = (w: Waiter) => !state.sessions[w.sessionId]?.runnerActive;
export const hasAppWaiters = () => [...waiters.values()].some(isAppWaiter);

/** Release everything Claude app chats are waiting on (they carry on in the app). Returns how many chats. */
export function releaseAppWaiters(why: string): number {
  const chats = new Set<string>();
  for (const w of [...waiters.values()])
    if (isAppWaiter(w)) {
      chats.add(w.sessionId);
      w.resolve(null, why);
    }
  return chats.size;
}

// ---------- dashboard (/status) ----------

function ago(ms: number) {
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

function dashboard(): { html: string; kb: InlineKeyboard } {
  const list = recentSessions(8);
  const waitingTotal = new Set([...waiters.values()].map((w) => w.sessionId)).size;
  const lines = list.map((s) => {
    const kinds = waitingKinds(s.id);
    const st = kinds.includes("permission")
      ? "🔐 needs permission"
      : kinds.includes("question")
        ? "❓ has a question"
        : kinds.includes("reply")
          ? "💬 waiting for you"
          : s.runnerActive || isBusy(s)
            ? "⏳ working"
            : `idle · ${ago(s.lastActive)}`;
    const marks = `${s.id === state.pinned ? " 📌" : ""}${s.muted ? " 🔕" : ""}`;
    return `${esc(chatName(s))}${marks}\n    <i>${st}</i>`;
  });
  const target = plainTarget();
  const cur = target && state.sessions[target];
  const html = [
    `${state.away ? "🚶 <b>Away mode on</b>" : config.autoAwayMinutes ? `🖥️ <b>Auto</b> · pings once the PC is idle ${config.autoAwayMinutes}+ min` : "🖥️ <b>Away mode off</b>"}${waitingTotal ? ` · ${waitingTotal} waiting` : ""}`,
    "",
    lines.length ? lines.join("\n") : "<i>No chats yet.</i>",
    "",
    `<i>Plain messages go to: ${cur ? esc(chatName(cur)) : "—"}${target && target === resolveId(state.pinned) ? " (pinned)" : ""}</i>`,
  ].join("\n");
  const kb = new InlineKeyboard();
  for (const s of list) {
    const t = chatTitle(s);
    kb.text(`${s.id === state.pinned ? "📌 " : "🎯 "}${chatName(s).split(" ")[0]} ${t.length > 22 ? cut(t, 21) + "…" : t}`, `sel:${s.id}`)
      .text(s.muted ? "🔔" : "🔕", `mute:${s.id}`)
      .row();
  }
  kb.text(state.away ? "🖥️ I'm back" : "🚶 I'm away", `away:${state.away ? 0 : 1}`).text("🔄 Refresh", "dash");
  return { html, kb };
}

// ---------- incoming ----------

export type Handlers = {
  /** Text for a session that is not waiting on anything (e.g. finished long ago). Returns HTML. */
  lateReply: (s: Session, text: string, force?: boolean) => Promise<{ text: string; confirm?: boolean }>;
  newSession: (project: string, prompt: string) => Promise<string>;
  stop: (s: Session) => boolean;
  runningIds: () => string[];
};

function isMe(ctx: Context) {
  return config.allowedUserId !== 0 && ctx.from?.id === config.allowedUserId;
}

/**
 * Reply to a bot message → that message's chat.
 * Plain message → the pinned chat if you pinned one in /status; else the current chat if it's waiting
 * on you; else the chat that most recently started waiting; else the current (last) chat.
 */
/** Where a plain (non-reply) message goes. Shared by routing and the /status dashboard. */
function plainTarget(): string | undefined {
  const pinned = resolveId(state.pinned);
  if (pinned && state.sessions[pinned]) return pinned;
  const cur = resolveId(state.current);
  if (cur && pendingFor(cur)) return cur;
  return [...waiters.values()].pop()?.sessionId ?? cur;
}

function pickSession(ctx: Context): Session | undefined {
  // Typing inside a chat's topic → that chat.
  const thread = ctx.msg?.message_thread_id;
  const byTopic = thread ? resolveId(state.topics[String(thread)]) : undefined;
  if (byTopic && state.sessions[byTopic]) return state.sessions[byTopic];
  const replyTo = ctx.message?.reply_to_message?.message_id;
  // (In a topic, Telegram marks every message as a reply to the topic's first message; msgMap ignores that.)
  const id = (replyTo ? resolveId(state.msgMap[String(replyTo)]) : undefined) ?? plainTarget();
  return id ? state.sessions[id] : undefined;
}

const html = (ctx: Context, text: string, kb?: InlineKeyboard) =>
  ctx.reply(text, { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true }, message_thread_id: ctx.msg?.message_thread_id });

/** Acknowledge without adding a message: react to yours. Falls back to a short reply. */
async function ack(ctx: Context, s: Session) {
  try {
    await ctx.react("👍");
  } catch {
    await html(ctx, `📨 Sent to ${esc(chatName(s))}`);
  }
}

export const COMMANDS = [
  { command: "status", description: "Dashboard: chats, what's waiting, away mode" },
  { command: "away", description: "Chats wait for your replies here" },
  { command: "back", description: "Chats stop normally again" },
  { command: "last", description: "Show the last answer of the current chat" },
  { command: "new", description: "Start a chat: /new <project> <prompt>" },
  { command: "projects", description: "Projects you can start chats in" },
  { command: "stop", description: "Stop a chat the bridge is running" },
  { command: "clear", description: "Delete all messages in this chat" },
  { command: "help", description: "How replies are routed" },
];

function initBot(bot: Bot, h: Handlers) {
  bot.command("start", (ctx) => {
    if (!isMe(ctx)) console.log(`/start from Telegram user id ${ctx.from?.id} (@${ctx.from?.username ?? "-"})`);
    if (isMe(ctx)) return html(ctx, "👋 <b>Bridge is running.</b>\nSend /away when you leave and /back when you return, or open /status.");
    // Once your id is set, strangers get no reply at all: the bot looks dead to them.
    if (!config.allowedUserId) return ctx.reply(`Your Telegram user id is ${ctx.from?.id}. Put it in .env as TELEGRAM_USER_ID and restart the bridge.`);
  });

  // Everything below is only for you.
  bot.use(async (ctx, next) => {
    if (isMe(ctx)) await next();
  });

  // Some keyboards type a full-width slash (／away); treat it as a normal command.
  bot.use(async (ctx, next) => {
    const m = ctx.message;
    if (m?.text?.startsWith("／")) {
      m.text = "/" + m.text.slice(1);
      m.entities = [{ type: "bot_command", offset: 0, length: m.text.split(/\s/)[0].length }, ...(m.entities ?? [])];
    }
    await next();
  });

  bot.command("help", (ctx) =>
    html(
      ctx,
      [
        "<b>Talking to your chats</b>",
        "↩️ <b>Reply</b> to a message → goes to that chat.",
        "💬 <b>Plain message</b> → goes to the chat waiting on you, or the one you 📌 pinned in /status.",
        "Each chat keeps its own coloured square (🟦 🟪 🟧 …).",
        "",
        "<b>On a Finished message</b>",
        `${config.quickReplies.map((q) => esc(q.label)).join(" · ")} send that reply in one tap. 🔕 Mute stops pings from that chat.`,
        "",
        "<b>Away mode</b>",
        config.autoAwayMinutes
          ? `Even without /away, a chat that finishes or needs you pings you if the PC has been idle ${config.autoAwayMinutes}+ minutes. No messages otherwise. /away forces pings on, /back turns them off until you next use the PC.`
          : "Turn it on with /away and off with /back.",
        "",
        "<b>Commands</b>",
        ...COMMANDS.map((c) => `/${c.command} — ${esc(c.description)}`),
      ].join("\n"),
    ),
  );

  bot.command("away", async (ctx) => {
    await setAway(true, false);
    return html(ctx, "🚶 <b>Away mode on</b>\nFinished chats will ping you here and wait for your reply.");
  });

  bot.command("back", async (ctx) => {
    const n = await setAway(false, false);
    return html(ctx, `🖥️ <b>Away mode off</b>${n ? `\nReleased ${n} waiting chat${n > 1 ? "s" : ""}.` : ""}`);
  });

  const showDashboard = async (ctx: Context) => {
    await refreshTopics(); // picks up threaded mode right after you switch it on in @BotFather
    const d = dashboard();
    return html(ctx, d.html, d.kb);
  };
  bot.command(["status", "sessions"], showDashboard);

  bot.command("last", async (ctx) => {
    const s = pickSession(ctx);
    if (!s?.lastMessage) return html(ctx, "<i>No answer stored for the current chat yet.</i>");
    await sendText(s, "last", s.lastMessage, { footer: `${ago(s.lastActive)} · reply to continue` });
  });

  bot.command("projects", (ctx) => {
    const p = loadProjects();
    const lines = Object.entries(p).map(([k, v]) => `• <b>${esc(k)}</b>  <code>${esc(v)}</code>`);
    return html(ctx, lines.length ? `<b>Projects</b>\n${lines.join("\n")}\n\n<i>Start one with /new &lt;project&gt; &lt;prompt&gt;</i>` : "No projects. Add them to projects.json.");
  });

  bot.command("new", async (ctx) => {
    const m = (ctx.match ?? "").trim().match(/^(\S+)\s+([\s\S]+)$/);
    if (!m) return html(ctx, "Usage: <code>/new &lt;project&gt; &lt;prompt&gt;</code>\nSee /projects.");
    await html(ctx, await h.newSession(m[1], m[2]));
  });

  bot.command("stop", (ctx) => {
    let s = pickSession(ctx);
    // Without a reply, prefer the chat the bridge is actually running.
    if (!ctx.message?.reply_to_message && (!s || !h.runningIds().includes(s.id))) {
      const ids = h.runningIds();
      if (ids.length === 1) s = state.sessions[ids[0]];
      else if (ids.length > 1) return html(ctx, "Several chats are running. Reply /stop to one of their messages, or tap its ⏹ Stop button.");
    }
    if (!s) return html(ctx, "<i>No current chat.</i>");
    return html(ctx, h.stop(s) ? `⏹ Stopping ${esc(chatName(s))}` : "That chat runs in the Claude app, so it can't be stopped from here.");
  });

  bot.command("clear", (ctx) =>
    html(ctx, "🧹 <b>Delete every message in this chat?</b>\n<i>Telegram only lets the bot delete messages from the last 48 hours.</i>", new InlineKeyboard().text("🗑 Delete all", "clear:yes").text("Cancel", "clear:no")),
  );

  bot.on("callback_query:data", async (ctx) => {
    const d = ctx.callbackQuery.data;
    if (d.startsWith("clear:")) {
      await ctx.answerCallbackQuery(d === "clear:yes" ? "Deleting…" : undefined);
      if (d === "clear:no") return ctx.deleteMessage().catch(() => {});
      void clearChat(); // don't hold up other updates while deleting
      return;
    }
    if (d === "dash" || d.startsWith("away:") || d.startsWith("sel:") || d.startsWith("mute:")) {
      let toast: string | undefined;
      if (d.startsWith("away:")) {
        const n = await setAway(d === "away:1", false);
        toast = d === "away:1" ? "Away mode on" : `Away mode off${n ? `, released ${n}` : ""}`;
      } else if (d.startsWith("sel:")) {
        const s = state.sessions[d.slice(4)];
        if (s) {
          state.pinned = state.pinned === s.id ? undefined : s.id;
          if (state.pinned) state.current = s.id;
          toast = state.pinned ? `Plain messages → ${chatTitle(s)}` : "Unpinned";
        }
      } else if (d.startsWith("mute:")) {
        const s = state.sessions[d.slice(5)];
        if (s) {
          s.muted = !s.muted;
          if (s.muted) cancelWaiters(s.id, "muted");
          toast = s.muted ? `Muted ${chatTitle(s)}` : `Unmuted ${chatTitle(s)}`;
        }
      }
      save();
      await ctx.answerCallbackQuery(toast);
      const dsh = dashboard();
      return ctx.editMessageText(dsh.html, { parse_mode: "HTML", reply_markup: dsh.kb }).catch(() => {});
    }
    if (d.startsWith("stop:")) {
      const s = state.sessions[d.slice(5)];
      const ok = !!s && h.stop(s);
      return ctx.answerCallbackQuery(ok ? "Stopping…" : "Already finished");
    }
    if (d.startsWith("full:")) {
      const t = fullTexts.get(d.slice(5));
      await ctx.answerCallbackQuery();
      if (!t) return html(ctx, "<i>That text is no longer stored.</i>");
      const sid = state.msgMap[String(ctx.callbackQuery.message?.message_id)];
      const parts = mdChunks(t);
      for (const [i, p] of parts.entries()) {
        const m = await sendHtml(`${parts.length > 1 ? `<i>Part ${i + 1} of ${parts.length}</i>\n\n` : ""}${md(p)}`, { silent: i > 0 });
        if (sid) state.msgMap[String(m.message_id)] = sid; // replies to these still reach the chat
      }
      save();
      return;
    }
    if (d.startsWith("bg:")) {
      const p = pendingResumes.get(d.slice(3));
      pendingResumes.delete(d.slice(3));
      await ctx.answerCallbackQuery();
      await ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      const s = p && state.sessions[resolveId(p.sessionId)!];
      if (!p || !s) return html(ctx, "<i>That request expired.</i>");
      return html(ctx, (await h.lateReply(s, p.text, true)).text);
    }
    if (d.startsWith("w:")) {
      const [, id, val] = d.split(":");
      const w = waiters.get(id);
      if (!w) {
        await ctx.answerCallbackQuery("Already answered or expired");
        return ctx.editMessageReplyMarkup({ reply_markup: undefined }).catch(() => {});
      }
      if (w.kind === "reply") {
        if (val === "done") {
          await ctx.answerCallbackQuery("The chat will stop");
          return w.resolve(null, "Done button");
        }
        if (val === "mute") {
          const s = state.sessions[w.sessionId];
          if (s) s.muted = true;
          save();
          await ctx.answerCallbackQuery("Muted. Unmute in /status");
          return w.resolve(null, "muted", "🔕 <i>Muted: this chat won't ping you. Unmute in /status.</i>");
        }
        const q = config.quickReplies[Number(val.slice(1))];
        if (!q) return ctx.answerCallbackQuery();
        await ctx.answerCallbackQuery(`Sent: ${q.label}`);
        return w.resolve(q.text, "answered", `↩️ <i>You tapped: ${esc(q.label)}</i>`);
      }
      if (w.kind === "permission") {
        if (val === "all") {
          await ctx.answerCallbackQuery("Allowed for the rest of this chat");
          return w.resolve({ behavior: "allow", all: true }, "answered", "♾ <i>Allowed for the rest of this chat</i>");
        }
        const allow = val === "0";
        await ctx.answerCallbackQuery(allow ? "Allowed" : "Denied");
        return w.resolve(
          allow ? { behavior: "allow" } : { behavior: "deny", message: "The user denied this from Telegram." },
          "answered",
          allow ? "✅ <i>Allowed</i>" : "⛔ <i>Denied</i>",
        );
      }
      // question
      if (val === "done") {
        await ctx.answerCallbackQuery();
        const a = [...w.picked!].map((i) => w.options![i]).join(", ");
        return w.resolve(a, "answered", `☑ <i>Answered: ${esc(a || "nothing")}</i>`);
      }
      const i = Number(val);
      if (!w.multi) {
        await ctx.answerCallbackQuery(w.options![i]);
        return w.resolve(w.options![i], "answered", `☑ <i>Answered: ${esc(w.options![i])}</i>`);
      }
      w.picked!.has(i) ? w.picked!.delete(i) : w.picked!.add(i);
      const kb = new InlineKeyboard();
      w.options!.forEach((o, j) => kb.text(`${w.picked!.has(j) ? "☑ " : ""}${o}`, `w:${id}:${j}`).row());
      kb.text("✔ Done", `w:${id}:done`);
      await ctx.answerCallbackQuery();
      return ctx.editMessageReplyMarkup({ reply_markup: kb }).catch(() => {});
    }
    return ctx.answerCallbackQuery();
  });

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    // A reply that starts with "/" (e.g. a path) is meant for the chat, not a command.
    if (text.startsWith("/") && !ctx.message.reply_to_message) return html(ctx, "Unknown command. See /help");
    const s = pickSession(ctx);
    if (!s) return html(ctx, "<i>No chat yet.</i> Start one with /new, or wait for a chat to ping you.");
    const how = ctx.message.reply_to_message ? "reply-to" : `plain (current ${state.current?.slice(0, 8)}, pinned ${state.pinned?.slice(0, 8) ?? "-"})`;
    log(`telegram text → ${s.id.slice(0, 8)} via ${how}`);
    state.current = s.id;
    save();

    // Prefer the prompt you replied to. Replying to some other (older) message must not
    // silently turn your text into a "deny" for an open permission prompt.
    // Only a reply to one of the bot's messages counts (inside a topic every message "replies" to the topic).
    const r0 = ctx.message.reply_to_message?.message_id;
    const replyTo = r0 && state.msgMap[String(r0)] ? r0 : undefined;
    const exact = replyTo ? [...waiters.values()].find((x) => x.msgId === replyTo) : undefined;
    let w = exact ?? pendingFor(s.id);
    if (!exact && replyTo && w?.kind === "permission") w = undefined;
    if (w) {
      if (w.kind === "permission") w.resolve({ behavior: "deny", message: `The user denied this and said: ${text}` }, "answered", `⛔ <i>Denied: ${quote(text)}</i>`);
      else w.resolve(text, "answered", `↩️ <i>You replied: ${quote(text)}</i>`);
      return ack(ctx, s);
    }
    const r = await h.lateReply(s, text);
    if (!r.confirm) return html(ctx, r.text);
    const key = shortId();
    pendingResumes.set(key, { sessionId: s.id, text });
    return html(ctx, r.text, new InlineKeyboard().text("▶️ Run it in the background", `bg:${key}`));
  });

  bot.catch((err) => console.error("Telegram error:", err.error));
}

let clearing = false;
/** Delete every message in the chat, newest first (Telegram only allows this for the last 48 hours). */
export async function clearChat(): Promise<void> {
  if (clearing || !bot) return;
  clearing = true;
  try {
    const max = (state.maxMsgId ?? 0) + 2;
    const floor = Math.max(state.clearedUpTo ?? 0, max - 3000);
    for (let end = max; end > floor; end -= 100) {
      const ids = Array.from({ length: Math.min(100, end - floor) }, (_, k) => end - k);
      await bot.api.deleteMessages(config.allowedUserId, ids).catch((e) => log(`deleteMessages ≤${end}: ${e.description ?? e}`));
    }
    // Deleting a topic deletes all its messages.
    for (const [tid, sid] of Object.entries(state.topics)) {
      await bot.api.deleteForumTopic(config.allowedUserId, Number(tid)).catch((e) => log(`delete topic ${tid}: ${e.description ?? e}`));
      const s = state.sessions[sid];
      if (s) (s.topicId = undefined), (s.topicName = undefined);
    }
    state.topics = {};
    state.clearedUpTo = max;
    state.msgMap = {};
    save();
    log(`/clear deleted messages ${floor + 1}–${max}`);
  } finally {
    clearing = false;
  }
}

/**
 * Start the Telegram bot if TELEGRAM_BOT_TOKEN is set. grammy is imported here, not at startup,
 * so without a token it never loads (about 19 MB of RAM saved). Returns whether Telegram is on.
 */
export async function startTelegram(h: Handlers): Promise<boolean> {
  if (!config.botToken) return false;
  const [{ Bot }, { autoRetry }] = await Promise.all([import("grammy"), import("@grammyjs/auto-retry")]);
  // TELEGRAM_API_ROOT is only for tests (points at a fake Telegram server).
  const b = new Bot(config.botToken, process.env.TELEGRAM_API_ROOT ? { client: { apiRoot: process.env.TELEGRAM_API_ROOT } } : {});
  // Retry on Telegram rate limits (429) and network blips instead of dropping pings.
  b.api.config.use(autoRetry({ maxRetryAttempts: 5, maxDelaySeconds: 60, rethrowInternalServerErrors: false }));
  // Remember the highest message id in the chat, so /clear knows what to delete.
  b.api.config.use(async (prev, method, payload, signal) => {
    const r = await prev(method, payload, signal);
    const id = (r as any).ok && (r as any).result?.message_id;
    if (typeof id === "number" && id > (state.maxMsgId ?? 0)) {
      state.maxMsgId = id;
      save();
    }
    return r;
  });
  bot = b;
  initBot(b, h);
  // Shows the commands in Telegram's "/" menu.
  b.api.setMyCommands(COMMANDS).catch((e) => log("setMyCommands failed:", e.description ?? e));
  void b.start({
    onStart: (me) => {
      console.log(`Telegram bot @${me.username} running. Away mode: ${state.away ? "ON" : "OFF"}`);
      if (!config.allowedUserId) console.log("TELEGRAM_USER_ID not set: send /start to the bot to get it.");
      void refreshTopics();
      setInterval(() => void refreshTopics(), 5 * 60_000).unref();
    },
  });
  return true;
}

export function stopTelegram() {
  void bot?.stop();
}
