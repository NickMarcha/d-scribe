import { formatMs } from "./transcriptOps";
import type { CallEvent } from "../types";

/** A line between the transcript's blocks: someone joined, left or was muted for a while. */
export interface CallNote {
  atMs: number;
  text: string;
}

/** Muted stretches shorter than this are left out. */
export const MIN_MUTE_MS = 60_000;
/** The same for your own: your microphone isn't recorded then, so shorter ones matter too. */
export const MIN_OWN_MUTE_MS = 3_000;

const silenced = (e: CallEvent) => !!(e.self_mute || e.self_deaf || e.mute || e.deaf);

/**
 * The lines to show for a recording's events, in time order. `endMs` closes a stretch that was
 * still muted when the recording stopped. `selfId` is you.
 */
export function callNotes(
  events: CallEvent[],
  nameOf: (userId: string) => string,
  endMs: number,
  selfId?: string | null,
): CallNote[] {
  const notes: CallNote[] = [];
  const mutedSince = new Map<string, number>();
  const closeMute = (userId: string, untilMs: number) => {
    const since = mutedSince.get(userId);
    if (since === undefined) return;
    mutedSince.delete(userId);
    if (untilMs - since >= (userId === selfId ? MIN_OWN_MUTE_MS : MIN_MUTE_MS))
      notes.push({ atMs: since, text: `${nameOf(userId)} muted, ${formatMs(since)} to ${formatMs(untilMs)}` });
  };
  for (const e of [...events].sort((a, b) => a.at_ms - b.at_ms)) {
    if (e.kind === "join") notes.push({ atMs: e.at_ms, text: `${nameOf(e.user_id)} joined, ${formatMs(e.at_ms)}` });
    else if (e.kind === "leave") {
      closeMute(e.user_id, e.at_ms);
      notes.push({ atMs: e.at_ms, text: `${nameOf(e.user_id)} left, ${formatMs(e.at_ms)}` });
    } else if (silenced(e)) {
      if (!mutedSince.has(e.user_id)) mutedSince.set(e.user_id, e.at_ms);
    } else closeMute(e.user_id, e.at_ms);
  }
  for (const userId of [...mutedSince.keys()]) closeMute(userId, endMs);
  return notes.sort((a, b) => a.atMs - b.atMs);
}

/**
 * Splits runs of turns where a note falls between two of them, and says which notes go before
 * each block (by its first index) and which come after the last one.
 */
export function placeNotes<B extends { indices: number[] }>(
  blocks: B[],
  notes: CallNote[],
  startOf: (i: number) => number,
): { blocks: B[]; before: Map<number, CallNote[]>; after: CallNote[] } {
  const split: B[] = [];
  const before = new Map<number, CallNote[]>();
  let next = 0;
  const take = (untilMs: number) => {
    const taken: CallNote[] = [];
    while (next < notes.length && notes[next].atMs <= untilMs) taken.push(notes[next++]);
    return taken;
  };
  for (const block of blocks) {
    let current: number[] = [];
    for (const i of block.indices) {
      const due = take(startOf(i));
      if (due.length > 0 && current.length > 0) {
        split.push({ ...block, indices: current });
        current = [];
      }
      if (current.length === 0 && due.length > 0) before.set(i, due);
      current.push(i);
    }
    if (current.length > 0) split.push({ ...block, indices: current });
  }
  return { blocks: split, before, after: notes.slice(next) };
}
