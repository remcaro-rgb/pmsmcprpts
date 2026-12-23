// What the phone keeps between visits. Everything under "user:" belongs to whoever is signed in and is
// erased when they sign out.

import AsyncStorage from "@react-native-async-storage/async-storage";

export async function read<T>(key: string): Promise<T | null> {
  try {
    const text = await AsyncStorage.getItem(key);
    return text === null ? null : (JSON.parse(text) as T);
  } catch {
    return null;
  }
}

export function write(key: string, value: unknown): void {
  AsyncStorage.setItem(key, JSON.stringify(value)).catch(() => {});
}

export async function eraseUser(): Promise<void> {
  try {
    const keys = await AsyncStorage.getAllKeys();
    await AsyncStorage.multiRemove(keys.filter((k) => k.startsWith("user:")));
  } catch {}
}
