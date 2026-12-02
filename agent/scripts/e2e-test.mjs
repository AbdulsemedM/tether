// End-to-end test with a fake Telegram API: hooks -> bridge -> "Telegram" -> replies -> hook output.
// Run: node scripts/e2e-test.mjs
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ME = 4242;
const TG_PORT = 18901, BRIDGE_PORT = 18902, SECRET = "testsecret";

// ---- fake Telegram ----
const sent = [], edits = [], reactions = [];
let updates = [], updId = 1, msgId = 100, pollWaiter = null;
const push = (u) => { updates.push({ update_id: updId++, ...u }); pollWaiter?.(); };
const tg = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", async () => {
    const method = req.url.split("/").pop();
    const p = b ? JSON.parse(b) : {};
    const ok = (result) => res.end(JSON.stringify({ ok: true, result }));
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "t", username: "testbot" });
    if (method === "deleteWebhook") return ok(true);
    if (method === "getUpdates") {
      const off = p.offset ?? 0;
      updates = updates.filter((u) => u.update_id >= off);
      if (!updates.length) await new Promise((r) => { pollWaiter = r; setTimeout(r, 1000); });
      pollWaiter = null;
      return ok(updates.filter((u) => u.update_id >= off));
    }
    if (method === "sendMessage") {
      const m = { message_id: ++msgId, chat: { id: p.chat_id, type: "private" }, date: 0, text: p.text, parse_mode: p.parse_mode, reply_markup: p.reply_markup };
      sent.push(m);
      return ok(m);
    }
    if (method === "editMessageText") edits.push(p);
    if (method === "setMessageReaction") reactions.push(p);
    return ok(true);
  });
});
await new Promise((r) => tg.listen(TG_PORT, "127.0.0.1", r));

// ---- bridge (in a temp copy of data/) ----
const env = {
  ...process.env,
  TELEGRAM_BOT_TOKEN: "123:abc",
  TELEGRAM_USER_ID: String(ME),
  BRIDGE_SECRET: SECRET,
  RELAY_EMBEDDED: "0", // a real agent/.env must not leak into tests
  RELAY_URL: "",
  BRIDGE_PORT: String(BRIDGE_PORT),
  TELEGRAM_API_ROOT: `http://127.0.0.1:${TG_PORT}`,
  EXCLUDE_DIRS: "C:\\secret",
  WAIT_SECONDS: "20",
  AUTO_AWAY_MINUTES: "0",
  BRIDGE_DATA_DIR: mkdtempSync(join(tmpdir(), "bridge-test-")),
};
const br = spawn(process.execPath, [createRequire(import.meta.url).resolve("tsx/cli"), "src/bridge.ts"], { cwd: root, env });
let log = "";
br.stdout.on("data", (d) => (log += d));
br.stderr.on("data", (d) => (log += d));
await new Promise((r) => setTimeout(r, 2500));

// hook.mjs reads .env next to itself, so call the server directly with the same payloads it would send.
const hook = (payload) =>
  fetch(`http://127.0.0.1:${BRIDGE_PORT}/hook`, {
    method: "POST",
    headers: { "x-bridge-secret": SECRET, "content-type": "application/json" },
    body: JSON.stringify(payload),
  }).then((r) => r.json());
const from = { id: ME, is_bot: false, first_name: "me" };
const chat = { id: ME, type: "private" };
const text = (t, replyTo) =>
  push({ message: { message_id: 9000 + updId, from, chat, date: 0, text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(" ")[0].length }] } : {}), ...(replyTo ? { reply_to_message: { message_id: replyTo, chat, date: 0 } } : {}) } });
const tap = (data) => push({ callback_query: { id: String(updId), from, chat_instance: "x", data, message: { message_id: 1, chat, date: 0 } } });
const until = async (fn, ms = 5000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 50)); } };
const button = (m, label) => m.reply_markup.inline_keyboard.flat().find((b) => b.text.includes(label))?.callback_data;
const tmp = mkdtempSync(join(tmpdir(), "bridge-transcripts-"));
const transcript = (name, entries) => {
  const p = join(tmp, name + ".jsonl");
  writeFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return p;
};
let fails = 0;
const check = (name, cond, extra = "") => { console.log(`${cond ? "PASS" : "FAIL"}  ${name} ${cond ? "" : extra}`); if (!cond) fails++; };

try {
  const A = { session_id: "aaaaaaaa-1", cwd: "C:\\work\\alpha" };
  const B = { session_id: "bbbbbbbb-2", cwd: "C:\\work\\beta" };
  await hook({ ...A, hook_event_name: "UserPromptSubmit", prompt: "fix login" });
  await hook({ ...B, hook_event_name: "UserPromptSubmit", prompt: "write docs" });

  // Not away: Stop returns immediately with nothing.
  check("not away → Stop does nothing", JSON.stringify(await hook({ ...A, hook_event_name: "Stop", last_assistant_message: "x" })) === "{}");

  text("/away");
  await until(() => sent.some((m) => m.text.includes("Away mode on")));

  // Two sessions finish and wait.
  const pA = hook({ ...A, hook_event_name: "Stop", last_assistant_message: "Login fixed." });
  await until(() => sent.some((m) => m.text.includes("Login fixed.")));
  const pB = hook({ ...B, hook_event_name: "Stop", last_assistant_message: "Docs written." });
  await until(() => sent.some((m) => m.text.includes("Docs written.")));
  const msgA = sent.find((m) => m.text.includes("Login fixed."));
  check("header: chat title + status on line 1, project on line 2", /^.. <b>fix login<\/b> · 🟢 Finished\n<i>📁 alpha/.test(msgA.text) && msgA.parse_mode === "HTML", msgA.text);
  check("A and B get different colours", msgA.text.slice(0, 2) !== sent.find((m) => m.text.includes("Docs written.")).text.slice(0, 2));

  // Reply to A's message → A, even though B pinged last.
  text("now add tests", msgA.message_id);
  const outA = await pA;
  check("reply-to routes to A", outA.decision === "block" && outA.reason.includes("now add tests"), JSON.stringify(outA));
  await until(() => edits.some((e) => e.message_id === msgA.message_id));
  check("answered ping is edited to show your reply", edits.find((e) => e.message_id === msgA.message_id).text.includes("You replied: now add tests"));
  check("your reply gets a 👍 reaction", reactions.length >= 1);

  // Plain message → last session that pinged (B).
  text("looks good, commit it");
  const outB = await pB;
  check("plain message routes to last (B)", outB.decision === "block" && outB.reason.includes("commit it"), JSON.stringify(outB));

  // Permission with buttons.
  const pP = hook({ ...A, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "rm -rf build" } });
  await until(() => sent.some((m) => m.text.includes("Needs permission")));
  const perm = sent.find((m) => m.text.includes("Needs permission"));
  tap(perm.reply_markup.inline_keyboard[0][1].callback_data); // Deny
  const outP = await pP;
  check("permission deny button", outP.hookSpecificOutput?.decision?.behavior === "deny", JSON.stringify(outP));

  // AskUserQuestion with buttons.
  const qs = { questions: [{ question: "Which DB?", header: "DB", multiSelect: false, options: [{ label: "Postgres" }, { label: "SQLite" }] }] };
  const pQ = hook({ ...B, hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: qs });
  await until(() => sent.some((m) => m.text.includes("Which DB?")));
  const qm = sent.find((m) => m.text.includes("Which DB?"));
  tap(qm.reply_markup.inline_keyboard[1][0].callback_data); // SQLite
  const outQ = await pQ;
  check("question answered by button", outQ.hookSpecificOutput?.updatedInput?.answers?.["Which DB?"] === "SQLite", JSON.stringify(outQ));

  // "Done" button lets the session stop.
  const pD = hook({ ...A, hook_event_name: "Stop", last_assistant_message: "Tests added." });
  await until(() => sent.some((m) => m.text.includes("Tests added.")));
  const dm = sent.find((m) => m.text.includes("Tests added."));
  tap(button(dm, "Let it stop"));
  check("Done button → session stops", JSON.stringify(await pD) === "{}");

  // Quick-reply button sends its text.
  const pQR = hook({ ...A, hook_event_name: "Stop", last_assistant_message: "Refactor done." });
  await until(() => sent.some((m) => m.text.includes("Refactor done.")));
  tap(button(sent.find((m) => m.text.includes("Refactor done.")), "Run tests"));
  const outQR = await pQR;
  check("quick reply 'Run tests'", outQR.decision === "block" && outQR.reason.includes("Run the tests"), JSON.stringify(outQR));

  // Background wake (task-notification) → no ping, no wait.
  const bgT = transcript("bg", [
    { type: "user", message: { role: "user", content: "real prompt from me" } },
    { type: "assistant", message: { content: [{ type: "text", text: "earlier answer" }] } },
    { type: "user", message: { role: "user", content: "<task-notification>\n<task-id>x</task-id>\n</task-notification>" } },
    { type: "assistant", message: { content: [{ type: "text", text: "A watcher timed out." }] } },
  ]);
  const beforeBg = sent.length;
  const outBg = await hook({ ...A, hook_event_name: "Stop", transcript_path: bgT, last_assistant_message: "A watcher timed out." });
  check("background-started turn → no ping", JSON.stringify(outBg) === "{}" && sent.length === beforeBg);

  // Human-started turn with background work still running → ping, but don't hold the chat.
  const humanT = transcript("human", [{ type: "user", message: { role: "user", content: "<system-reminder>ctx</system-reminder>\nplease deploy" } }]);
  const outBw = await hook({ ...A, hook_event_name: "Stop", transcript_path: humanT, last_assistant_message: "Deploy started.", background_tasks: [{ id: "t1" }] });
  check("background work running → notify without waiting", JSON.stringify(outBw) === "{}" && sent.some((m) => m.text.includes("Deploy started.") && m.text.includes("background work")));

  // "Allow all in this chat" → the next request for that tool is allowed without asking.
  const pAll = hook({ ...B, hook_event_name: "PermissionRequest", tool_name: "WebFetch", tool_input: { url: "https://example.com" } });
  await until(() => sent.some((m) => m.text.includes("Open a web page")));
  tap(button(sent.find((m) => m.text.includes("Open a web page")), "Allow all"));
  check("Allow all → allowed", (await pAll).hookSpecificOutput?.decision?.behavior === "allow");
  const beforeAll = sent.length;
  const outAll2 = await hook({ ...B, hook_event_name: "PermissionRequest", tool_name: "WebFetch", tool_input: { url: "https://example.org" } });
  check("…and the next WebFetch is allowed without a ping", outAll2.hookSpecificOutput?.decision?.behavior === "allow" && sent.length === beforeAll);

  // Pinning a chat in /status makes plain messages go there even when another chat is waiting.
  tap(`sel:${A.session_id}`);
  await new Promise((r) => setTimeout(r, 400));
  const pPinB = hook({ ...B, hook_event_name: "Stop", last_assistant_message: "B waits." });
  await until(() => sent.some((m) => m.text.includes("B waits.")));
  text("for the pinned chat");
  await until(() => log.includes("telegram text → aaaaaaaa via plain"));
  check("plain message → pinned chat (A), not waiting B", true);
  tap(`sel:${A.session_id}`); // unpin
  await new Promise((r) => setTimeout(r, 400));
  text("for B", sent.find((m) => m.text.includes("B waits.")).message_id);
  check("B still answerable by reply", (await pPinB).reason?.includes("for B"));

  // Replying to an OLD message of a chat must not deny that chat's open permission prompt.
  const pPermOld = hook({ ...B, hook_event_name: "PermissionRequest", tool_name: "Edit", tool_input: { file_path: "C:\\work\\beta\\x.ts" } });
  await until(() => sent.some((m) => m.text.includes("Edit a file")));
  const oldB = sent.find((m) => m.text.includes("Docs written."));
  const beforeNote = sent.length;
  text("unrelated note", oldB.message_id);
  await until(() => sent.length > beforeNote); // the bot answers "busy"/"isn't waiting" instead of denying
  tap(button(sent.find((m) => m.text.includes("Edit a file")), "Allow"));
  check("reply to an old message leaves the permission prompt alone", (await pPermOld).hookSpecificOutput?.decision?.behavior === "allow");

  // A different chat ending in the same folder must NOT be merged into a new one.
  const ATr = transcript("a-old", [{ type: "user", uuid: "11111111-1111-1111-1111-111111111111", message: { role: "user", content: "fix login" } }]);
  await hook({ ...A, hook_event_name: "UserPromptSubmit", transcript_path: ATr, prompt: "fix login" });
  const C = { session_id: "cccccccc-4", cwd: A.cwd };
  await hook({ ...C, hook_event_name: "UserPromptSubmit", prompt: "other work" });
  await hook({ ...C, hook_event_name: "SessionEnd" });
  const D = { session_id: "dddddddd-5", cwd: A.cwd };
  await hook({ ...D, hook_event_name: "SessionStart", source: "startup", transcript_path: transcript("d", [{ type: "user", uuid: "22222222-2222-2222-2222-222222222222", message: { role: "user", content: "new" } }]) });
  await new Promise((r) => setTimeout(r, 300));
  check("unrelated new chat in the same folder is not merged", !log.includes("cccccccc continues as dddddddd"));

  // App restarts a chat: SessionEnd for A, SessionStart for a new id whose transcript has A's messages → same chat.
  const msgOldA = sent.filter((m) => /^.. <b>fix login<\/b> · /.test(m.text)).pop();
  await hook({ ...A, hook_event_name: "SessionEnd" });
  const A2 = { session_id: "aaaa2222-3", cwd: A.cwd };
  await hook({ ...A2, hook_event_name: "SessionStart", source: "resume", transcript_path: transcript("a-new", [{ type: "custom-title", customTitle: "fix login", sessionId: "aaaa2222-3" }, { type: "user", uuid: "11111111-1111-1111-1111-111111111111", sessionId: "aaaa2222-3", message: { role: "user", content: "fix login" } }]) });
  const pA2 = hook({ ...A2, hook_event_name: "Stop", last_assistant_message: "Back after restart." });
  await until(() => sent.some((m) => m.text.includes("Back after restart.")));
  const msgA2 = sent.find((m) => m.text.includes("Back after restart."));
  check("restarted chat keeps its title and colour", msgA2.text.includes("<b>fix login</b>") && msgA2.text.slice(0, 2) === msgOldA.text.slice(0, 2), msgA2.text.slice(0, 60));
  text("reply to the old message", msgOldA.message_id);
  check("reply to a pre-restart message reaches the new id", (await pA2).reason?.includes("reply to the old message"));

  // /back also releases permission prompts (not just finished pings).
  const pPermBack = hook({ ...B, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } });
  await until(() => sent.some((m) => m.text.includes("Run a command") && m.text.includes("ls")));
  text("/back");
  check("/back releases a waiting permission prompt", JSON.stringify(await pPermBack) === "{}");
  text("/away");
  await until(() => sent.filter((m) => m.text.includes("Away mode on")).length >= 2);

  // Excluded folder is ignored entirely.
  const before = sent.length;
  const outX = await hook({ session_id: "x", cwd: "C:\\secret\\sub", hook_event_name: "Stop", last_assistant_message: "pii" });
  check("excluded folder ignored", JSON.stringify(outX) === "{}" && sent.length === before);

  // Wrong secret rejected.
  const bad = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/hook`, { method: "POST", headers: { "x-bridge-secret": "nope" }, body: "{}" });
  check("wrong secret rejected", bad.status === 404);

  // Messages from someone else are ignored.
  const before2 = sent.length;
  push({ message: { message_id: 1, from: { id: 999, is_bot: false, first_name: "x" }, chat: { id: 999, type: "private" }, date: 0, text: "/away" } });
  await new Promise((r) => setTimeout(r, 800));
  check("stranger ignored", sent.length === before2);

  // /back releases waiting sessions.
  const pR = hook({ ...B, hook_event_name: "Stop", last_assistant_message: "Waiting…" });
  await until(() => sent.some((m) => m.text.includes("Waiting…")));
  text("/back");
  check("/back releases waiting session", JSON.stringify(await pR) === "{}");

  // Optional: a real (tiny) Claude run through the SDK runner.
  if (process.argv.includes("--runner")) {
    text("/new bridge Reply with exactly the word PONG and nothing else. Do not use any tools.");
    await until(() => sent.some((m) => m.text.includes("Finished") && m.text.includes("PONG")), 120000);
    const started = sent.find((m) => m.text.includes("Working"));
    check("/new runs a real session and reports back", !!started);
    const fin = sent.find((m) => m.text.includes("PONG"));
    // Late reply to that finished session resumes it.
    text("Now reply with exactly PING.", fin.message_id);
    await until(() => sent.some((m) => m.text.includes("Finished") && /\bPING\b/.test(m.text)), 120000);
    check("reply resumes the same session", true);
  }
} catch (e) {
  fails++;
  console.error("ERROR", e, "\nbridge log:\n" + log);
} finally {
  br.kill();
  tg.close();
  rmSync(env.BRIDGE_DATA_DIR, { recursive: true, force: true });
  rmSync(tmp, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} failed` : "\nAll passed");
process.exit(fails ? 1 : 0);
