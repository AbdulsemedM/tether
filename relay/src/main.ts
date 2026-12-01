import { startRelay } from "./server.ts";

const relay = await startRelay({
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || "0.0.0.0",
  dataDir: process.env.DATA_DIR || "./data",
});

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    await relay.close();
    process.exit(0);
  });
