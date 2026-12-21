import { useEffect, useState } from "react";
import { load, type Store } from "@tauri-apps/plugin-store";

/**
 * settings.json, shared by every screen and both windows. Write with `setSetting`: screens in
 * this window that read the key with `useSetting` see the change right away, and the store's
 * change event brings it to the other window. Write one key per change, never a batch of keys
 * read earlier, or a value the other window just changed gets written back over.
 */
let store: Promise<Store> | null = null;
const subscribers = new Map<string, Set<(value: unknown) => void>>();
/**
 * Change events still to come back for this window's own writes, by key. They are skipped: the
 * value was passed on when it was set, and an older one arriving after newer typing would undo it.
 */
const ownWrites = new Map<string, number>();

function notify(key: string, value: unknown) {
  subscribers.get(key)?.forEach((fn) => fn(value));
}

export function settingsStore(): Promise<Store> {
  return (store ??= load("settings.json", { defaults: {}, autoSave: true }).then(async (s) => {
    // Every set, from either window, arrives here; this window's own sets were already passed on.
    await s.onChange((key, value) => {
      const own = ownWrites.get(key) ?? 0;
      if (own > 0) {
        ownWrites.set(key, own - 1);
        return;
      }
      notify(key, value);
    });
    return s;
  }));
}

export async function getSetting<T>(key: string): Promise<T | undefined> {
  return (await settingsStore()).get<T>(key);
}

/** Saves a setting and passes the new value to every `useSetting(key)`. */
export async function setSetting(key: string, value: unknown) {
  notify(key, value);
  const s = await settingsStore();
  ownWrites.set(key, (ownWrites.get(key) ?? 0) + 1);
  try {
    await s.set(key, value);
  } catch (e) {
    ownWrites.set(key, (ownWrites.get(key) ?? 1) - 1);
    throw e;
  }
  await s.save();
}

/** The current value of a setting, kept up to date. Undefined until loaded or when unset. */
export function useSetting<T>(key: string): T | undefined {
  const [value, setValue] = useState<T | undefined>(undefined);
  useEffect(() => {
    let changed = false;
    const onChange = (v: unknown) => {
      changed = true;
      setValue(v as T);
    };
    if (!subscribers.has(key)) subscribers.set(key, new Set());
    subscribers.get(key)!.add(onChange);
    getSetting<T>(key).then((v) => {
      if (!changed) setValue(v);
    });
    return () => {
      subscribers.get(key)!.delete(onChange);
    };
  }, [key]);
  return value;
}
