import { createStore } from "../store";
import { openTab } from "../workspace/store";

/** The text in the search tab. Kept outside the tab so opening it from elsewhere can fill it in. */
const query = createStore("");
export const useSearchQuery = query.use;
export const setSearchQuery = query.set;

/** Opens the search tab, with `text` in its box when given. */
export function openSearch(text?: string) {
  if (text !== undefined) query.set(text);
  openTab({ kind: "search" });
  // The box takes focus when the tab shows it; ask again for a tab that was already open.
  requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".search-tab input[type=search]")?.focus());
}

/** A line to show when a recording opens: the reader searches for `query` and scrolls to segment `index`. */
export type LineRequest = { index: number; query: string; n: number };

const lines = createStore<Record<string, LineRequest>>({});
let counter = 0;

/** Asks the recording at `path` to show segment `index` with `query` found in its reader. */
export function showLine(path: string, index: number, text: string) {
  lines.set((all) => ({ ...all, [path]: { index, query: text, n: ++counter } }));
  openTab({ kind: "recording", path });
}

export function useLineRequest(path: string): LineRequest | undefined {
  return lines.use()[path];
}
