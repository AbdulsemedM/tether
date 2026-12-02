/**
 * Small Markdown renderer for Claude's answers: headings, paragraphs, bold / italic / inline code,
 * links, bullet and numbered lists, quotes, code blocks and tables (shown monospaced, scrollable).
 * Pure JS on purpose: no native code, no dependency, and it covers what Claude actually writes.
 */
import { memo, type ReactNode } from 'react';
import { Linking, ScrollView, Text, View } from 'react-native';
import { Mono, Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'para'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'table'; text: string }
  | { kind: 'rule' };

export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: 'para', text: para.join(' ') });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*```(\S*)/);
    if (fence) {
      flush();
      const body: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) body.push(lines[i]);
      blocks.push({ kind: 'code', lang: fence[1], text: body.join('\n') });
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      blocks.push({ kind: 'heading', level: h[1].length, text: h[2] });
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      flush();
      blocks.push({ kind: 'rule' });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const rows = [line];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) rows.push(lines[++i]);
      blocks.push({ kind: 'table', text: rows.filter((r) => !/^\s*\|[\s:|-]+\|\s*$/.test(r)).join('\n') });
      continue;
    }
    const li = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (li) {
      flush();
      const ordered = /\d/.test(li[1]);
      const items = [li[2]];
      while (i + 1 < lines.length) {
        const next = lines[i + 1].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
        if (next && /\d/.test(next[1]) === ordered) items.push(next[2]), i++;
        else if (lines[i + 1].trim() && /^\s{2,}/.test(lines[i + 1])) items[items.length - 1] += ' ' + lines[++i].trim();
        else break;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }
    const q = line.match(/^\s*>\s?(.*)$/);
    if (q) {
      flush();
      const body = [q[1]];
      while (i + 1 < lines.length && /^\s*>/.test(lines[i + 1])) body.push(lines[++i].replace(/^\s*>\s?/, ''));
      blocks.push({ kind: 'quote', text: body.join(' ') });
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return blocks;
}

/** Inline formatting: **bold**, *italic* / _italic_, `code`, [text](url). */
function Inline({ text, color }: { text: string; color: string }) {
  const t = useTheme();
  const out: ReactNode[] = [];
  // No lookbehind in the regex (not every JS engine has it): word boundaries for *italic* and
  // _italic_ are checked by hand below, so snake_case_names stay as they are.
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;
  const isWord = (c: string | undefined) => !!c && /\w/.test(c);
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    const tok = m[0];
    const single = (tok[0] === '*' && tok[1] !== '*') || tok[0] === '_';
    if (single && (isWord(text[m.index - 1]) || isWord(text[m.index + tok.length]))) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    if (tok.startsWith('**')) out.push(<Text key={k++} style={{ fontWeight: '700' }}>{tok.slice(2, -2)}</Text>);
    else if (tok.startsWith('`'))
      out.push(
        <Text key={k++} style={{ fontFamily: Mono, fontSize: 13, backgroundColor: t.code }}>
          {tok.slice(1, -1)}
        </Text>,
      );
    else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)!;
      out.push(
        <Text key={k++} style={{ color: t.accent, textDecorationLine: 'underline' }} onPress={() => void Linking.openURL(lm[2])}>
          {lm[1]}
        </Text>,
      );
    } else out.push(<Text key={k++} style={{ fontStyle: 'italic' }}>{tok.slice(1, -1)}</Text>);
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <Text style={{ color, fontSize: 15, lineHeight: 22 }}>{out}</Text>;
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const t = useTheme();
  const blocks = parseBlocks(text);
  return (
    <View style={{ gap: Space.sm }}>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'heading':
            return (
              <Text key={i} selectable style={{ color: t.text, fontWeight: '700', fontSize: b.level <= 1 ? 20 : b.level === 2 ? 18 : 16, marginTop: i ? 4 : 0 }}>
                {b.text.replace(/\*\*/g, '')}
              </Text>
            );
          case 'para':
            return <Inline key={i} text={b.text} color={t.text} />;
          case 'list':
            return (
              <View key={i} style={{ gap: 4 }}>
                {b.items.map((item, j) => (
                  <View key={j} style={{ flexDirection: 'row', gap: Space.sm }}>
                    <Text style={{ color: t.textSecondary, fontSize: 15, lineHeight: 22, minWidth: b.ordered ? 20 : 10 }}>{b.ordered ? `${j + 1}.` : '•'}</Text>
                    <View style={{ flex: 1 }}>
                      <Inline text={item} color={t.text} />
                    </View>
                  </View>
                ))}
              </View>
            );
          case 'quote':
            return (
              <View key={i} style={{ borderLeftWidth: 3, borderLeftColor: t.border, paddingLeft: Space.md }}>
                <Inline text={b.text} color={t.textSecondary} />
              </View>
            );
          case 'code':
          case 'table':
            return (
              <ScrollView key={i} horizontal style={{ backgroundColor: t.code, borderRadius: Radius.sm }} contentContainerStyle={{ padding: Space.md }}>
                <Text selectable style={{ color: t.text, fontFamily: Mono, fontSize: 12.5, lineHeight: 18 }}>
                  {b.text}
                </Text>
              </ScrollView>
            );
          case 'rule':
            return <View key={i} style={{ height: 1, backgroundColor: t.border, marginVertical: 4 }} />;
        }
      })}
    </View>
  );
});
