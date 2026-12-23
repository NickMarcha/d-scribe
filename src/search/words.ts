/** The words of a query, lowercased. Text matches when it holds every one (the backend's `search::words`). */
export function words(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

export function hasAllWords(text: string, ws: string[]): boolean {
  if (ws.length === 0) return false;
  const lower = text.toLowerCase();
  return ws.every((w) => lower.includes(w));
}

/** Where the words sit in `text`, as [start, end) ranges, merged where they overlap. */
export function wordRanges(text: string, ws: string[]): [number, number][] {
  const lower = text.toLowerCase();
  const ranges: [number, number][] = [];
  for (const w of ws) {
    for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + w.length)) ranges.push([at, at + w.length]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}
