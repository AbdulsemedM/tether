// Telegram HTML formatting for bridge messages.
import { basename } from "node:path";
import type { Session } from "./state.js";

export const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** slice() that never splits an emoji in half (Telegram rejects text with half an emoji). */
export function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

/** Remove any lone half-emoji (surrogate) so Telegram accepts the text. */
export const wellFormed = (s: string) => s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "");

/** Each chat keeps its own coloured square, so chats are easy to tell apart. */
const ICONS = ["🟦", "🟪", "🟧", "🟩", "🟨", "🟥", "🟫", "⬛"];
export function chatIcon(s: Pick<Session, "id" | "color">): string {
  if (typeof s.color === "number") return ICONS[s.color % ICONS.length];
  let h = 0;
  for (const c of s.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return ICONS[h % ICONS.length];
}

export const chatTitle = (s: Session) => s.title?.trim() || `Chat ${s.id.slice(0, 8)}`;
export const project = (s: Session) => (s.cwd ? basename(s.cwd) : "");

/** Plain one-line name, for buttons and short notices. */
export const chatName = (s: Session) => `${chatIcon(s)} ${chatTitle(s)}`;

export const STATUS = {
  done: "🟢 Finished",
  perm: "🔐 Needs permission",
  ask: "❓ Question",
  working: "⏳ Working",
  error: "🔴 Error",
  ended: "🔴 Ended",
  stopped: "⏹ Stopped",
  note: "🔔 Notification",
  last: "📄 Last answer",
  bg: "🟢 Finished · background work still running",
} as const;
export type StatusKey = keyof typeof STATUS;

const hhmm = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/**
 * Two-line header. Line 1 (what the phone's notification preview shows): chat + status.
 * Line 2: project folder and time, muted.
 */
export function header(s: Session, status: StatusKey, extra = "", inTopic = false): string {
  // Inside the chat's own topic the title is already on screen: one short line is enough.
  // The title stays (muted) because the phone's notification shows only the message text.
  if (inTopic) return `<b>${STATUS[status]}</b>  <i>${[esc(cut(chatTitle(s), 40)), hhmm(), extra && esc(extra)].filter(Boolean).join(" · ")}</i>`;
  const proj = project(s);
  const meta = [proj && `📁 ${esc(proj)}`, hhmm(), extra && esc(extra)].filter(Boolean).join(" · ");
  return `${chatIcon(s)} <b>${esc(chatTitle(s))}</b> · ${STATUS[status]}\n<i>${meta}</i>`;
}

/** Topic icon colour (Telegram allows 6) closest to each square in ICONS, same order. */
const TOPIC_COLORS = [0x6fb9f0, 0xcb86db, 0xffd67e, 0x8eee98, 0xffd67e, 0xfb6f5f, 0xff93b2, 0x6fb9f0];
export const topicColor = (s: Pick<Session, "id" | "color">) => TOPIC_COLORS[ICONS.indexOf(chatIcon(s))] ?? TOPIC_COLORS[0];

/** Files Claude edited, as a tap-to-expand list. */
export function filesChanged(files: string[], cwd: string): string {
  if (!files.length) return "";
  const rel = (f: string) => {
    const a = f.replace(/\\/g, "/");
    const base = cwd.replace(/\\/g, "/").replace(/\/$/, "") + "/";
    return a.toLowerCase().startsWith(base.toLowerCase()) ? a.slice(base.length) : a;
  };
  const list = files.slice(0, 30).map((f) => `<code>${esc(rel(f))}</code>`).join("\n");
  const more = files.length > 30 ? `\n<i>+${files.length - 30} more</i>` : "";
  return `<blockquote expandable>📝 <b>${files.length} file${files.length > 1 ? "s" : ""} changed</b>\n${list}${more}</blockquote>`;
}

const URL = String.raw`https?:\/\/(?:[^()\s]|\([^()\s]*\))+`;

function inline(t: string): string {
  // Pull out inline code first so nothing inside it gets formatted.
  const codes: string[] = [];
  t = t.replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  t = esc(t);
  // Links and bare URLs become placeholders too, so ** or __ inside a URL can't break the href.
  const links: string[] = [];
  const keep = (h: string) => `\u0001${links.push(h) - 1}\u0001`;
  t = t.replace(new RegExp(String.raw`\[([^\]]+)\]\((${URL})\)`, "g"), (_, txt, url) => keep(`<a href="${url.replace(/"/g, "&quot;")}">${txt}</a>`));
  t = t.replace(/\[([^\]]+)\]\((?:[^()\s]|\([^()\s]*\))+\)/g, "$1"); // local file links: keep the text
  t = t.replace(new RegExp(URL, "g"), (u) => keep(u));
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  t = t.replace(/__([^_\n]+)__/g, "<b>$1</b>");
  // Italic only when the markers hug the words (so "2 * 3 * 4" stays as is).
  t = t.replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
  t = t.replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
  t = t.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  t = t.replace(/\u0001(\d+)\u0001/g, (_, i) => links[Number(i)]);
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
}

/** Convert the Markdown Claude writes into Telegram-safe HTML. */
export function md(src: string): string {
  const out: string[] = [];
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```([\w+-]*)/);
    if (fence) {
      const body: string[] = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i]);
      const lang = fence[1] ? ` class="language-${fence[1]}"` : "";
      out.push(`<pre><code${lang}>${esc(body.join("\n"))}</code></pre>`);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      // Tables don't render in Telegram; show them monospaced, without the separator row.
      const rows: string[] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++)
        if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()).join("  │  "));
      i--;
      out.push(`<pre>${esc(rows.join("\n"))}</pre>`);
      continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      out.push(`<b>${inline(h[1])}</b>`);
      continue;
    }
    const li = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (li) {
      out.push(`${li[1]}• ${inline(li[2])}`);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      out.push(`<i>${inline(line.replace(/^\s*>\s?/, ""))}</i>`);
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) continue;
    out.push(inline(line));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Long answers: keep the first paragraph visible and fold the rest into an expandable quote.
 * Telegram doesn't allow code blocks inside a quote, so answers with code stay unfolded.
 */
export function fold(html: string, visible = 450): string {
  if (html.length < 900 || html.includes("<pre")) return html;
  // Prefer a paragraph break, then a line break, then a sentence end.
  let at = html.indexOf("\n\n", 30);
  if (at < 0 || at > visible * 2) at = html.indexOf("\n", 30);
  if (at < 0 || at > visible * 2) {
    at = html.lastIndexOf(". ", visible);
    if (at > 0) at += 1;
  }
  if (at < 30) return html;
  const head = html.slice(0, at).trim();
  const rest = html.slice(at).trim();
  if (!rest) return html;
  // Only fold at a point where no tag is left open.
  const open = (head.match(/<(b|i|s|a|code)\b/g) ?? []).length;
  const close = (head.match(/<\/(b|i|s|a|code)>/g) ?? []).length;
  if (open !== close) return html;
  return `${head}\n<blockquote expandable>${rest}</blockquote>`;
}

/** Split long Markdown into chunks that each render to < limit chars, without breaking code fences. */
export function mdChunks(t: string, limit = 3600): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (!cur.length) return;
    out.push(cur.join("\n") + (fence ? "\n```" : ""));
    cur = fence ? [fence] : [];
  };
  const piece = Math.floor(limit / 2); // headroom for HTML escaping (& → &amp;)
  for (const raw of t.split("\n")) {
    // Split an over-long line into pieces instead of dropping the rest of it.
    const pieces: string[] = [];
    for (let rest = raw; ; ) {
      const p = cut(rest, piece);
      pieces.push(p);
      rest = rest.slice(p.length);
      if (!rest) break;
    }
    for (const line of pieces) {
      if (md([...cur, line].join("\n") + (fence ? "\n```" : "")).length > limit && cur.length) flush();
      cur.push(line);
    }
    const f = raw.match(/^\s*```[\w+-]*/);
    if (f) fence = fence ? null : f[0];
  }
  if (cur.length) out.push(cur.join("\n"));
  return out;
}

/** Strip tags for the plain-text fallback when Telegram rejects the HTML. */
export const toPlain = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

/** Plain-language name of what a tool is about to do. */
export function toolAction(tool: string): string {
  const names: Record<string, string> = {
    Bash: "Run a command",
    PowerShell: "Run a PowerShell command",
    Edit: "Edit a file",
    MultiEdit: "Edit a file",
    Write: "Write a file",
    Read: "Read a file",
    NotebookEdit: "Edit a notebook",
    WebFetch: "Open a web page",
    WebSearch: "Search the web",
    Glob: "Find files",
    Grep: "Search files",
  };
  if (names[tool]) return names[tool];
  const mcp = tool.match(/^mcp__(.+?)__(.+)$/);
  if (mcp) return `Use ${mcp[1].replace(/[-_]/g, " ")}: ${mcp[2].replace(/_/g, " ")}`;
  return `Use ${tool}`;
}

/** Short summary of what a tool wants to do, for permission prompts. */
export function toolSummary(tool: string, input: any): string {
  const i = input ?? {};
  if ((tool === "Bash" || tool === "PowerShell") && i.command)
    return `${i.description ? `<i>${esc(i.description)}</i>\n` : ""}<pre><code class="language-${tool === "Bash" ? "bash" : "powershell"}">${esc(cut(String(i.command), 1500))}</code></pre>`;
  if (i.file_path) return `<code>${esc(i.file_path)}</code>`;
  if (i.url) return esc(i.url);
  if (i.query) return `<i>${esc(String(i.query))}</i>`;
  if (i.pattern) return `<code>${esc(i.pattern)}</code>`;
  return `<pre>${esc(cut(JSON.stringify(i, null, 1), 1200))}</pre>`;
}

/**
 * Commands too risky to auto-allow even after "Allow all". A deny-list can't be complete, so it
 * errs wide: git with global options (git -C dir push), Windows/PowerShell deletes, pipes into a shell.
 */
export const DANGEROUS = new RegExp(
  [
    String.raw`\b(rm|rmdir|rd|ri|del|erase|format|mkfs|dd|shutdown|reboot|rimraf|rmtree|unlink|shred|taskkill|kill|pkill)\b`,
    String.raw`\b(Remove-Item\w*|Clear-Content|Clear-Item|Stop-Process|Stop-Computer|Restart-Computer|Format-Volume)\b`,
    String.raw`\bgit\b[^|;&\n]*\s(push|reset|clean|restore|rebase|filter-branch|checkout\s+--|branch\s+-[dD]|stash\s+(drop|clear)|tag\s+-d)\b`,
    String.raw`\s-delete\b`,
    String.raw`\b(npm|pnpm|yarn)\s+publish\b`,
    String.raw`\bdrop\s+(table|database)\b`,
    String.raw`\|\s*(ba|z|da)?sh\b`,
    String.raw`\|\s*(iex|Invoke-Expression)\b`,
  ].join("|"),
  "i",
);
