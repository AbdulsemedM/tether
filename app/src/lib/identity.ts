import * as SecureStore from 'expo-secure-store';
import { generateKeyPair, type KeyPair } from '@tether/protocol';

/** Everything that makes this phone "this phone", kept in the OS keychain / keystore. */
export interface Identity {
  keys: KeyPair;
  /** Relay this phone is registered with, and its credentials there. */
  relay?: string;
  deviceId?: string;
  token?: string;
  /** The PC this phone is paired with (one for now; the protocol allows several). */
  agent?: { deviceId: string; publicKey: string; name: string };
}

const KEY = 'tether.identity';

export async function loadIdentity(): Promise<Identity> {
  const raw = await SecureStore.getItemAsync(KEY);
  if (raw) {
    try {
      return JSON.parse(raw) as Identity;
    } catch {
      // Corrupt: start over (the user pairs again).
    }
  }
  const id: Identity = { keys: generateKeyPair() };
  await saveIdentity(id);
  return id;
}

export function saveIdentity(id: Identity) {
  return SecureStore.setItemAsync(KEY, JSON.stringify(id));
}

export function clearIdentity() {
  return SecureStore.deleteItemAsync(KEY);
}
