import { createStore } from "./store";

/** Asks App to show Settings (from a "go fix it" button anywhere). Counts requests. */
const settingsRequests = createStore(0);

export function openSettings() {
  settingsRequests.set((n) => n + 1);
}

export const useSettingsRequests = settingsRequests.use;
