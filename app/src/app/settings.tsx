import { useState } from 'react';
import { Alert, ScrollView } from 'react-native';
import { router } from 'expo-router';
import { fingerprint } from '@tether/protocol';
import { Banner, Button, Card, T } from '@/components/ui';
import { Space } from '@/constants/theme';
import { link, useLink } from '@/lib/link';
import { setupPush } from '@/lib/notifications';

export default function Settings() {
  const { agent, snapshot } = useLink();
  const [push, setPush] = useState<string | null | undefined>(undefined);

  return (
    <ScrollView contentContainerStyle={{ padding: Space.lg, gap: Space.lg }}>
      <Card>
        <T kind="label" muted>Paired PC</T>
        <T kind="heading">{agent?.name ?? '—'}</T>
        {agent && <T muted>Fingerprint {fingerprint(agent.publicKey)}</T>}
        {snapshot && <T kind="small" muted>Agent {snapshot.agent.version} on {snapshot.agent.platform}</T>}
      </Card>

      <Card>
        <T kind="label" muted>Notifications</T>
        <T kind="small" muted>Notifications only say that a chat needs you. What Claude wrote stays end-to-end encrypted and is only shown inside the app.</T>
        {push === null && <Banner text="Push notifications are on." kind="success" />}
        {!!push && <Banner text={push} />}
        <Button title="Check push notifications" onPress={async () => setPush(await setupPush())} />
      </Card>

      <Button
        title="Unpair this PC"
        kind="danger"
        onPress={() =>
          Alert.alert('Unpair?', 'This phone will stop receiving anything from the PC. You can pair again with `npm run pair`.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Unpair', style: 'destructive', onPress: async () => (await link.unpair(), router.replace('/pair')) },
          ])
        }
      />
    </ScrollView>
  );
}
