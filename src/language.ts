import { setSetting, useSetting } from "./settingsStore";
import { DEFAULT_LANGUAGE_SLOTS, type LanguageSlot } from "./types";

/** The languages from Settings and the one chosen for recording and transcribing. */
export function useLanguage() {
  const saved = useSetting<LanguageSlot[]>("language_slots");
  const slots = saved && saved.length > 0 ? saved : DEFAULT_LANGUAGE_SLOTS;
  const selectedId = useSetting<string>("selected_language_id");
  const selected = slots.find((s) => s.id === selectedId) ?? slots[0];
  return { slots, selected, choose: (id: string) => setSetting("selected_language_id", id).catch(() => {}) };
}
