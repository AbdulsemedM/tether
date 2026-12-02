import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseLines, mergeEvents, readTail, transcriptPath, TranscriptFollower } from "../src/timeline.ts";

const L = (o: object) => JSON.stringify(o);
const user = (uuid: string, text: string) => L({ type: "user", uuid, timestamp: "2026-12-02T10:00:00Z", message: { role: "user", content: text } });
const say = (uuid: string, text: string) => L({ type: "assistant", uuid, timestamp: "2026-12-02T10:00:01Z", message: { content: [{ type: "text", text }] } });
const call = (uuid: string, id: string, name: string, input: object) => L({ type: "assistant", uuid, timestamp: "2026-12-02T10:00:02Z", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (uuid: string, id: string, content: unknown, is_error = false) =>
  L({ type: "user", uuid, timestamp: "2026-12-02T10:00:03Z", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });

test("parses what you said, Claude's text and tool steps; a result completes its call", () => {
  const ev = mergeEvents(
    parseLines([
      user("u1", "add a health check <system-reminder>noise</system-reminder>"),
      say("a1", "Sure, **on it**."),
      call("a2", "t1", "Bash", { command: "npm test\nmore", description: "Run tests" }),
      result("u2", "t1", [{ type: "text", text: "12 passing" }]),
      call("a3", "t2", "Edit", { file_path: "C:/code/app/src/auth.ts" }),
    ]),
  );
  assert.deepEqual(
    ev.map((e) => [e.kind, e.text ?? e.summary, e.status, e.output]),
    [
      ["user", "add a health check", undefined, undefined],
      ["assistant", "Sure, **on it**.", undefined, undefined],
      ["tool", "Run a command: npm test", "done", "12 passing"],
      ["tool", "Edit a file: auth.ts", "running", undefined],
    ],
  );
});

test("skips noise: subagents, meta lines, other line types, tags-only prompts, thinking", () => {
  const ev = parseLines([
    L({ type: "assistant", isSidechain: true, uuid: "s", message: { content: [{ type: "text", text: "subagent" }] } }),
    L({ type: "user", isMeta: true, uuid: "m", message: { content: "meta" } }),
    L({ type: "api-request-blob", message: { content: [{ type: "text", text: "dup" }] } }),
    user("u", "<command-name>/clear</command-name>"),
    L({ type: "assistant", uuid: "t", message: { content: [{ type: "thinking", thinking: "hmm" }] } }),
    "not json",
  ]);
  assert.deepEqual(ev, []);
});

test("errors are marked; tool output is cut short", () => {
  const ev = mergeEvents(parseLines([call("a", "t", "Bash", { command: "boom" }), result("u", "t", "x".repeat(2000), true)]));
  assert.equal(ev[0].status, "error");
  assert.ok(ev[0].output!.length <= 501);
});

test("transcript path follows Claude Code's folder naming", () => {
  assert.match(transcriptPath("abc", "d:\\Portfolio\\Claude"), /[\\/]\.claude[\\/]projects[\\/]d--Portfolio-Claude[\\/]abc\.jsonl$/);
  assert.equal(transcriptPath("abc", "x", "C:/known.jsonl"), "C:/known.jsonl");
});

test("reads the tail, then follows only appended lines (including a line split across writes)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tl-"));
  const file = join(dir, "t.jsonl");
  writeFileSync(file, [user("u1", "hi"), say("a1", "hello")].join("\n") + "\n");
  const { events, size } = readTail(file);
  assert.deepEqual(events.map((e) => e.text), ["hi", "hello"]);

  const got: string[] = [];
  const f = new TranscriptFollower(file, size, (evs) => got.push(...evs.map((e) => `${e.kind}:${e.summary ?? e.text}:${e.status ?? ""}`)));
  const line = call("a2", "t1", "Bash", { command: "npm test" });
  appendFileSync(file, line.slice(0, 20)); // half a line: nothing yet
  f.readNew();
  assert.deepEqual(got, []);
  appendFileSync(file, line.slice(20) + "\n" + result("u2", "t1", "ok") + "\n");
  f.readNew();
  assert.deepEqual(got, ["tool:Run a command: npm test:done"]);
  f.stop();
  rmSync(dir, { recursive: true, force: true });
});
