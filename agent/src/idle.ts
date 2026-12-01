// Auto away mode: watches how long the PC has had no keyboard/mouse input (Windows GetLastInputInfo).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { config, hasRemote } from "./config.js";
import { state, save } from "./state.js";
import { hasAppWaiters, releaseAppWaiters, log } from "./bot.js";

const PS = `
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class BridgeIdle {
  [StructLayout(LayoutKind.Sequential)] struct LII { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII p);
  public static uint Seconds() { var l = new LII(); l.cbSize = (uint)Marshal.SizeOf(l); GetLastInputInfo(ref l); return ((uint)Environment.TickCount - l.dwTime) / 1000; }
}
"@
while ($true) { $l = [Console]::In.ReadLine(); if ($null -eq $l) { exit }; [Console]::Out.WriteLine([BridgeIdle]::Seconds()); [Console]::Out.Flush() }
`;

let ps: ChildProcessWithoutNullStreams | undefined;
let pending: ((secs: number | null) => void) | undefined;

function start() {
  ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(PS, "utf16le").toString("base64")], { windowsHide: true });
  let buf = "";
  ps.stdout.setEncoding("utf8");
  ps.stdout.on("data", (c: string) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      const n = Number(line);
      if (line && !Number.isNaN(n)) pending?.(n), (pending = undefined);
    }
  });
  ps.on("exit", () => {
    ps = undefined;
    pending?.(null);
    pending = undefined;
  });
}

/**
 * Calls GetLastInputInfo in-process through koffi (a prebuilt FFI library): a few MB and no
 * child process. Undefined when koffi can't load; then the PowerShell helper above is used.
 */
const nativeIdle: (() => number) | undefined = (() => {
  if (process.platform !== "win32") return;
  try {
    const koffi = createRequire(import.meta.url)("koffi");
    // Registers the struct type by name; the function prototype below refers to it.
    koffi.struct("LASTINPUTINFO", { cbSize: "uint32", dwTime: "uint32" });
    const getLastInputInfo = koffi.load("user32.dll").func("bool __stdcall GetLastInputInfo(_Inout_ LASTINPUTINFO *plii)");
    const getTickCount = koffi.load("kernel32.dll").func("uint32 __stdcall GetTickCount()");
    return () => {
      const l = { cbSize: 8, dwTime: 0 };
      if (!getLastInputInfo(l)) throw new Error("GetLastInputInfo failed");
      return Math.floor(((getTickCount() - l.dwTime) >>> 0) / 1000); // >>> 0: tick count wraps every 49.7 days
    };
  } catch (e) {
    log(`auto away: native idle check unavailable (${(e as Error).message}), using PowerShell`);
  }
})();

let inflight: Promise<number | null> | undefined;

/** Seconds since the last keyboard/mouse input. Concurrent callers share one query. */
function idleSeconds(): Promise<number | null> {
  // Tests only: read a fake idle time from a file.
  if (process.env.BRIDGE_FAKE_IDLE_FILE) {
    try {
      return Promise.resolve(Number(readFileSync(process.env.BRIDGE_FAKE_IDLE_FILE, "utf8")));
    } catch {
      return Promise.resolve(null);
    }
  }
  if (nativeIdle) {
    try {
      return Promise.resolve(nativeIdle());
    } catch {
      return Promise.resolve(null);
    }
  }
  if (inflight) return inflight;
  if (!ps) start();
  inflight = new Promise<number | null>((resolve) => {
    pending = resolve;
    setTimeout(() => pending === resolve && (resolve(null), (pending = undefined)), 10_000);
    ps!.stdin.write("\n");
  }).finally(() => (inflight = undefined));
  return inflight;
}

// Auto away only makes sense when something can reach you (the app or Telegram).
const autoEnabled = () => !!config.autoAwayMinutes && process.platform === "win32" && hasRemote();

/**
 * Should a chat that needs you right now ping Telegram? Yes if you turned away mode on, or (auto away)
 * the PC has had no keyboard/mouse input for AUTO_AWAY_MINUTES. Checked only at that moment: no timer,
 * no "away on/off" messages.
 */
export async function isAway(): Promise<boolean> {
  if (state.away) return true;
  if (!autoEnabled()) return false;
  const idle = await idleSeconds();
  if (idle === null) return false;
  // After a manual /back, wait for real input at the PC before auto away applies again.
  if (state.autoAwaySuppressed) {
    if (idle < 60) {
      state.autoAwaySuppressed = false;
      save();
    }
    return false;
  }
  return idle >= config.autoAwayMinutes * 60;
}

/**
 * While chats are waiting on you because of auto away, watch for you coming back to the PC.
 * When you do, the waits are released quietly (each ping is edited to say so) and the chats
 * carry on in the Claude app as usual.
 */
export function startAutoAway() {
  // Old versions flipped away mode on by a timer; don't keep that around.
  if (state.awayAuto) {
    state.away = false;
    state.awayAuto = false;
    save();
  }
  if (!autoEnabled()) return;
  log(`auto away: pings when the PC has been idle ${config.autoAwayMinutes}+ min`);
  setInterval(async () => {
    if (state.away || !hasAppWaiters()) return;
    const idle = await idleSeconds();
    if (idle !== null && idle < 60) {
      const n = releaseAppWaiters("back at PC");
      if (n) log(`back at the PC: released ${n} waiting chat(s)`);
    }
  }, 15_000).unref();
}
