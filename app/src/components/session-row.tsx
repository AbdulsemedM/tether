import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import type { SessionView } from '@tether/protocol';
import { ChatSquare, Dot, T, ago } from '@/components/ui';
import { Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export function sessionStatus(s: SessionView, t: ReturnType<typeof useTheme>): { label: string; color: string } {
  if (s.waiting.includes('permission')) return { label: 'Needs permission', color: t.warning };
  if (s.waiting.includes('question')) return { label: 'Has a question', color: t.accent };
  if (s.waiting.includes('reply')) return { label: 'Waiting for you', color: t.success };
  if (s.busy || s.running) return { label: 'Working…', color: t.accent };
  return { label: 'Idle', color: t.textSecondary };
}

export function SessionRow({ session: s }: { session: SessionView }) {
  const t = useTheme();
  const st = sessionStatus(s, t);
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/session/[id]', params: { id: s.id } })}
      style={({ pressed }) => [{ paddingVertical: Space.md, gap: 4, opacity: pressed ? 0.6 : 1 }]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
        <ChatSquare color={s.color} />
        <T kind="heading" style={{ flex: 1 }} numberOfLines={1}>{s.title}</T>
        {s.muted && <T kind="small" muted>🔕</T>}
        <T kind="small" muted>{ago(s.lastActive)}</T>
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm, paddingLeft: 20 }}>
        <Dot color={st.color} />
        <T kind="small" style={{ color: st.color }}>{st.label}</T>
        <T kind="small" muted numberOfLines={1} style={{ flex: 1 }}>· {s.project}</T>
      </View>
      {!!s.lastMessage && (
        <T kind="small" muted numberOfLines={2} style={{ paddingLeft: 20 }}>{s.lastMessage}</T>
      )}
    </Pressable>
  );
}
