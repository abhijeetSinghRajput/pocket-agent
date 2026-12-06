import { parsePin, serializePin, type PinnedKey } from '@pocket-agent/core/seal-guard';
import * as SecureStore from 'expo-secure-store';

/**
 * PC keys this phone has verified with the user, in the Android Keystore (expo-secure-store).
 * Fail closed: a pin that can't be read, or reads back wrong, means "unavailable" and sealing stays
 * off; nothing falls back to a weaker store or to the server's word.
 */

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
const INDEX = 'pa.keypins';
const keyFor = (deviceId: string) => `pa.keypin.${deviceId.replace(/[^A-Za-z0-9._-]/g, '')}`;

/** The pin for a PC: the key, `null` when there is none, or 'unavailable' when it can't be read. */
export async function readPin(deviceId: string): Promise<PinnedKey | null | 'unavailable'> {
  try {
    return parsePin(await SecureStore.getItemAsync(keyFor(deviceId), OPTIONS), deviceId);
  } catch {
    return 'unavailable';
  }
}

/** Saves a pin and reads it back; throws when it can't be stored exactly. */
export async function savePin(pin: PinnedKey): Promise<void> {
  const text = serializePin(pin);
  await SecureStore.setItemAsync(keyFor(pin.deviceId), text, OPTIONS);
  const back = await readPin(pin.deviceId);
  if (back === null || back === 'unavailable' || serializePin(back) !== text) {
    throw new Error('pin_unavailable');
  }
  const index = await readIndex();
  if (!index.includes(pin.deviceId)) {
    await SecureStore.setItemAsync(INDEX, JSON.stringify([...index, pin.deviceId]), OPTIONS);
  }
}

/** Forgets a PC's pin (its key was rejected or changed). */
export async function forgetPin(deviceId: string): Promise<void> {
  await SecureStore.deleteItemAsync(keyFor(deviceId), OPTIONS);
}

/** On sign-out: every pin goes. */
export async function forgetAllPins(): Promise<void> {
  const index = await readIndex();
  await Promise.all(
    index.map((id) => SecureStore.deleteItemAsync(keyFor(id), OPTIONS).catch(() => undefined)),
  );
  await SecureStore.deleteItemAsync(INDEX, OPTIONS).catch(() => undefined);
}

async function readIndex(): Promise<string[]> {
  try {
    const raw = await SecureStore.getItemAsync(INDEX, OPTIONS);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
