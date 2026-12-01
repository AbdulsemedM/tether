import { useEffect } from 'react';
import { useColorScheme } from 'react-native';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from 'expo-router';
import * as Notifications from 'expo-notifications';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { Colors } from '@/constants/theme';
import { link, useLink } from '@/lib/link';
import { handleNotificationResponse, setupPush } from '@/lib/notifications';

SplashScreen.preventAutoHideAsync();
void link.init();

export default function RootLayout() {
  const scheme = useColorScheme() === 'dark' ? 'dark' : 'light';
  const c = Colors[scheme];
  const { status } = useLink();

  useEffect(() => {
    if (status !== 'loading') void SplashScreen.hideAsync();
  }, [status]);

  // Once paired, register for push and handle taps on notifications (also the one that opened the app).
  const paired = status !== 'loading' && status !== 'unpaired';
  useEffect(() => {
    if (!paired) return;
    void setupPush();
    const last = Notifications.getLastNotificationResponse();
    if (last) {
      handleNotificationResponse(last);
      void Notifications.clearLastNotificationResponseAsync();
    }
    const sub = Notifications.addNotificationResponseReceivedListener(handleNotificationResponse);
    return () => sub.remove();
  }, [paired]);

  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
  const theme = { ...base, colors: { ...base.colors, background: c.background, card: c.background, text: c.text, border: c.border, primary: c.accent } };

  return (
    <ThemeProvider value={theme}>
      <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />
      <Stack screenOptions={{ headerShadowVisible: false, headerBackButtonDisplayMode: 'minimal' }}>
        <Stack.Screen name="index" options={{ title: 'Tether', headerLargeTitle: true }} />
        <Stack.Screen name="pair" options={{ title: 'Pair a PC', presentation: 'modal' }} />
        <Stack.Screen name="new" options={{ title: 'New chat', presentation: 'modal' }} />
        <Stack.Screen name="session/[id]" options={{ title: '' }} />
        <Stack.Screen name="settings" options={{ title: 'Settings' }} />
      </Stack>
    </ThemeProvider>
  );
}
