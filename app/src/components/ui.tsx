import type { ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type StyleProp, type TextProps, type ViewStyle } from 'react-native';
import { ChatColors, Mono, Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

type TextKind = 'title' | 'heading' | 'body' | 'small' | 'label' | 'mono';

export function T({ kind = 'body', muted, style, ...rest }: TextProps & { kind?: TextKind; muted?: boolean }) {
  const t = useTheme();
  return <Text style={[text[kind], { color: muted ? t.textSecondary : t.text }, style]} {...rest} />;
}

const text = StyleSheet.create({
  title: { fontSize: 28, fontWeight: '700', letterSpacing: -0.5 },
  heading: { fontSize: 17, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 22 },
  small: { fontSize: 13, lineHeight: 18 },
  label: { fontSize: 12, fontWeight: '600', letterSpacing: 0.6, textTransform: 'uppercase' },
  mono: { fontSize: 13, lineHeight: 19, fontFamily: Mono },
});

export function Card({ children, style, accent }: { children: ReactNode; style?: StyleProp<ViewStyle>; accent?: string }) {
  const t = useTheme();
  return (
    <View style={[{ backgroundColor: t.card, borderColor: t.border, borderWidth: StyleSheet.hairlineWidth, borderRadius: Radius.lg, padding: Space.lg, gap: Space.sm }, accent && { borderLeftWidth: 3, borderLeftColor: accent }, style]}>
      {children}
    </View>
  );
}

type ButtonKind = 'primary' | 'secondary' | 'danger' | 'ghost';

export function Button({ title, onPress, kind = 'secondary', busy, disabled, style, small }: {
  title: string;
  onPress: () => void;
  kind?: ButtonKind;
  busy?: boolean;
  disabled?: boolean;
  small?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const t = useTheme();
  const bg = { primary: t.accent, secondary: t.code, danger: t.danger, ghost: 'transparent' }[kind];
  const fg = kind === 'primary' ? t.accentText : kind === 'danger' ? '#FFFFFF' : t.text;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        { backgroundColor: bg, borderRadius: Radius.md, paddingVertical: small ? 8 : 12, paddingHorizontal: small ? 12 : 16, alignItems: 'center', justifyContent: 'center', minHeight: small ? 36 : 44 },
        (pressed || disabled) && { opacity: 0.6 },
        style,
      ]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={{ color: fg, fontWeight: '600', fontSize: small ? 14 : 15 }}>{title}</Text>}
    </Pressable>
  );
}

export function Dot({ color, size = 8 }: { color: string; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: color }} />;
}

/** The chat's colour, as a small rounded square (like the emoji squares in Telegram). */
export function ChatSquare({ color, size = 12 }: { color: number; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: 3, backgroundColor: ChatColors[color % ChatColors.length] }} />;
}

export function Banner({ text: msg, kind = 'warning' }: { text: string; kind?: 'warning' | 'danger' | 'success' }) {
  const t = useTheme();
  return (
    <View style={{ backgroundColor: t[kind] + '22', borderRadius: Radius.md, padding: Space.md }}>
      <Text style={{ color: t[kind], fontSize: 14, fontWeight: '500' }}>{msg}</Text>
    </View>
  );
}

export function Pill({ label, active, onPress }: { label: string; active?: boolean; onPress?: () => void }) {
  const t = useTheme();
  return (
    <Pressable onPress={onPress} style={{ paddingVertical: 6, paddingHorizontal: 12, borderRadius: Radius.pill, backgroundColor: active ? t.accent : t.code }}>
      <Text style={{ color: active ? t.accentText : t.text, fontWeight: '600', fontSize: 14 }}>{label}</Text>
    </Pressable>
  );
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
