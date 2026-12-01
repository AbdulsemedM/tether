import { useState } from 'react';
import { Alert, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { Answer, SessionView, WaiterView } from '@tether/protocol';
import { Button, Card, ChatSquare, Pill, T, ago } from '@/components/ui';
import { Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { link } from '@/lib/link';

const KIND = {
  permission: { label: 'Needs permission', color: 'warning' },
  question: { label: 'Has a question', color: 'accent' },
  reply: { label: 'Finished · waiting for you', color: 'success' },
} as const;

/** One thing a chat is blocked on, with the controls to answer it right here. */
export function WaiterCard({ waiter: w, session, compact }: { waiter: WaiterView; session?: SessionView; compact?: boolean }) {
  const t = useTheme();
  const [busy, setBusy] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string[]>([]);

  async function send(answer: Answer, key: string) {
    setBusy(key);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const r = await link.answer(w.id, answer);
    setBusy(null);
    if (!r.ok) Alert.alert("Couldn't send", r.message);
  }

  const k = KIND[w.kind];
  return (
    <Card accent={t[k.color]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
        {session && <ChatSquare color={session.color} />}
        <T kind="small" style={{ flex: 1, fontWeight: '600' }} numberOfLines={1}>
          {session ? `${session.title} · ${session.project}` : 'Chat'}
        </T>
        <T kind="small" muted>{ago(w.createdAt)}</T>
      </View>
      <T kind="label" style={{ color: t[k.color] }}>{k.label}{w.total && w.total > 1 ? ` · ${w.index} of ${w.total}` : ''}</T>

      {w.kind === 'permission' && (
        <>
          <T kind="heading">{w.tool}{w.risky ? '  ⚠️' : ''}</T>
          {!!w.summary && (
            <View style={{ backgroundColor: t.code, borderRadius: Radius.sm, padding: Space.md }}>
              <T kind="mono" selectable numberOfLines={compact ? 6 : undefined}>{w.summary}</T>
            </View>
          )}
          <View style={{ flexDirection: 'row', gap: Space.sm }}>
            <Button title="Allow" kind="primary" style={{ flex: 1 }} busy={busy === 'allow'} onPress={() => send({ kind: 'permission', allow: true }, 'allow')} />
            <Button title="Deny" kind="danger" style={{ flex: 1 }} busy={busy === 'deny'} onPress={() => send({ kind: 'permission', allow: false, message: text.trim() || undefined }, 'deny')} />
          </View>
          {!w.risky && <Button title="Allow for the rest of this chat" kind="ghost" small busy={busy === 'always'} onPress={() => send({ kind: 'permission', allow: true, always: true }, 'always')} />}
          <Field value={text} onChange={setText} placeholder="Optional: why deny, or what to do instead" />
        </>
      )}

      {w.kind === 'question' && w.question && (
        <>
          <T kind="heading">{w.question.question}</T>
          {w.question.options.map((o) => {
            const on = picked.includes(o.label);
            return (
              <Button
                key={o.label}
                title={`${w.question!.multiSelect ? (on ? '☑ ' : '☐ ') : ''}${o.label}`}
                kind={on ? 'primary' : 'secondary'}
                busy={busy === o.label}
                onPress={() =>
                  w.question!.multiSelect ? setPicked(on ? picked.filter((x) => x !== o.label) : [...picked, o.label]) : send({ kind: 'question', labels: [o.label] }, o.label)
                }
              />
            );
          })}
          {w.question.multiSelect && <Button title="Done" kind="primary" busy={busy === 'done'} onPress={() => send({ kind: 'question', labels: picked }, 'done')} />}
          <Field value={text} onChange={setText} placeholder="Or type your own answer" onSubmit={() => text.trim() && send({ kind: 'question', text: text.trim() }, 'text')} />
        </>
      )}

      {w.kind === 'reply' && (
        <>
          {!!w.lastMessage && (
            <T selectable numberOfLines={compact ? 8 : undefined}>{w.lastMessage}</T>
          )}
          {!!w.filesChanged?.length && (
            <T kind="small" muted numberOfLines={compact ? 2 : undefined}>
              📝 {w.filesChanged.length} file{w.filesChanged.length > 1 ? 's' : ''} changed: {w.filesChanged.map((f) => f.split(/[\\/]/).pop()).join(', ')}
            </T>
          )}
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: Space.sm }}>
            {w.quickReplies?.map((q) => <Pill key={q.label} label={q.label} onPress={() => send({ kind: 'reply', text: q.text }, q.label)} />)}
          </View>
          <Field value={text} onChange={setText} placeholder="Tell Claude what to do next" onSubmit={() => text.trim() && send({ kind: 'reply', text: text.trim() }, 'text')} />
          <View style={{ flexDirection: 'row', gap: Space.sm }}>
            <Button title="Send" kind="primary" style={{ flex: 1 }} disabled={!text.trim()} busy={busy === 'text'} onPress={() => send({ kind: 'reply', text: text.trim() }, 'text')} />
            <Button title="Let it stop" style={{ flex: 1 }} busy={busy === 'stop'} onPress={() => send({ kind: 'reply', stop: true }, 'stop')} />
          </View>
        </>
      )}
    </Card>
  );
}

function Field({ value, onChange, placeholder, onSubmit }: { value: string; onChange: (s: string) => void; placeholder: string; onSubmit?: () => void }) {
  const t = useTheme();
  return (
    <TextInput
      value={value}
      onChangeText={onChange}
      placeholder={placeholder}
      placeholderTextColor={t.textSecondary}
      multiline
      onSubmitEditing={onSubmit}
      style={{ color: t.text, backgroundColor: t.background, borderColor: t.border, borderWidth: 1, borderRadius: Radius.md, padding: Space.md, minHeight: 44, fontSize: 15 }}
    />
  );
}

