import { useEffect, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, TextInput, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewInstance } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { sessionStatus } from '@/components/session-row';
import { Timeline, currentActivity } from '@/components/timeline';
import { Button, ChatSquare, Dot, T, ago } from '@/components/ui';
import { WaiterCard } from '@/components/waiter-card';
import { Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { link, useLink } from '@/lib/link';

export default function Session() {
  const t = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { snapshot, waiters, timelines, status } = useLink();
  const s = snapshot?.sessions.find((x) => x.id === id);
  const mine = waiters.filter((w) => w.sessionId === id);
  const events = timelines[id];
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  // Follow this chat live while the screen is open (the PC only reads its transcript meanwhile).
  useEffect(() => {
    link.watch(id);
    return () => link.unwatch(id);
  }, [id]);

  // Keep the newest step in view, unless you scrolled up to read.
  const scroll = useRef<ScrollViewInstance>(null);
  const atBottom = useRef(true);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
    atBottom.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 80;
  };

  if (!s)
    return (
      <View style={{ flex: 1, padding: Space.lg }}>
        <T muted>{snapshot ? 'This chat is no longer on the PC.' : 'Loading…'}</T>
      </View>
    );

  // A running step in the live view means Claude is working, even if the agent's busy flag was
  // lost (e.g. the agent restarted in the middle of a turn).
  const activity = currentActivity(events);
  const st = activity && !s.waiting.length ? { label: 'Working…', color: t.accent } : sessionStatus(s, t);

  async function send(force = false) {
    if (!s || !text.trim()) return;
    setBusy('send');
    const r = await link.request({ type: 'session.send', sessionId: s.id, text: text.trim(), force });
    setBusy(null);
    if (r.ok) return setText('');
    // The agent asks first when the chat may still be open in the Claude app on the PC.
    if (!force && /open in the Claude app/i.test(r.message))
      return Alert.alert('Run it in the background?', r.message, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Run it', onPress: () => void send(true) },
      ]);
    Alert.alert('Not sent', r.message);
  }

  async function act(key: string, fn: () => Promise<{ ok: boolean; message: string }>) {
    setBusy(key);
    const r = await fn();
    setBusy(null);
    if (!r.ok) Alert.alert('Hmm', r.message);
  }

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={90}>
      <Stack.Screen options={{ title: s.title }} />

      {/* Status strip: project, state, and what Claude is doing right now. */}
      <View style={{ paddingHorizontal: Space.lg, paddingBottom: Space.sm, gap: 4, borderBottomWidth: 0.5, borderBottomColor: t.border }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
          <ChatSquare color={s.color} size={12} />
          <T kind="small" style={{ flex: 1, fontWeight: '600' }} numberOfLines={1}>{s.project}</T>
          <Dot color={st.color} />
          <T kind="small" style={{ color: st.color }}>{st.label}</T>
          <T kind="small" muted>· {ago(s.lastActive)}</T>
        </View>
        {!!activity && (
          <T kind="small" numberOfLines={1} style={{ color: t.accent }}>
            ⏳ {activity}
          </T>
        )}
      </View>

      <ScrollView
        ref={scroll}
        onScroll={onScroll}
        scrollEventThrottle={100}
        onContentSizeChange={() => atBottom.current && scroll.current?.scrollToEnd({ animated: false })}
        contentContainerStyle={{ padding: Space.lg, gap: Space.lg }}>
        <Timeline events={events} loading={status === 'online'} />
        {/* Fallback while the live view loads, or if the transcript can't be read. */}
        {!events?.length && !!s.lastMessage && <T muted selectable>{s.lastMessage}</T>}
        {mine.map((w) => <WaiterCard key={w.id} waiter={w} />)}

        <View style={{ flexDirection: 'row', gap: Space.sm }}>
          {s.running && <Button title="⏹ Stop" kind="danger" small style={{ flex: 1 }} busy={busy === 'stop'} onPress={() => act('stop', () => link.request({ type: 'session.stop', sessionId: s.id }))} />}
          <Button
            title={s.muted ? '🔔 Unmute' : '🔕 Mute'}
            small
            style={{ flex: 1 }}
            busy={busy === 'mute'}
            onPress={() => act('mute', () => link.request({ type: 'session.mute', sessionId: s.id, muted: !s.muted }))}
          />
        </View>
      </ScrollView>

      {/* Continue a chat that isn't waiting: the agent runs it in the background on the PC. */}
      {!mine.some((w) => w.kind === 'reply') && (
        <View style={{ flexDirection: 'row', gap: Space.sm, padding: Space.md, borderTopWidth: 0.5, borderTopColor: t.border, backgroundColor: t.background }}>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder={s.busy ? 'Claude is working…' : 'Message this chat'}
            placeholderTextColor={t.textSecondary}
            multiline
            style={{ flex: 1, color: t.text, backgroundColor: t.card, borderRadius: Radius.md, paddingHorizontal: Space.md, paddingVertical: 10, fontSize: 15, maxHeight: 140 }}
          />
          <Button title="Send" kind="primary" disabled={!text.trim() || s.busy} busy={busy === 'send'} onPress={() => void send()} />
        </View>
      )}
    </KeyboardAvoidingView>
  );
}
