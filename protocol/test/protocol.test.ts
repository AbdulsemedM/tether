import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, seal, open, pairingUrl, parsePairingUrl, fingerprint, decodeFrame, type AppMessage } from "../src/index.ts";

test("sealed messages round-trip between two key pairs", () => {
  const agent = generateKeyPair();
  const app = generateKeyPair();
  const msg: AppMessage = { type: "session.new", project: "webapp", prompt: "add a health check ✓", req: "r1" };
  const box = seal(msg, agent.publicKey, app.secretKey);
  assert.deepEqual(open(box, app.publicKey, agent.secretKey), msg);
});

test("a box can't be opened by a third party or after tampering", () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  const eve = generateKeyPair();
  const box = seal({ type: "sync" }, b.publicKey, a.secretKey);
  assert.equal(open(box, a.publicKey, eve.secretKey), null);
  const bytes = Buffer.from(box.data, "base64");
  bytes[0] ^= 1;
  assert.equal(open({ ...box, data: bytes.toString("base64") }, a.publicKey, b.secretKey), null);
});

test("pairing links round-trip and reject junk", () => {
  const link = { relay: "wss://relay.example.com/ws", code: "AB12-CD34", key: generateKeyPair().publicKey, name: "Desk PC & co", secret: "s3cr=t/+" };
  assert.deepEqual(parsePairingUrl(pairingUrl(link)), link);
  assert.equal(parsePairingUrl("https://evil.example"), null);
  assert.equal(parsePairingUrl("tether://pair?relay=wss://x&code=1&key=k"), null, "secret is required");
  assert.equal(parsePairingUrl("tether://pair?relay=http://x&code=1&key=k&secret=s"), null);
});

test("fingerprints are short and stable", () => {
  const k = generateKeyPair().publicKey;
  assert.match(fingerprint(k), /^[0-9A-F]{4}-[0-9A-F]{4}$/);
  assert.equal(fingerprint(k), fingerprint(k));
});

test("decodeFrame accepts frames only", () => {
  assert.deepEqual(decodeFrame('{"t":"ping"}'), { t: "ping" });
  assert.equal(decodeFrame("[1]"), null);
  assert.equal(decodeFrame("nope"), null);
});
