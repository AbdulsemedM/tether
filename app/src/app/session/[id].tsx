import { useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, ScrollView, TextInput, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { sessionStatus } from '@/components/session-row';
import { Button, Card, ChatSquare, Dot, T, ago } from '@/components/ui';
import { WaiterCard } from '@/components/waiter-card';
import { Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { link, useLink } from '@/lib/link';

export default function Session() {
  const t = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { snapshot, waiters } = useLink();
  const s = snapshot?.sessions.find((x) => x.id === id);
  const mine = waiters.filter((w) => w.sessionId === id);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  if (!s)
    return (
      <View style={{ flex: 1, padding: Space.lg }}>
        <T muted>{snapshot ? 'This chat is no longer on the PC.' : 'Loading…'}</T>
      </View>
    );

  const st = sessionStatus(s, t);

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
      <ScrollView contentContainerStyle={{ padding: Space.lg, gap: Space.lg }}>
        <View style={{ gap: Space.xs }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
            <ChatSquare color={s.color} size={14} />
            <T kind="heading" style={{ flex: 1 }}>{s.project}</T>
            <T kind="small" muted>{ago(s.lastActive)}</T>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
            <Dot color={st.color} />
            <T kind="small" style={{ color: st.color }}>{st.label}</T>
          </View>
          <T kind="small" muted selectable>{s.cwd}</T>
        </View>

        {mine.map((w) => <WaiterCard key={w.id} waiter={w} />)}

        {!mine.length && !!s.lastMessage && (
          <Card>
            <T kind="label" muted>Claude's last message</T>
            <T selectable>{s.lastMessage}</T>
          </Card>
        )}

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
