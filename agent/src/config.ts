import "dotenv/config";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const DATA_DIR = process.env.BRIDGE_DATA_DIR || join(ROOT, "data");
if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`Missing ${name} in .env (see .env.example)`);
    process.exit(1);
  }
  return v;
}

export const config = {
  /** Optional: without it Telegram is off and the agent works with the Tether app only. */
  botToken: process.env.TELEGRAM_BOT_TOKEN?.trim() || "",
  // Empty until you send /start once; the bot then tells you your id.
  allowedUserId: /^\d+$/.test(process.env.TELEGRAM_USER_ID ?? "") ? Number(process.env.TELEGRAM_USER_ID) : 0,
  port: Number(process.env.BRIDGE_PORT || 8787),
  secret: need("BRIDGE_SECRET"),
  // How long a hook waits for your reply before giving up (must be below the hook timeout of 3600 s).
  waitSeconds: Number(process.env.WAIT_SECONDS || 3500),
  // Sessions under these folders are never sent to Telegram (separate with ;).
  excludeDirs: (process.env.EXCLUDE_DIRS || "")
    .split(";")
    .map((d) => d.trim().toLowerCase().replace(/\//g, "\\").replace(/\\+$/, ""))
    .filter(Boolean),
  // Turn away mode on after this many idle minutes at the PC, and off when you're back (0 = never).
  autoAwayMinutes: Number(process.env.AUTO_AWAY_MINUTES ?? 10),
  // One-tap replies on "Finished" pings: "Label=what to send|Label=what to send".
  quickReplies: (process.env.QUICK_REPLIES || "Continue=Continue.|Run tests=Run the tests and fix any failures.|Summarize=Summarize what you changed and what's left, briefly.")
    .split("|")
    .map((p) => p.split("="))
    .filter((p) => p.length >= 2 && p[0].trim())
    .map(([label, ...rest]) => ({ label: label.trim(), text: rest.join("=").trim() }))
    .slice(0, 4),
};

/** A way to reach you remotely is set up: the Tether app (relay) or Telegram. */
export const hasRemote = () =>
  process.env.RELAY_EMBEDDED === "1" || !!process.env.RELAY_URL?.trim() || (!!config.botToken && !!config.allowedUserId);

export function isExcluded(cwd?: string): boolean {
  if (!cwd) return false;
  const c = cwd.toLowerCase().replace(/\//g, "\\");
  return config.excludeDirs.some((d) => c === d || c.startsWith(d + "\\"));
}

export type Projects = Record<string, string>;

export function loadProjects(): Projects {
  const file = join(ROOT, "projects.json");
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8"));
}
