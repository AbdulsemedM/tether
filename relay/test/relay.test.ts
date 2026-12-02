import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, generateKeyPair, seal, open, type ClientFrame, type RelayFrame, type PushHint, type AgentMessage } from "@tether/protocol";
import { startRelay, isLoopbackOrTailscale } from "../src/server.ts";

const dir = mkdtempSync(join(tmpdir(), "tether-relay-"));
const pushes: { token: string; hint: PushHint }[] = [];
const fcmPushes: { token: string; hint: PushHint }[] = [];
let url = "";
let close: () => Promise<void>;

before(async () => {
  const r = await startRelay({ port: 0, host: "127.0.0.1", dataDir: dir, log: () => {}, push: async (token, hint) => void pushes.push({ token, hint }), fcm: async (token, hint) => void fcmPushes.push({ token, hint }) });
  url = `ws://127.0.0.1:${(r.server.address() as AddressInfo).port}`;
  close = r.close;
});
after(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

/** A test client that queues incoming frames so tests can await the next one of a type. */
async function client() {
  const ws = new WebSocket(url);
  const inbox: RelayFrame[] = [];
  const waiting: { t: string; resolve: (f: RelayFrame) => void }[] = [];
  ws.on("message", (raw) => {
    const f = JSON.parse(raw.toString()) as RelayFrame;
    const i = waiting.findIndex((w) => w.t === f.t);
    if (i >= 0) waiting.splice(i, 1)[0].resolve(f);
    else inbox.push(f);
  });
  await new Promise((r) => ws.once("open", r));
  return {
    ws,
    send: (f: ClientFrame) => ws.send(JSON.stringify(f)),
    next<T extends RelayFrame["t"]>(t: T): Promise<Extract<RelayFrame, { t: T }>> {
      const i = inbox.findIndex((f) => f.t === t);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0] as any);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${t}`)), 2000);
        waiting.push({ t, resolve: (f) => (clearTimeout(timer), resolve(f as any)) });
      });
    },
    closed: () => new Promise<number>((r) => ws.once("close", (code) => r(code))),
  };
}

test("register, pair, send sealed messages, and push when the app is offline", async () => {
  const agentKeys = generateKeyPair();
  const appKeys = generateKeyPair();

  const agent = await client();
  agent.send({ t: "register", v: PROTOCOL_VERSION, role: "agent", name: "Desk PC", publicKey: agentKeys.publicKey });
  const agentReg = await agent.next("registered");
  await agent.next("ready");

  const app = await client();
  app.send({ t: "register", v: PROTOCOL_VERSION, role: "app", name: "Phone", publicKey: appKeys.publicKey });
  const appReg = await app.next("registered");
  await app.next("ready");

  // An unpaired device can't send.
  agent.send({ t: "send", to: appReg.deviceId, box: { nonce: "x", data: "y" } });
  assert.equal((await agent.next("error")).code, "not_paired");

  agent.send({ t: "pair.start" });
  const { code } = await agent.next("pair.code");
  app.send({ t: "pair.claim", code: code.toLowerCase().replace("-", " ") }); // forgiving about format
  const appPaired = await app.next("paired");
  const agentPaired = await agent.next("paired");
  assert.equal(appPaired.peer.publicKey, agentKeys.publicKey, "app learns the agent's real key");
  assert.equal(agentPaired.peer.publicKey, appKeys.publicKey);

  // Codes are single use.
  app.send({ t: "pair.claim", code });
  assert.equal((await app.next("error")).code, "bad_code");

  const msg: AgentMessage = { type: "away", on: true };
  agent.send({ t: "send", to: appReg.deviceId, box: seal(msg, appKeys.publicKey, agentKeys.secretKey) });
  const got = await app.next("msg");
  assert.equal(got.from, agentReg.deviceId);
  assert.deepEqual(open(got.box, agentKeys.publicKey, appKeys.secretKey), msg);

  // App goes offline: the agent sees it, and a send with a push hint wakes the phone.
  app.send({ t: "push.token", token: "ExponentPushToken[test]" });
  await new Promise((r) => setTimeout(r, 50));
  app.ws.close();
  assert.deepEqual(await agent.next("presence"), { t: "presence", peer: appReg.deviceId, online: false });
  agent.send({
    t: "send",
    to: appReg.deviceId,
    box: seal(msg, appKeys.publicKey, agentKeys.secretKey),
    push: { title: "Desk PC", body: "Permission needed", category: "permission" },
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(pushes, [{ token: "ExponentPushToken[test]", hint: { title: "Desk PC", body: "Permission needed", category: "permission", sessionId: undefined, waiterId: undefined } }]);

  // The app comes back with hello and sees its peer.
  const app2 = await client();
  app2.send({ t: "hello", v: PROTOCOL_VERSION, deviceId: appReg.deviceId, token: appReg.token });
  const ready = await app2.next("ready");
  assert.deepEqual(ready.peers.map((p) => [p.deviceId, p.online]), [[agentReg.deviceId, true]]);

  agent.ws.close();
  app2.ws.close();
});

test("isLoopbackOrTailscale only lets in loopback and the Tailscale ranges", () => {
  for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "100.64.0.1", "100.101.102.103", "100.127.255.255", "fd7a:115c:a1e0::1"]) assert.ok(isLoopbackOrTailscale(ip), ip);
  for (const ip of ["192.168.1.5", "10.0.0.2", "100.63.0.1", "100.128.0.1", "8.8.8.8", "::ffff:192.168.1.5", "fe80::1", ""]) assert.ok(!isLoopbackOrTailscale(ip), ip);
});

test("an allow-list drops other addresses before any handshake", async () => {
  const d = mkdtempSync(join(tmpdir(), "tether-relay-allow-"));
  const r = await startRelay({ port: 0, host: "127.0.0.1", dataDir: d, log: () => {}, allow: () => false });
  const ws = new WebSocket(`ws://127.0.0.1:${(r.server.address() as AddressInfo).port}`);
  const outcome = await new Promise<string>((res) => {
    ws.once("open", () => res("open"));
    ws.once("error", () => res("error"));
  });
  assert.equal(outcome, "error");
  await r.close();
  rmSync(d, { recursive: true, force: true });
});

test("phones with a Firebase token get pushes through Firebase directly", async () => {
  const agentKeys = generateKeyPair();
  const agent = await client();
  agent.send({ t: "register", v: PROTOCOL_VERSION, role: "agent", name: "PC", publicKey: agentKeys.publicKey });
  await agent.next("ready");
  const app = await client();
  app.send({ t: "register", v: PROTOCOL_VERSION, role: "app", name: "Phone", publicKey: generateKeyPair().publicKey });
  const appReg = await app.next("registered");
  agent.send({ t: "pair.start" });
  app.send({ t: "pair.claim", code: (await agent.next("pair.code")).code });
  await agent.next("paired");
  app.send({ t: "push.token", token: "ExponentPushToken[x]", fcmToken: "fcm-device-token" });
  await new Promise((r) => setTimeout(r, 50));
  app.ws.close();
  await agent.next("presence");
  const before = pushes.length;
  agent.send({ t: "send", to: appReg.deviceId, box: { nonce: "n", data: "d" }, push: { title: "PC", body: "Permission needed", category: "permission", waiterId: "w1" } });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fcmPushes, [{ token: "fcm-device-token", hint: { title: "PC", body: "Permission needed", category: "permission", sessionId: undefined, waiterId: "w1" } }]);
  assert.equal(pushes.length, before, "not also sent through Expo");
  agent.ws.close();
});

test("rejects bad tokens, old protocol versions and code guessing", async () => {
  const c1 = await client();
  c1.send({ t: "hello", v: PROTOCOL_VERSION, deviceId: "nope", token: "nope" });
  assert.equal((await c1.next("error")).code, "unauthorized");
  assert.equal(await c1.closed(), 4000);

  const c2 = await client();
  c2.send({ t: "hello", v: 999, deviceId: "x", token: "y" });
  assert.equal((await c2.next("error")).code, "version");

  const app = await client();
  app.send({ t: "register", v: PROTOCOL_VERSION, role: "app", name: "Phone", publicKey: generateKeyPair().publicKey });
  await app.next("ready");
  for (let i = 0; i < 4; i++) {
    app.send({ t: "pair.claim", code: "AAAA-AAAA" });
    assert.equal((await app.next("error")).code, "bad_code");
  }
  app.send({ t: "pair.claim", code: "AAAA-AAAA" });
  assert.equal((await app.next("error")).code, "rate_limited");
  assert.equal(await app.closed(), 4000);
});
