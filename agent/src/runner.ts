import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import { InlineKeyboard } from "./keyboard.js";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { loadProjects } from "./config.js";
import { state, touch, save, isBusy, type Session } from "./state.js";
import { askPermission, askQuestions, autoAllowed, sendFor, sendText, sendPlain, editHtml, log } from "./bot.js";
import { esc, cut, chatName, header, toolAction } from "./format.js";

const running = new Map<string, AbortController>();

/** Telegram failures must never crash a run (or the bridge). */
const safe = <T>(p: Promise<T>) => p.catch((e) => (log(`send failed: ${e?.description ?? e}`), undefined));

function canUseToolFor(getSession: () => Session): CanUseTool {
  return async (toolName, input, { signal }) => {
    const s = getSession();
    // A muted chat can't reach you, so nothing new can be approved.
    if (s.muted && !(toolName !== "AskUserQuestion" && autoAllowed(s, toolName, input)))
      return { behavior: "deny", message: "The user muted this chat in the Telegram bridge, so nothing can be approved right now. Stop and summarise what you need." };
    if (toolName === "AskUserQuestion") {
      const answers = await askQuestions(s, (input as any).questions ?? [], signal);
      if (!answers) return { behavior: "deny", message: "No answer from the user in time." };
      return { behavior: "allow", updatedInput: { ...input, answers } };
    }
    if (autoAllowed(s, toolName, input)) return { behavior: "allow", updatedInput: input };
    const a = await askPermission(s, toolName, input, signal);
    if (!a) return { behavior: "deny", message: "No answer from the user in time." };
    return a.behavior === "allow" ? { behavior: "allow", updatedInput: input } : a;
  };
}

/** What a tool call is doing, in a few words, for the live progress card. */
function activity(name: string, input: any): string {
  const target = input?.file_path ? basename(String(input.file_path)) : input?.command ? String(input.command).split("\n")[0].slice(0, 50) : input?.pattern ?? input?.url ?? "";
  return `${toolAction(name)}${target ? `: ${target}` : ""}`;
}

const mins = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** Run a prompt in a new or existing session in the background; results go to Telegram. */
async function run(prompt: string, cwd: string, resume?: string) {
  const abort = new AbortController();
  const started = Date.now();
  // Until the SDK tells us the id, use a placeholder session so permission prompts have a tag.
  let session: Session = resume
    ? touch(resume, cwd, { busy: true, runnerActive: true })
    : ({ id: "pending", cwd, title: cut(prompt, 40), lastActive: Date.now(), busy: true, runnerActive: true } as Session);
  if (resume) running.set(resume, abort);

  // One "working" card per run, edited in place (at most every 8 s) instead of many messages.
  let card: number | undefined;
  let lastEdit = 0;
  const steps: string[] = [];
  const cardHtml = (status: "working" | "done" | "error" | "stopped", note = "") =>
    `${header(session, status, mins(Date.now() - started))}\n\n<i>${esc(cut(prompt, 200))}</i>${steps.length ? `\n\n${steps.slice(-4).map((x) => `• ${esc(x)}`).join("\n")}` : ""}${note ? `\n\n${note}` : ""}`;
  const stopKb = () => new InlineKeyboard().text("⏹ Stop", `stop:${session.id}`);
  const updateCard = async (force = false) => {
    if (!card || (!force && Date.now() - lastEdit < 8000)) return;
    lastEdit = Date.now();
    await safe(editHtml(card, cardHtml("working"), stopKb()));
  };

  try {
    // Loaded on first use: the SDK is ~20 MB of RAM that the agent doesn't need while it only relays hooks.
    const { query } = await import("@anthropic-ai/claude-agent-sdk");
    const q = query({
      prompt,
      options: {
        cwd,
        resume,
        abortController: abort,
        canUseTool: canUseToolFor(() => session),
        // Lets hook.mjs ignore events from sessions the bridge already handles.
        env: { ...process.env, BRIDGE_MANAGED: "1" },
      },
    });
    for await (const m of q) {
      if (m.type === "system" && m.subtype === "init") {
        if (session.id === "pending") {
          session = touch(m.session_id, cwd, { title: cut(prompt, 40), busy: true, runnerActive: true, origin: "bridge" });
          running.set(session.id, abort);
        }
        const r = await safe(sendFor(session, "working", `<i>${esc(cut(prompt, 200))}</i>`, { kb: stopKb(), silent: true, extra: "0s" }));
        card = r?.msg.message_id;
      }
      if (m.type === "assistant") {
        for (const c of (m.message?.content ?? []) as any[]) if (c.type === "tool_use") steps.push(activity(c.name, c.input));
        await updateCard();
      }
      if (m.type === "result") {
        touch(session.id, cwd, { busy: false, runnerActive: false, lastMessage: m.subtype === "success" ? m.result : undefined });
        if (card) await safe(editHtml(card, cardHtml(m.subtype === "success" ? "done" : "error", `<i>${steps.length} step${steps.length === 1 ? "" : "s"}</i>`)));
        // The answer is a new message, so your phone plays a sound.
        if (m.subtype === "success") await safe(sendText(session, "done", m.result, { footer: "↩️ Reply to continue this chat", silent: session.muted }));
        else await safe(sendFor(session, "ended", esc(m.subtype), { silent: session.muted }));
      }
    }
  } catch (e) {
    const stopped = abort.signal.aborted;
    if (card) await safe(editHtml(card, cardHtml(stopped ? "stopped" : "error")));
    const detail = stopped ? "" : esc((e as Error).message);
    if (session.id !== "pending") await safe(sendFor(session, stopped ? "stopped" : "error", detail));
    else await safe(sendPlain(`${stopped ? "⏹ <b>Stopped</b>" : "🔴 <b>Error</b>"}\n${detail}`));
  } finally {
    running.delete(session.id);
    if (session.id !== "pending") touch(session.id, cwd, { busy: false, runnerActive: false });
    save();
  }
}

export async function newSession(project: string, prompt: string): Promise<string> {
  const projects = loadProjects();
  const cwd = projects[project];
  if (!cwd) return `Unknown project <b>${esc(project)}</b>. See /projects.`;
  if (!existsSync(cwd)) return `The folder for <b>${esc(project)}</b> doesn't exist: <code>${esc(cwd)}</code>`;
  void run(prompt, cwd).catch((e) => log("run failed:", e));
  return `🚀 Starting a chat in <b>${esc(project)}</b>…`;
}

/** Returns Telegram HTML. */
export async function lateReply(s: Session, text: string, force = false): Promise<{ text: string; confirm?: boolean }> {
  const name = `<b>${esc(chatName(s))}</b>`;
  if (s.runnerActive) return { text: `⏳ ${name} is still working. Reply after it finishes, or /stop it.` };
  if (isBusy(s)) return { text: `⏳ ${name} is busy in the Claude app. Reply when it pings you.` };
  if (!s.cwd || !existsSync(s.cwd)) return { text: `Can't continue ${name}: its folder is unknown.` };
  // A session from the Claude app may still be open there; running it a second time in the
  // background writes to the same conversation, so only do that when you say so.
  if (s.origin !== "bridge" && !force)
    return {
      text: `${name} isn't waiting for a reply.\n<i>It may still be open in the Claude app, so running your message in the background could clash with it.</i>`,
      confirm: true,
    };
  void run(text, s.cwd, s.id).catch((e) => log("run failed:", e));
  return { text: `▶️ Running in ${name} in the background.\n<i>The Claude app shows this only after you reopen the chat.</i>` };
}

export function stop(s: Session): boolean {
  const a = running.get(s.id);
  if (!a) return false;
  a.abort();
  return true;
}

export function runningIds() {
  return [...running.keys()].filter((id) => state.sessions[id]);
}
