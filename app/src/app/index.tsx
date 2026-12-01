import { useState } from 'react';
import { ActivityIndicator, Pressable, RefreshControl, ScrollView, Switch, View } from 'react-native';
import { Redirect, Stack, router } from 'expo-router';
import { SessionRow } from '@/components/session-row';
import { Banner, Button, Card, Dot, T } from '@/components/ui';
import { WaiterCard } from '@/components/waiter-card';
import { Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { link, useLink } from '@/lib/link';

export default function Home() {
  const t = useTheme();
  const { status, agent, snapshot, waiters, error, relay } = useLink();
  const [refreshing, setRefreshing] = useState(false);

  if (status === 'loading') return <ActivityIndicator style={{ flex: 1 }} />;
  if (status === 'unpaired') return <Redirect href="/pair" />;

  const sessions = snapshot?.sessions ?? [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const online = status === 'online' && agent?.online;

  const refresh = () => {
    setRefreshing(true);
    link.send({ type: 'sync' });
    setTimeout(() => setRefreshing(false), 800);
  };

  return (
    <>
      <Stack.Screen
        options={{
          headerRight: () => (
            <Pressable onPress={() => router.push('/settings')} hitSlop={12}>
              <T kind="heading" style={{ color: t.accent }}>Settings</T>
            </Pressable>
          ),
        }}
      />
      <ScrollView contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ padding: Space.lg, gap: Space.lg, paddingBottom: 120 }} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} />}>
        {/* The PC */}
        <Card>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
            <Dot color={online ? t.success : status === 'connecting' ? t.warning : t.danger} size={10} />
            <T kind="heading" style={{ flex: 1 }}>{agent?.name ?? 'Your PC'}</T>
            <T kind="small" muted>{online ? 'Online' : status === 'connecting' ? 'Connecting…' : status === 'online' ? 'PC offline' : 'No connection'}</T>
          </View>
          {snapshot && (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
              <View style={{ flex: 1 }}>
                <T>Away mode</T>
                <T kind="small" muted>{snapshot.away ? 'Chats wait for you here when they finish or need permission.' : 'Chats are handled at the PC.'}</T>
              </View>
              <Switch value={snapshot.away} onValueChange={(on) => void link.request({ type: 'away.set', on })} />
            </View>
          )}
        </Card>
        {!!error && <Banner text={error} kind="danger" />}
        {status === 'offline' && (
          <Banner
            text={
              relay && /^wss?:\/\/100\./.test(relay)
                ? "Can't reach your PC. Check that Tailscale is on, on this phone and on the PC, and that the PC is awake."
                : "Can't reach the relay. Check your internet connection."
            }
          />
        )}
        {status === 'online' && agent && !agent.online && <Banner text="Your PC is offline or the Tether agent isn't running." />}

        {/* What needs you */}
        {waiters.length > 0 && (
          <View style={{ gap: Space.md }}>
            <T kind="label" muted>Needs you · {waiters.length}</T>
            {[...waiters].reverse().map((w) => <WaiterCard key={w.id} waiter={w} session={byId.get(w.sessionId)} compact />)}
          </View>
        )}

        {/* All chats */}
        <View>
          <T kind="label" muted>Chats</T>
          {sessions.length === 0 && <T muted style={{ paddingVertical: Space.lg }}>{snapshot ? 'No chats yet. Start one below, or use Claude on your PC.' : 'Loading…'}</T>}
          {sessions.map((s) => (
            <View key={s.id} style={{ borderBottomWidth: 0.5, borderBottomColor: t.border }}>
              <SessionRow session={s} />
            </View>
          ))}
        </View>
      </ScrollView>
      <View style={{ position: 'absolute', left: Space.lg, right: Space.lg, bottom: Space.xl }}>
        <Button title="＋ New chat" kind="primary" onPress={() => router.push('/new')} disabled={!online} />
      </View>
    </>
  );
}
