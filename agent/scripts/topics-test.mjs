// Threaded mode: one Telegram topic per chat. Fake Telegram with has_topics_enabled = true.
// Run: node scripts/topics-test.mjs
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ME = 4242, TG_PORT = 18921, BRIDGE_PORT = 18922, SECRET = "s";
const sent = [], topics = [], renames = [], reactions = [];
let updates = [], updId = 1, msgId = 500, topicId = 1000, pollWaiter = null, deadTopic = null;
const push = (u) => { updates.push({ update_id: updId++, ...u }); pollWaiter?.(); };
const tg = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", async () => {
    const method = req.url.split("/").pop();
    const p = b ? JSON.parse(b) : {};
    const ok = (result) => res.end(JSON.stringify({ ok: true, result }));
    const fail = (d) => res.end(JSON.stringify({ ok: false, error_code: 400, description: d }));
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "t", username: "testbot", has_topics_enabled: true });
    if (method === "getUpdates") {
      const off = p.offset ?? 0;
      updates = updates.filter((u) => u.update_id >= off);
      if (!updates.length) await new Promise((r) => { pollWaiter = r; setTimeout(r, 1000); });
      pollWaiter = null;
      return ok(updates.filter((u) => u.update_id >= off));
    }
    if (method === "createForumTopic") {
      const tpc = { message_thread_id: ++topicId, name: p.name, icon_color: p.icon_color };
      topics.push(tpc);
      return ok(tpc);
    }
    if (method === "editForumTopic") renames.push(p);
    if (method === "setMessageReaction") reactions.push(p);
    if (method === "sendMessage") {
      if (p.message_thread_id && p.message_thread_id === deadTopic) return fail("Bad Request: message thread not found");
      const m = { message_id: ++msgId, chat: { id: ME, type: "private" }, date: 0, text: p.text, message_thread_id: p.message_thread_id, reply_markup: p.reply_markup };
      sent.push(m);
      return ok(m);
    }
    return ok(true);
  });
});
await new Promise((r) => tg.listen(TG_PORT, "127.0.0.1", r));

const dir = mkdtempSync(join(tmpdir(), "bridge-topics-"));
const env = {
  ...process.env, TELEGRAM_BOT_TOKEN: "1:a", TELEGRAM_USER_ID: String(ME), BRIDGE_SECRET: SECRET, BRIDGE_PORT: String(BRIDGE_PORT), RELAY_EMBEDDED: "0", RELAY_URL: "",
  TELEGRAM_API_ROOT: `http://127.0.0.1:${TG_PORT}`, BRIDGE_DATA_DIR: dir, AUTO_AWAY_MINUTES: "0", WAIT_SECONDS: "30",
};
const br = spawn(process.execPath, [createRequire(import.meta.url).resolve("tsx/cli"), "src/bridge.ts"], { cwd: root, env });
let log = "";
br.stdout.on("data", (d) => (log += d));
br.stderr.on("data", (d) => (log += d));
await new Promise((r) => setTimeout(r, 2500));

const hook = (p) => fetch(`http://127.0.0.1:${BRIDGE_PORT}/hook`, { method: "POST", headers: { "x-bridge-secret": SECRET }, body: JSON.stringify(p) }).then((r) => r.json());
const from = { id: ME, is_bot: false, first_name: "me" };
const chat = { id: ME, type: "private" };
// A message typed inside a topic: Telegram sets message_thread_id and "replies" to the topic's root message.
const inTopic = (t, thread) => push({ message: { message_id: 9000 + updId, from, chat, date: 0, text: t, message_thread_id: thread, is_topic_message: true, reply_to_message: { message_id: thread, chat, date: 0 }, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(" ")[0].length }] } : {}) } });
const general = (t) => push({ message: { message_id: 9000 + updId, from, chat, date: 0, text: t, ...(t.startsWith("/") ? { entities: [{ type: "bot_command", offset: 0, length: t.split(" ")[0].length }] } : {}) } });
const until = async (fn, ms = 6000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 50)); } };
let fails = 0;
const check = (n, c, x = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n} ${c ? "" : x}`); if (!c) fails++; };
const tr = (name, entries) => { const p = join(dir, name + ".jsonl"); writeFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n"); return p; };

try {
  general("/away");
  await until(() => sent.some((m) => m.text.includes("Away mode on")));

  const A = { session_id: "aaaaaaaa-1", cwd: "C:\\work\\alpha" };
  const B = { session_id: "bbbbbbbb-2", cwd: "C:\\work\\beta" };
  const aT = tr("a", [
    { type: "custom-title", customTitle: "Fix login bug" },
    { type: "user", message: { role: "user", content: "fix the login bug" } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "C:\\work\\alpha\\src\\auth.ts" } }] } },
    { type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "C:\\work\\alpha\\test\\auth.test.ts" } }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "Fixed the token refresh race." }] } },
  ]);
  const pA = hook({ ...A, hook_event_name: "Stop", transcript_path: aT, last_assistant_message: "Fixed the token refresh race." });
  const pB = hook({ ...B, hook_event_name: "Stop", last_assistant_message: "Docs written." });
  await until(() => sent.some((m) => m.text.includes("Fixed the token")) && sent.some((m) => m.text.includes("Docs written.")));
  const mA = sent.find((m) => m.text.includes("Fixed the token"));
  const mB = sent.find((m) => m.text.includes("Docs written."));
  check("each chat gets its own topic", topics.length === 2 && mA.message_thread_id && mB.message_thread_id && mA.message_thread_id !== mB.message_thread_id);
  check("topic is named after the chat", topics.some((t) => t.name === "Fix login bug"), JSON.stringify(topics));
  check("in-topic header is one compact line", /^<b>🟢 Finished<\/b>  <i>Fix login bug · \d\d:\d\d<\/i>\n/.test(mA.text), mA.text.slice(0, 80));
  check("files changed list (relative paths)", mA.text.includes("2 files changed") && mA.text.includes("<code>src/auth.ts</code>") && mA.text.includes("blockquote expandable"), mA.text);

  // Typing in B's topic → B, even though A pinged first and B's message wasn't replied to.
  inTopic("ship it", mB.message_thread_id);
  const outB = await pB;
  check("typing in a chat's topic reaches that chat", outB.reason?.includes("ship it"), JSON.stringify(outB));
  await until(() => reactions.length > 0);
  check("…with a 👍 reaction", true);
  inTopic("add tests too", mA.message_thread_id);
  check("…and A's topic reaches A", (await pA).reason?.includes("add tests too"));

  // A permission prompt in A's topic; typing there denies it with your reason.
  const pP = hook({ ...A, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm publish" } });
  await until(() => sent.some((m) => m.text.includes("Run a command")));
  check("permission prompt lands in the chat's topic", sent.find((m) => m.text.includes("Run a command")).message_thread_id === mA.message_thread_id);
  inTopic("not yet", mA.message_thread_id);
  const outP = await pP;
  check("typing in the topic answers the prompt there", outP.hookSpecificOutput?.decision?.behavior === "deny" && outP.hookSpecificOutput.decision.message.includes("not yet"));

  // Title change → topic renamed once.
  const aT2 = tr("a2", [{ type: "custom-title", customTitle: "Fix login + tests" }, { type: "user", message: { role: "user", content: "go" } }]);
  const pA2 = hook({ ...A, hook_event_name: "Stop", transcript_path: aT2, last_assistant_message: "Tests added." });
  await until(() => sent.some((m) => m.text.includes("Tests added.")));
  check("topic renamed when the chat's title changes", renames.some((r) => r.name === "Fix login + tests"));
  inTopic("ok", mA.message_thread_id);
  await pA2;

  // You deleted A's topic → the next message makes a new topic instead of failing.
  deadTopic = mA.message_thread_id;
  const pA3 = hook({ ...A, hook_event_name: "Stop", last_assistant_message: "After delete." });
  await until(() => sent.some((m) => m.text.includes("After delete.")));
  const m3 = sent.find((m) => m.text.includes("After delete."));
  check("deleted topic is recreated", m3.message_thread_id && m3.message_thread_id !== deadTopic && topics.length === 3);
  inTopic("fine", m3.message_thread_id);
  check("…and the new topic routes to the chat", (await pA3).reason?.includes("fine"));

  // Commands typed inside a topic answer in that topic.
  inTopic("/status", m3.message_thread_id);
  await until(() => sent.some((m) => m.text.includes("Away mode on") && m.message_thread_id === m3.message_thread_id));
  check("/status answers inside the topic you used", true);
} catch (e) {
  fails++;
  console.error("ERROR", e, "\n" + log);
} finally {
  br.kill();
  tg.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} failed` : "\nAll passed");
process.exit(fails ? 1 : 0);
