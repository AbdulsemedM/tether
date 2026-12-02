// Auto away with a faked idle time: no timer messages, pings only when idle, quiet release on return.
// Run: node scripts/auto-away-test.mjs
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ME = 4242, TG_PORT = 18911, BRIDGE_PORT = 18912, SECRET = "s";
const sent = [], edits = [];
let polls = 0;
const tg = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", async () => {
    const method = req.url.split("/").pop();
    const p = b ? JSON.parse(b) : {};
    const ok = (result) => res.end(JSON.stringify({ ok: true, result }));
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "t", username: "testbot" });
    if (method === "getUpdates") {
      polls++;
      await new Promise((r) => setTimeout(r, 500));
      return ok([]);
    }
    if (method === "sendMessage") {
      const m = { message_id: 100 + sent.length, chat: { id: ME, type: "private" }, date: 0, text: p.text };
      sent.push(m);
      return ok(m);
    }
    if (method === "editMessageText") edits.push(p);
    return ok(true);
  });
});
await new Promise((r) => tg.listen(TG_PORT, "127.0.0.1", r));

const dir = mkdtempSync(join(tmpdir(), "bridge-away-"));
const idleFile = join(dir, "idle");
writeFileSync(idleFile, "0");
const env = {
  ...process.env, TELEGRAM_BOT_TOKEN: "1:a", TELEGRAM_USER_ID: String(ME), BRIDGE_SECRET: SECRET, BRIDGE_PORT: String(BRIDGE_PORT), RELAY_EMBEDDED: "0", RELAY_URL: "",
  TELEGRAM_API_ROOT: `http://127.0.0.1:${TG_PORT}`, BRIDGE_DATA_DIR: dir, AUTO_AWAY_MINUTES: "10", BRIDGE_FAKE_IDLE_FILE: idleFile, WAIT_SECONDS: "60",
};
const br = spawn(process.execPath, [createRequire(import.meta.url).resolve("tsx/cli"), "src/bridge.ts"], { cwd: root, env });
let log = "";
br.stdout.on("data", (d) => (log += d));
br.stderr.on("data", (d) => (log += d));
await new Promise((r) => setTimeout(r, 2500));

const hook = (p) => fetch(`http://127.0.0.1:${BRIDGE_PORT}/hook`, { method: "POST", headers: { "x-bridge-secret": SECRET }, body: JSON.stringify(p) }).then((r) => r.json());
const until = async (fn, ms = 25000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 100)); } };
let fails = 0;
const check = (n, c, x = "") => { console.log(`${c ? "PASS" : "FAIL"}  ${n} ${c ? "" : x}`); if (!c) fails++; };
const S = { session_id: "eeeeeeee-1", cwd: "C:\\work\\e" };

try {
  // Idle for a long time, but nothing running → no messages at all.
  writeFileSync(idleFile, "3600");
  await new Promise((r) => setTimeout(r, 1500));
  check("idle with no chat running sends nothing", sent.length === 0, JSON.stringify(sent.map((m) => m.text)));

  // At the PC (idle 5 s): a chat finishes → no ping, returns at once.
  writeFileSync(idleFile, "5");
  await hook({ ...S, hook_event_name: "UserPromptSubmit", prompt: "task one" });
  check("at the PC: Stop doesn't ping", JSON.stringify(await hook({ ...S, hook_event_name: "Stop", last_assistant_message: "one done" })) === "{}" && sent.length === 0);

  // Away from the PC (idle 15 min): the chat pings and waits.
  writeFileSync(idleFile, "900");
  const p = hook({ ...S, hook_event_name: "Stop", last_assistant_message: "two done" });
  await until(() => sent.some((m) => m.text.includes("two done")));
  check("idle 15 min: Stop pings and waits", true);

  // Back at the PC: within ~15 s the wait is released quietly, the ping says so, no extra message.
  const before = sent.length;
  writeFileSync(idleFile, "2");
  const out = await p;
  check("back at the PC releases the wait", JSON.stringify(out) === "{}");
  await until(() => edits.some((e) => e.text?.includes("back at the PC")));
  check("…the ping is edited to say so, no new message", sent.length === before);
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
