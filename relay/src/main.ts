import { startRelay, fcmSender } from "./server.ts";

// Optional: a Firebase service account JSON, to send pushes straight to FCM (with action buttons).
const fcm = process.env.FCM_SERVICE_ACCOUNT ? fcmSender(process.env.FCM_SERVICE_ACCOUNT) : undefined;
const relay = await startRelay({
  port: Number(process.env.PORT || 8080),
  host: process.env.HOST || "0.0.0.0",
  dataDir: process.env.DATA_DIR || "./data",
  fcm,
});
console.log(fcm ? "Pushes: Firebase directly (Android), Expo otherwise" : "Pushes: Expo push service");

for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, async () => {
    await relay.close();
    process.exit(0);
  });
