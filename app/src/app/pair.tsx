import { useEffect, useRef, useState } from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import { fingerprint, pairingUrl, parsePairingUrl, type PairingLink } from '@tether/protocol';
import { Banner, Button, Card, T } from '@/components/ui';
import { Radius, Space } from '@/constants/theme';
import { link } from '@/lib/link';

/**
 * Pair with a PC: scan the QR code from `npm run pair`, paste its link, or open a
 * tether://pair?… link (the app's URL scheme routes it here with the parts as params).
 */
export default function Pair() {
  const params = useLocalSearchParams<Partial<Record<keyof PairingLink, string>>>();
  const [permission, requestPermission] = useCameraPermissions();
  const [found, setFound] = useState<PairingLink | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const scanned = useRef(false);

  // Opened from a tether://pair link.
  useEffect(() => {
    if (params.relay && params.code && params.key && params.secret)
      setFound(parsePairingUrl(pairingUrl({ relay: params.relay, code: params.code, key: params.key, name: params.name ?? 'PC', secret: params.secret })));
  }, [params.relay, params.code, params.key, params.name, params.secret]);

  function accept(data: string) {
    const l = parsePairingUrl(data);
    if (!l) return setError("That isn't a Tether pairing code. Run `npm run pair` on your PC.");
    setError(undefined);
    setFound(l);
  }

  async function paste() {
    accept(await Clipboard.getStringAsync());
  }

  async function confirm() {
    if (!found) return;
    setBusy(true);
    try {
      await link.pair(found);
      router.replace('/');
    } catch (e) {
      setError((e as Error).message);
      setFound(null);
      scanned.current = false;
    } finally {
      setBusy(false);
    }
  }

  if (found)
    return (
      <ScrollView contentContainerStyle={{ padding: Space.lg, gap: Space.lg }}>
        <Card>
          <T kind="label" muted>Pair with</T>
          <T kind="title">{found.name}</T>
          <T muted>Check that your PC's terminal shows the same fingerprint:</T>
          <T kind="title" style={{ fontVariant: ['tabular-nums'], letterSpacing: 2 }}>{fingerprint(found.key)}</T>
          <T kind="small" muted>Relay: {found.relay}</T>
        </Card>
        {!!error && <Banner text={error} kind="danger" />}
        <Button title="It matches, pair" kind="primary" busy={busy} onPress={confirm} />
        <Button title="Cancel" kind="ghost" onPress={() => setFound(null)} />
      </ScrollView>
    );

  return (
    <ScrollView contentContainerStyle={{ padding: Space.lg, gap: Space.lg }}>
      <T>On your PC, with the agent running, run:</T>
      <Card style={{ padding: Space.md }}>
        <T kind="mono">npm run pair</T>
      </Card>
      <T muted>Then scan the QR code it shows.</T>
      {!!error && <Banner text={error} kind="danger" />}
      {permission?.granted ? (
        <View style={{ aspectRatio: 1, borderRadius: Radius.lg, overflow: 'hidden' }}>
          <CameraView
            style={{ flex: 1 }}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => {
              if (scanned.current) return;
              scanned.current = true;
              accept(data);
              setTimeout(() => (scanned.current = false), 1500);
            }}
          />
        </View>
      ) : (
        <Button
          title="Scan the QR code"
          kind="primary"
          onPress={async () => {
            const r = await requestPermission();
            if (!r.granted) Alert.alert('Camera is off', 'Allow camera access in Settings, or paste the link instead.');
          }}
        />
      )}
      <Button title="Paste the link instead" onPress={paste} />
    </ScrollView>
  );
}
