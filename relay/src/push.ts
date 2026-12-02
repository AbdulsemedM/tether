import { readFileSync, existsSync } from "node:fs";
import { createSign } from "node:crypto";
import type { PushHint } from "@tether/protocol";

/**
 * Wakes the phone through Expo's push service (which forwards to APNs / FCM).
 * Only the hint's title and body are sent; chat content stays end-to-end encrypted.
 * On Android these arrive as "notification messages" that the OS draws itself, so they have no
 * action buttons. fcmSender below avoids that.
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

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
}

/**
 * Sends straight to Firebase Cloud Messaging with a service account (FCM HTTP v1), as a
 * *data* message in the format expo-notifications reads (title, message, categoryId, channelId,
 * and our data as a JSON string under `body`). The app then draws the notification itself, with
 * the Allow / Deny / Reply buttons of its category, even in the background. Pushes also skip
 * Expo's servers. Returns undefined when there's no service account file.
 */
export function fcmSender(serviceAccountFile: string): ((fcmToken: string, hint: PushHint) => Promise<void>) | undefined {
  if (!existsSync(serviceAccountFile)) return undefined;
  const sa = JSON.parse(readFileSync(serviceAccountFile, "utf8")) as ServiceAccount;
  let cached: { token: string; expires: number } | undefined;

  async function accessToken(): Promise<string> {
    if (cached && cached.expires > Date.now() + 60_000) return cached.token;
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: sa.token_uri,
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
    const res = await fetch(sa.token_uri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${signature}` }),
    });
    const j = (await res.json()) as { access_token?: string; expires_in?: number; error_description?: string };
    if (!j.access_token) throw new Error(`Google token: ${j.error_description ?? res.status}`);
    cached = { token: j.access_token, expires: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return cached.token;
  }

  return async (fcmToken, hint) => {
    const data: Record<string, string> = {
      title: hint.title,
      message: hint.body,
      // The app's high-importance channel (created in app/src/lib/notifications.ts).
      channelId: "default",
      body: JSON.stringify({ category: hint.category, sessionId: hint.sessionId, waiterId: hint.waiterId }),
    };
    if (hint.category) data.categoryId = hint.category;
    // One notification per waiter: a newer push for the same thing replaces the old one.
    if (hint.waiterId) data.tag = hint.waiterId;
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ message: { token: fcmToken, data, android: { priority: "HIGH" } } }),
    });
    if (!res.ok) throw new Error(`FCM ${res.status}: ${await res.text()}`);
  };
}
