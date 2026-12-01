import type { PushHint } from "@tether/protocol";

/**
 * Wakes the phone through Expo's push service (which forwards to APNs / FCM).
 * Only the hint's title and body are sent; chat content stays end-to-end encrypted.
 */
export async function sendPush(token: string, hint: PushHint): Promise<void> {
  const res = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      to: token,
      title: hint.title,
      body: hint.body,
      sound: "default",
      priority: "high",
      // Matches the notification categories the app registers (action buttons on the lock screen).
      categoryId: hint.category,
      data: { category: hint.category, sessionId: hint.sessionId, waiterId: hint.waiterId },
    }),
  });
  if (!res.ok) throw new Error(`Expo push ${res.status}: ${await res.text()}`);
}
