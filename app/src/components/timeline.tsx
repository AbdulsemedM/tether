/**
 * Live view of a chat: what you said, Claude's answers (Markdown) and each tool step with its
 * status. Tool rows are compact; tap one to see the start of its output.
 */
import { memo, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import type { TimelineEvent } from '@tether/protocol';
import { Markdown } from '@/components/markdown';
import { T } from '@/components/ui';
import { Mono, Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

const ToolRow = memo(function ToolRow({ ev }: { ev: TimelineEvent }) {
  const t = useTheme();
  const [open, setOpen] = useState(false);
  const icon =
    ev.status === 'running' ? <ActivityIndicator size="small" color={t.accent} style={{ width: 16 }} /> : (
      <Text style={{ width: 16, textAlign: 'center', color: ev.status === 'error' ? t.danger : t.success, fontWeight: '700' }}>{ev.status === 'error' ? '✕' : '✓'}</Text>
    );
  return (
    <Pressable onPress={() => ev.output && setOpen(!open)} style={{ gap: 4 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: Space.sm }}>
        {icon}
        <Text numberOfLines={open ? undefined : 1} style={{ flex: 1, color: t.textSecondary, fontFamily: Mono, fontSize: 12.5 }}>
          {ev.summary ?? ev.tool ?? 'Tool'}
        </Text>
        {!!ev.output && <Text style={{ color: t.textSecondary, fontSize: 12 }}>{open ? '▴' : '▾'}</Text>}
      </View>
      {open && !!ev.output && (
        <View style={{ marginLeft: 24, backgroundColor: t.code, borderRadius: Radius.sm, padding: Space.sm }}>
          <Text selectable style={{ color: t.text, fontFamily: Mono, fontSize: 12, lineHeight: 17 }}>
            {ev.output}
          </Text>
        </View>
      )}
    </Pressable>
  );
});

const UserBubble = memo(function UserBubble({ text }: { text: string }) {
  const t = useTheme();
  return (
    <View style={{ alignSelf: 'flex-end', maxWidth: '88%', backgroundColor: t.accent + '26', borderRadius: Radius.lg, borderBottomRightRadius: 4, padding: Space.md }}>
      <Text selectable style={{ color: t.text, fontSize: 15, lineHeight: 21 }}>
        {text}
      </Text>
    </View>
  );
});

export function Timeline({ events, loading }: { events: TimelineEvent[] | undefined; loading: boolean }) {
  const t = useTheme();
  if (!events) return loading ? <ActivityIndicator style={{ marginTop: Space.lg }} color={t.accent} /> : null;
  if (!events.length) return <T muted style={{ textAlign: 'center', marginTop: Space.lg }}>Nothing in this chat yet.</T>;
  return (
    <View style={{ gap: Space.md }}>
      {events.map((ev) =>
        ev.kind === 'user' ? (
          <UserBubble key={ev.id} text={ev.text ?? ''} />
        ) : ev.kind === 'assistant' ? (
          <Markdown key={ev.id} text={ev.text ?? ''} />
        ) : (
          <ToolRow key={ev.id} ev={ev} />
        ),
      )}
    </View>
  );
}

/** What Claude is doing right now, for the header: the last running tool, if any. */
export function currentActivity(events: TimelineEvent[] | undefined): string | undefined {
  if (!events) return;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'tool' && e.status === 'running') return e.summary ?? e.tool;
    if (e.kind !== 'tool') return;
  }
}
