#!/usr/bin/env node
// Claude Code hook client: forwards the hook event to the local bridge and prints its answer.
// Never blocks a session by mistake: any error -> exit 0 with no output.
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.BRIDGE_MANAGED) process.exit(0);

function env() {
  const out = {};
  try {
    const txt = readFileSync(join(dirname(fileURLToPath(import.meta.url)), ".env"), "utf8");
    for (const line of txt.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  return out;
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  const e = env();
  const req = request(
    {
      host: "127.0.0.1",
      port: Number(e.BRIDGE_PORT || 8787),
      path: "/hook",
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-secret": e.BRIDGE_SECRET || "" },
    },
    (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        // Exit only after stdout is flushed; on Windows pipes are async and exit() can drop the answer.
        if (res.statusCode === 200 && body && body !== "{}") process.stdout.write(body, () => process.exit(0));
        else process.exit(0);
      });
    },
  );
  req.on("error", () => process.exit(0)); // bridge not running: behave as if no hook
  req.end(input);
});
