// Adds (or with --remove, removes) the bridge hooks in ~/.claude/settings.json.
// Backs the file up first. Safe to run more than once.
import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookPath = join(root, "hook.mjs").replace(/\\/g, "/");
const command = `node "${hookPath}"`;
const file = join(homedir(), ".claude", "settings.json");
const remove = process.argv.includes("--remove");

const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
if (existsSync(file)) {
  const backup = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(file, backup);
  console.log(`Backup: ${backup}`);
}

// Long waits only where the bridge may wait for you.
const events = [
  ["SessionStart", undefined, 10],
  ["UserPromptSubmit", undefined, 10],
  ["SessionEnd", undefined, 10],
  ["Notification", undefined, 30],
  ["Stop", undefined, 3600],
  ["PermissionRequest", undefined, 3600],
  ["PreToolUse", "AskUserQuestion", 3600],
];

settings.hooks ??= {};
for (const [event] of events) {
  const groups = settings.hooks[event] ?? [];
  // Drop any previous bridge entries.
  settings.hooks[event] = groups
    .map((g) => ({
      ...g,
      hooks: (g.hooks ?? []).filter((h) => {
        const c = String(h.command ?? "");
        // This install's exact command, or an older install of this bridge in a folder of the same name.
        return c !== command && !(c.includes("hook.mjs") && (c.includes("claude-telegram-bridge") || c.includes("tether")));
      }),
    }))
    .filter((g) => g.hooks.length);
  if (!settings.hooks[event].length) delete settings.hooks[event];
}

if (!remove) {
  for (const [event, matcher, timeout] of events) {
    const group = { hooks: [{ type: "command", command, timeout }] };
    if (matcher) group.matcher = matcher;
    (settings.hooks[event] ??= []).push(group);
  }
  // Each Telegram reply is one Stop "block"; the default cap would end the loop after 8.
  settings.env = { ...(settings.env ?? {}), CLAUDE_CODE_STOP_HOOK_BLOCK_CAP: "1000" };
} else if (settings.env) {
  delete settings.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP;
  if (!Object.keys(settings.env).length) delete settings.env;
}
if (!Object.keys(settings.hooks).length) delete settings.hooks;

writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
console.log(remove ? "Bridge hooks removed." : `Bridge hooks installed → ${command}`);
