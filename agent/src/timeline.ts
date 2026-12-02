/**
 * Live view of a chat for the app: turns Claude Code transcript lines (JSONL) into timeline events,
 * and follows a transcript while a phone watches it.
 *
 * Kept light on purpose: nothing runs unless a phone has the chat open. Then only the end of the
 * transcript is read (they grow to many MB), and after that only the bytes appended to it.
 */
import { watch, openSync, readSync, closeSync, fstatSync, existsSync, type FSWatcher } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import type { TimelineEvent } from "@tether/protocol";
import { toolAction, cut } from "./format.js";

const MAX_TEXT = 6000;
const MAX_OUTPUT = 500;
/** First batch: at most this many events, from at most this much of the file's end. */
const FIRST_EVENTS = 60;
const TAIL_BYTES = [256 * 1024, 2 * 1024 * 1024];

const stripTags = (t: string) => t.replace(/<([a-z_-]+)[^>]*>[\s\S]*?<\/\1>/gi, " ").trim();

/** Where Claude Code keeps a session's transcript, when hooks didn't tell us (e.g. runner chats). */
export function transcriptPath(sessionId: string, cwd: string, known?: string): string {
  return known || join(homedir(), ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
}

function toolSummary(name: string, input: any): string {
  const i = input ?? {};
  const target = i.file_path
    ? basename(String(i.file_path))
    : i.command
      ? String(i.command).split("\n")[0]
      : i.pattern ?? i.url ?? i.query ?? i.description ?? "";
  return cut(`${toolAction(name)}${target ? `: ${target}` : ""}`, 140);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((c: any) => (c?.type === "text" ? c.text : "")).join("\n");
  return "";
}

/**
 * Parse transcript lines into events. Tool results come back as updates of their tool event
 * (same id), so callers should upsert by id.
 */
export function parseLines(lines: string[]): TimelineEvent[] {
  const out: TimelineEvent[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if ((e.type !== "user" && e.type !== "assistant") || e.isSidechain || e.isMeta) continue;
    const at = Date.parse(e.timestamp) || Date.now();
    const content = e.message?.content;
    const blocks: any[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    blocks.forEach((b, i) => {
      if (b?.type === "text" && typeof b.text === "string") {
        const text = e.type === "user" ? stripTags(b.text) : b.text.trim();
        if (text) out.push({ id: `${e.uuid}:${i}`, at, kind: e.type, text: cut(text, MAX_TEXT) });
      } else if (b?.type === "tool_use" && e.type === "assistant") {
        out.push({ id: b.id, at, kind: "tool", tool: b.name, summary: toolSummary(b.name, b.input), status: "running" });
      } else if (b?.type === "tool_result") {
        const text = resultText(b.content).trim();
        out.push({ id: b.tool_use_id, at, kind: "tool", status: b.is_error ? "error" : "done", ...(text ? { output: cut(text, MAX_OUTPUT) } : {}) });
      }
    });
  }
  return out;
}

/** Merge events by id (a tool result updates its tool call). Keeps order of first appearance. */
export function mergeEvents(events: TimelineEvent[]): TimelineEvent[] {
  const byId = new Map<string, TimelineEvent>();
  for (const ev of events) byId.set(ev.id, { ...byId.get(ev.id), ...ev });
  return [...byId.values()];
}

function readRange(file: string, start: number, end: number): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.max(0, end - start));
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** The last events of a transcript, reading as little of the file as possible. */
export function readTail(file: string): { events: TimelineEvent[]; size: number } {
  if (!existsSync(file)) return { events: [], size: 0 };
  const fd = openSync(file, "r");
  const size = fstatSync(fd).size;
  closeSync(fd);
  let events: TimelineEvent[] = [];
  for (const bytes of TAIL_BYTES) {
    const start = Math.max(0, size - bytes);
    const lines = readRange(file, start, size).split("\n");
    if (start > 0) lines.shift(); // probably cut in the middle
    events = mergeEvents(parseLines(lines));
    if (events.length >= FIRST_EVENTS || start === 0) break;
  }
  return { events: events.slice(-FIRST_EVENTS), size };
}

/** Follows one transcript and reports new events; stop() releases the file watcher. */
export class TranscriptFollower {
  private offset: number;
  private partial = "";
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;

  constructor(
    private file: string,
    startAt: number,
    private onEvents: (events: TimelineEvent[]) => void,
  ) {
    this.offset = startAt;
    try {
      // Debounced: Claude writes in bursts.
      this.watcher = watch(file, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.readNew(), 250);
      });
      this.watcher.on("error", () => this.stop());
    } catch {
      // The transcript doesn't exist yet or can't be watched: nothing live, the snapshot still works.
    }
  }

  readNew() {
    if (!existsSync(this.file)) return;
    const fd = openSync(this.file, "r");
    const size = fstatSync(fd).size;
    closeSync(fd);
    if (size < this.offset) this.offset = 0; // rewritten
    if (size === this.offset) return;
    const chunk = this.partial + readRange(this.file, this.offset, size);
    this.offset = size;
    const lines = chunk.split("\n");
    this.partial = lines.pop() ?? ""; // an unfinished last line waits for the next write
    const events = mergeEvents(parseLines(lines));
    if (events.length) this.onEvents(events);
  }

  stop() {
    clearTimeout(this.timer);
    this.watcher?.close();
    this.watcher = undefined;
  }
}
