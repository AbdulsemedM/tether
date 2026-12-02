// End-to-end test of the mobile app path: relay + agent (with a fake Telegram) + a scripted phone.
// The phone pairs with the QR link, then answers a permission prompt and a "finished" reply.
// Run: npx tsx scripts/app-e2e-test.ts
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, writeFileSync, appendFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION, generateKeyPair, seal, open, parsePairingUrl,
  type AgentMessage, type AppMessage, type ClientFrame, type RelayFrame, type KeyPair,
} from "@tether/protocol";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");
const ME = 4242;
const TG_PORT = 18911, BRIDGE_PORT = 18912, RELAY_PORT = 18913, SECRET = "testsecret";

// ---- fake Telegram (just enough for the bridge to run) ----
const sent: any[] = [], edits: any[] = [];
let msgId = 100;
const tg = createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", async () => {
    const method = req.url!.split("/").pop();
    const p = b ? JSON.parse(b) : {};
    const ok = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
    if (method === "getMe") return ok({ id: 1, is_bot: true, first_name: "t", username: "testbot" });
    if (method === "getUpdates") return setTimeout(() => ok([]), 500);
    if (method === "sendMessage") {
      const m = { message_id: ++msgId, chat: { id: p.chat_id, type: "private" }, date: 0, text: p.text };
      sent.push(m);
      return ok(m);
    }
    if (method === "editMessageText") edits.push(p);
    return ok(true);
  });
});
await new Promise<void>((r) => tg.listen(TG_PORT, "127.0.0.1", r));

const logs: Record<string, string> = { relay: "", bridge: "" };
const run = (name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess => {
  const p = spawn(process.execPath, args, { cwd, env: { ...process.env, ...env } });
  p.stdout!.on("data", (d) => (logs[name] += d));
  p.stderr!.on("data", (d) => (logs[name] += d));
  return p;
};
const until = async (fn: () => unknown, ms = 8000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
};

// --embedded: the relay runs inside the agent (the Tailscale setup) instead of as its own server.
const embedded = process.argv.includes("--embedded");
const noTelegram = process.argv.includes("--no-telegram");
const relay = embedded
  ? undefined
  : run("relay", [tsx, "src/main.ts"], join(root, "..", "relay"), { PORT: String(RELAY_PORT), HOST: "127.0.0.1", DATA_DIR: mkdtempSync(join(tmpdir(), "relay-test-")) });
if (relay) await until(() => logs.relay.includes("listening"));
// --dist tests the built bundle (what the always-on service runs).
const bridge = run("bridge", process.argv.includes("--dist") ? ["dist/bridge.js"] : [tsx, "src/bridge.ts"], root, {
  // --no-telegram: the app-only setup (no bot token at all).
  // Explicit either way, so a real agent/.env on this PC can't leak into the test.
  ...(noTelegram ? { TELEGRAM_BOT_TOKEN: "", TELEGRAM_USER_ID: "" } : { TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_USER_ID: String(ME) }),
  FCM_SERVICE_ACCOUNT: "none",
  BRIDGE_SECRET: SECRET,
  BRIDGE_PORT: String(BRIDGE_PORT),
  TELEGRAM_API_ROOT: `http://127.0.0.1:${TG_PORT}`,
  WAIT_SECONDS: "20",
  AUTO_AWAY_MINUTES: "0",
  BRIDGE_DATA_DIR: mkdtempSync(join(tmpdir(), "bridge-test-")),
  ...(embedded
    ? { RELAY_EMBEDDED: "1", RELAY_PORT: String(RELAY_PORT), RELAY_PUBLIC_URL: `ws://127.0.0.1:${RELAY_PORT}` }
    : { RELAY_EMBEDDED: "0", RELAY_URL: `ws://127.0.0.1:${RELAY_PORT}` }),
  AGENT_NAME: "Test PC",
});

const local = (path: string, payload?: unknown) =>
  fetch(`http://127.0.0.1:${BRIDGE_PORT}${path}`, {
    method: "POST",
    headers: { "x-bridge-secret": SECRET, "content-type": "application/json" },
    body: payload ? JSON.stringify(payload) : undefined,
  }).then((r) => r.json());

/** A scripted phone: talks to the relay like the app does. */
async function phone(name: string) {
  const keys: KeyPair = generateKeyPair();
  const ws = new WebSocket(`ws://127.0.0.1:${RELAY_PORT}`);
  const frames: RelayFrame[] = [];
  const msgs: AgentMessage[] = [];
  let agent: { id: string; key: string } | undefined;
  ws.on("message", (raw) => {
    const f = JSON.parse(raw.toString()) as RelayFrame;
    frames.push(f);
    if (f.t === "msg" && agent && f.from === agent.id) {
      const m = open<AgentMessage>(f.box, agent.key, keys.secretKey);
      if (m) msgs.push(m);
    }
  });
  await new Promise((r) => ws.once("open", r));
  const frame = (f: ClientFrame) => ws.send(JSON.stringify(f));
  frame({ t: "register", v: PROTOCOL_VERSION, role: "app", name, publicKey: keys.publicKey });
  await until(() => frames.some((f) => f.t === "ready"));
  return {
    frames,
    msgs,
    async pair(url: string, secretOverride?: string) {
      const link = parsePairingUrl(url)!;
      frame({ t: "pair.claim", code: link.code });
      await until(() => frames.some((f) => f.t === "paired"));
      const p = frames.find((f) => f.t === "paired") as Extract<RelayFrame, { t: "paired" }>;
      if (p.peer.publicKey !== link.key) throw new Error("relay paired us with a different key than the QR code");
      agent = { id: p.peer.deviceId, key: p.peer.publicKey };
      this.send({ type: "pair.proof", secret: secretOverride ?? link.secret, name });
    },
    send(m: AppMessage) {
      frame({ t: "send", to: agent!.id, box: seal(m, agent!.key, keys.secretKey) });
    },
    next<T extends AgentMessage["type"]>(type: T, where: (m: Extract<AgentMessage, { type: T }>) => boolean = () => true) {
      return until(() => msgs.some((m) => m.type === type && where(m as any))).then(
        () => msgs.find((m) => m.type === type && where(m as any)) as Extract<AgentMessage, { type: T }>,
      );
    },
    close: () => ws.close(),
  };
}

let fails = 0;
const check = (name: string, cond: unknown, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name} ${cond ? "" : extra}`);
  if (!cond) fails++;
};

try {
  await until(() => logs.bridge.includes("tether: connected to relay"));
  check("agent connects to the relay", true);

  // ---- pairing ----
  const pairing = await local("/pair");
  check("POST /pair returns a tether:// link and fingerprint", pairing.url?.startsWith("tether://pair?") && /^[0-9A-F]{4}-[0-9A-F]{4}$/.test(pairing.fingerprint), JSON.stringify(pairing));
  const app = await phone("Test Phone");
  await app.pair(pairing.url);
  const snap = await app.next("snapshot");
  check("after the QR proof the phone gets a snapshot", snap.agent.name === "Test PC" && Array.isArray(snap.sessions));

  // ---- a phone with the wrong secret is rejected ----
  const evil = await phone("Evil");
  await evil.pair((await local("/pair")).url, "wrong-secret");
  await until(() => evil.frames.some((f) => f.t === "unpaired"));
  check("wrong QR secret → agent unpairs that phone", true);
  check("…and it never got a snapshot", !evil.msgs.length);
  evil.close();

  // ---- away mode from the phone ----
  app.send({ type: "away.set", on: true, req: "r1" });
  check("phone turns away mode on", (await app.next("result", (m) => m.req === "r1")).ok);

  // ---- permission prompt answered from the phone ----
  const A = { session_id: "aaaaaaaa-1", cwd: "C:\\work\\alpha" };
  await local("/hook", { ...A, hook_event_name: "UserPromptSubmit", prompt: "run the tests" });
  const permHook = local("/hook", { ...A, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "npm test", description: "Run tests" } });
  const perm = await app.next("waiter.new", (m) => m.waiter.kind === "permission");
  check("permission shows up on the phone with a readable summary", perm.waiter.tool === "Bash" && perm.waiter.summary?.includes("npm test") && !perm.waiter.summary.includes("<"), JSON.stringify(perm.waiter));
  app.send({ type: "answer", waiterId: perm.waiter.id, answer: { kind: "permission", allow: true }, req: "r2" });
  const permOut = await permHook;
  check("hook gets allow", permOut.hookSpecificOutput?.decision?.behavior === "allow", JSON.stringify(permOut));
  check("phone is told the waiter ended", !!(await app.next("waiter.end", (m) => m.id === perm.waiter.id)));
  if (noTelegram) {
    check("no Telegram calls at all without a bot token", sent.length === 0 && edits.length === 0);
    check("agent says Telegram is off", logs.bridge.includes("Telegram off"));
  } else {
    await until(() => edits.some((e) => e.text?.includes("Allowed from the app")));
    check("Telegram message is edited to say it was allowed from the app", true);
  }

  // ---- finished chat: reply from the phone ----
  const stopHook = local("/hook", { ...A, hook_event_name: "Stop", last_assistant_message: "All 12 tests pass." });
  const done = await app.next("waiter.new", (m) => m.waiter.kind === "reply");
  check("finished chat shows Claude's message and quick replies", done.waiter.lastMessage === "All 12 tests pass." && (done.waiter.quickReplies?.length ?? 0) > 0);
  app.send({ type: "answer", waiterId: done.waiter.id, answer: { kind: "reply", text: "now add a test for logout" } });
  const stopOut = await stopHook;
  check("hook continues the chat with the phone's text", stopOut.decision === "block" && stopOut.reason.includes("now add a test for logout"), JSON.stringify(stopOut));

  // ---- answering twice ----
  app.send({ type: "answer", waiterId: done.waiter.id, answer: { kind: "reply", text: "again" }, req: "r3" });
  check("answering an ended waiter fails politely", !(await app.next("result", (m) => m.req === "r3")).ok);

  // ---- snapshot reflects the session ----
  app.send({ type: "sync" });
  const snap2 = await app.next("snapshot", (m) => m.sessions.some((s) => s.id === A.session_id));
  const s = snap2.sessions.find((x) => x.id === A.session_id)!;
  check("snapshot lists the chat with title and project", s.title === "run the tests" && s.project === "alpha", JSON.stringify(s));

  // ---- live view: the phone follows a chat's transcript ----
  const tdir = mkdtempSync(join(tmpdir(), "transcript-"));
  const tfile = join(tdir, "live.jsonl");
  const J = (o: object) => JSON.stringify(o) + "\n";
  writeFileSync(tfile, J({ type: "user", uuid: "u1", timestamp: new Date().toISOString(), message: { content: "make the login faster" } }) + J({ type: "assistant", uuid: "a1", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "Looking at **auth.ts**." }] } }));
  const B = { session_id: "bbbbbbbb-live", cwd: "C:\\work\\beta", transcript_path: tfile };
  await local("/hook", { ...B, hook_event_name: "UserPromptSubmit", prompt: "make the login faster" });
  app.send({ type: "session.watch", sessionId: B.session_id });
  const first = await app.next("timeline", (m) => m.sessionId === B.session_id && m.reset);
  check("watching a chat sends its recent steps", first.events.map((e) => e.text).join("|") === "make the login faster|Looking at **auth.ts**.", JSON.stringify(first.events));
  appendFileSync(tfile, J({ type: "assistant", uuid: "a2", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_use", id: "tool1", name: "Bash", input: { command: "npm test" } }] } }));
  const live = await app.next("timeline", (m) => m.sessionId === B.session_id && !m.reset && m.events.some((e) => e.id === "tool1"));
  check("new steps arrive live (a running tool)", live.events.find((e) => e.id === "tool1")?.status === "running", JSON.stringify(live.events));
  appendFileSync(tfile, J({ type: "user", uuid: "u2", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", tool_use_id: "tool1", content: "12 passing" }] } }));
  const toolDone = await app.next("timeline", (m) => m.sessionId === B.session_id && m.events.some((e) => e.id === "tool1" && e.status === "done"));
  check("…and the tool is marked done with its output", toolDone.events.find((e) => e.id === "tool1")?.output === "12 passing");
  app.send({ type: "session.unwatch", sessionId: B.session_id });
  await new Promise((r) => setTimeout(r, 300));
  const count = app.msgs.length;
  appendFileSync(tfile, J({ type: "assistant", uuid: "a3", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text: "after unwatch" }] } }));
  await new Promise((r) => setTimeout(r, 1200));
  check("after unwatch nothing more is sent", !app.msgs.slice(count).some((m) => m.type === "timeline"));
  app.close();
} catch (e) {
  fails++;
  console.error(e);
  console.error("bridge log:\n" + logs.bridge + "\nrelay log:\n" + logs.relay);
} finally {
  bridge.kill();
  relay?.kill();
  tg.close();
  console.log(fails ? `\n${fails} failed` : "\nAll passed");
  process.exit(fails ? 1 : 0);
}
