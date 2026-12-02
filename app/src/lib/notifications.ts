/**
 * Push notifications: the relay wakes the phone when a chat needs you while the app is closed.
 * Notifications carry only a generic text plus ids; the details come over the encrypted link.
 */
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';
import { link } from './link';

// In the foreground the app already shows the waiter; just keep it in the notification list.
Notifications.setNotificationHandler({
  handleNotification: async () => ({ shouldShowBanner: false, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false }),
});

/** Lock-screen buttons, matched by the `categoryId` the relay sets (the waiter kind). */
async function registerCategories() {
  await Notifications.setNotificationCategoryAsync('permission', [
    { identifier: 'allow', buttonTitle: 'Allow', options: { opensAppToForeground: true } },
    { identifier: 'deny', buttonTitle: 'Deny', options: { opensAppToForeground: true, isDestructive: true } },
  ]);
  await Notifications.setNotificationCategoryAsync('reply', [
    { identifier: 'reply', buttonTitle: 'Reply', textInput: { placeholder: 'Tell Claude what to do next', submitButtonTitle: 'Send' }, options: { opensAppToForeground: true } },
    { identifier: 'stop', buttonTitle: 'Let it stop', options: { opensAppToForeground: true } },
  ]);
}

/** Ask for permission, get the Expo push token and give it to the relay. Returns a reason when it can't. */
export async function setupPush(): Promise<string | null> {
  if (Platform.OS === 'web') return 'Push notifications need the iOS or Android app.';
  if (Platform.OS === 'android') {
    // The channel must exist before Android 13+ shows the permission prompt.
    await Notifications.setNotificationChannelAsync('default', { name: 'Chats that need you', importance: Notifications.AndroidImportance.HIGH });
  }
  await registerCategories();
  let { status } = await Notifications.getPermissionsAsync();
  if (status !== 'granted') status = (await Notifications.requestPermissionsAsync()).status;
  if (status !== 'granted') return 'Notifications are off for Tether in your phone settings.';
  const projectId = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId;
  if (!projectId) return 'Push needs an EAS project id: run `npx eas-cli@latest init` in app/.';
  try {
    const token = await Notifications.getExpoPushTokenAsync({ projectId });
    // Android: also the raw Firebase token. The relay then sends data messages straight to Firebase,
    // which this app draws itself, with the Allow / Deny / Reply buttons (Expo's push service can't).
    let fcmToken: string | undefined;
    if (Platform.OS === 'android') {
      try {
        fcmToken = (await Notifications.getDevicePushTokenAsync()).data as string;
      } catch {
        // Fine: pushes then go through Expo, just without buttons.
      }
    }
    link.setPushToken(token.data, fcmToken);
    return null;
  } catch (e) {
    return `Couldn't get a push token: ${(e as Error).message}`;
  }
}

/** What to do when you tap a notification or one of its buttons. */
export function handleNotificationResponse(r: Notifications.NotificationResponse) {
  const data = (r.notification.request.content.data ?? {}) as { sessionId?: string; waiterId?: string };
  const { waiterId, sessionId } = data;
  switch (r.actionIdentifier) {
    case 'allow':
      if (waiterId) link.answerWhenReady(waiterId, { kind: 'permission', allow: true });
      break;
    case 'deny':
      if (waiterId) link.answerWhenReady(waiterId, { kind: 'permission', allow: false });
      break;
    case 'reply':
      if (waiterId && r.userText?.trim()) link.answerWhenReady(waiterId, { kind: 'reply', text: r.userText.trim() });
      break;
    case 'stop':
      if (waiterId) link.answerWhenReady(waiterId, { kind: 'reply', stop: true });
      break;
  }
  if (sessionId) router.push({ pathname: '/session/[id]', params: { id: sessionId } });
}
