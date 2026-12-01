import { useState } from 'react';
import { Alert, ScrollView, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import { Button, Card, Pill, T } from '@/components/ui';
import { Radius, Space } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { link, useLink } from '@/lib/link';

/** Start a new Claude chat in one of the projects listed in the agent's projects.json. */
export default function NewChat() {
  const t = useTheme();
  const { snapshot } = useLink();
  const projects = snapshot?.projects ?? [];
  const [project, setProject] = useState(projects[0]);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);

  async function start() {
    if (!project || !prompt.trim()) return;
    setBusy(true);
    const r = await link.request({ type: 'session.new', project, prompt: prompt.trim() });
    setBusy(false);
    if (!r.ok) return Alert.alert("Couldn't start", r.message);
    router.back();
  }

  return (
    <ScrollView contentContainerStyle={{ padding: Space.lg, gap: Space.lg }} keyboardShouldPersistTaps="handled">
      <T kind="label" muted>Project</T>
      {projects.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: Space.sm }}>
          {projects.map((p) => <Pill key={p} label={p} active={p === project} onPress={() => setProject(p)} />)}
        </View>
      ) : (
        <Card>
          <T>No projects yet.</T>
          <T kind="small" muted>On the PC, copy agent/projects.example.json to agent/projects.json and list your project folders.</T>
        </Card>
      )}
      <T kind="label" muted>What should Claude do?</T>
      <TextInput
        value={prompt}
        onChangeText={setPrompt}
        placeholder="e.g. Add a health check endpoint and a test for it"
        placeholderTextColor={t.textSecondary}
        multiline
        autoFocus
        style={{ color: t.text, backgroundColor: t.card, borderColor: t.border, borderWidth: 1, borderRadius: Radius.md, padding: Space.md, minHeight: 140, fontSize: 16, textAlignVertical: 'top' }}
      />
      <Button title="Start chat" kind="primary" busy={busy} disabled={!project || !prompt.trim()} onPress={start} />
      <T kind="small" muted>It runs on your PC with its usual permission settings. Anything that needs your OK shows up here.</T>
    </ScrollView>
  );
}
