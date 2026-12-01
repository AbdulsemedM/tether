#!/usr/bin/env node
// Shows a QR code to pair the Tether app with this PC. The agent must be running with RELAY_URL set.
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import qrcode from "qrcode-terminal";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const env = {};
try {
  for (const line of readFileSync(join(root, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {
  console.error("No .env found next to the agent. Run install.ps1 first.");
  process.exit(1);
}

const req = request(
  { host: "127.0.0.1", port: Number(env.BRIDGE_PORT || 8787), path: "/pair", method: "POST", headers: { "x-bridge-secret": env.BRIDGE_SECRET || "" } },
  (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", (c) => (body += c));
    res.on("end", () => {
      let r;
      try {
        r = JSON.parse(body);
      } catch {
        console.error(`The agent answered ${res.statusCode}. Is it an up-to-date Tether agent?`);
        process.exit(1);
      }
      if (r.error) {
        console.error(r.error);
        process.exit(1);
      }
      console.log("\nScan this with the Tether app (Pair a PC):\n");
      qrcode.generate(r.url, { small: true });
      console.log(`\nCan't scan? Paste this link in the app instead:\n${r.url}\n`);
      console.log(`Check the app shows this PC's fingerprint: ${r.fingerprint}`);
      console.log(`The code expires at ${new Date(r.expiresAt).toLocaleTimeString()}.`);
    });
  },
);
req.on("error", () => {
  console.error("The agent isn't running. Start it (npm run agent, or install.ps1) and try again.");
  process.exit(1);
});
req.end();
