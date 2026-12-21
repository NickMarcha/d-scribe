import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createStore } from "./store";
import { change } from "./recordings/docs";
import type { Participant, SessionState } from "./types";

/** Someone you have been in calls with, from `people.json` (owned by the backend). */
export interface Person {
  username?: string | null;
  global_name?: string | null;
  /** Server nickname by server id. */
  nicks?: Record<string, string>;
  avatar?: string | null;
  /** The name you gave them. */
  alias?: string | null;
  first_seen?: number;
  last_seen?: number;
  /** Your own account: kept for its name and picture, not listed. */
  you?: boolean;
}

export type People = Record<string, Person>;

const people = createStore<People>({});
export const usePeople = people.use;
export const getPeople = people.get;

export async function refreshPeople() {
  try {
    people.set(await invoke<People>("list_people"));
  } catch (e) {
    console.error("Could not read people:", e);
  }
}

/** Reads the list now and again whenever the backend changes it. Calls `onChange` after each change. */
export function listenForPeople(onChange?: () => void) {
  refreshPeople();
  const off = listen("people-changed", async () => {
    await refreshPeople();
    onChange?.();
  });
  return () => {
    off.then((fn) => fn());
  };
}

/** The parts of a recording a name can come from. */
export type NameSource = Pick<SessionState, "user_labels" | "segments" | "participants" | "speaker_aliases">;

const nonEmpty = (s: string | null | undefined) => (s?.trim() ? s.trim() : null);

/**
 * The name someone shows under, in this order: the name given in this recording, the name you
 * gave them, their nickname in that call, their display name, their username, the name the
 * recording stored, their id. `people.rs` `display_name` follows the same order (both are tested
 * against `tests/people_cases.json`).
 */
export function resolveName(userId: string, rec: Partial<NameSource> | null | undefined, all: People): string {
  const part: Participant | undefined = rec?.participants?.[userId];
  const person = all[userId];
  const stored = rec?.user_labels?.[userId] ?? rec?.segments?.find((s) => s.user_id === userId)?.speaker_name;
  return (
    nonEmpty(rec?.speaker_aliases?.[userId]) ??
    nonEmpty(person?.alias) ??
    nonEmpty(part?.nick) ??
    nonEmpty(part?.global_name) ??
    nonEmpty(person?.global_name) ??
    nonEmpty(part?.username) ??
    nonEmpty(person?.username) ??
    nonEmpty(stored) ??
    userId
  );
}

/** `resolveName` against the current list. Components should also call `usePeople` to re-render on changes. */
export function nameOf(userId: string, rec?: Partial<NameSource> | null) {
  return resolveName(userId, rec, people.get());
}

/** A name function for one recording that re-renders when people change. */
export function useNames(rec: Partial<NameSource> | null | undefined) {
  const all = usePeople();
  const { user_labels, segments, participants, speaker_aliases } = rec ?? {};
  return useCallback(
    (userId: string) => resolveName(userId, { user_labels, segments, participants, speaker_aliases }, all),
    [all, user_labels, segments, participants, speaker_aliases],
  );
}

/** The name Discord knows someone by, without your alias: for "also known as" lines. */
export function discordName(userId: string): string | null {
  const p = people.get()[userId];
  return nonEmpty(p?.global_name) ?? nonEmpty(p?.username);
}

/** Sets the name you gave someone, everywhere. Empty clears it. */
export async function setAlias(userId: string, alias: string) {
  await invoke("set_alias", { userId, alias: alias.trim() });
}

/** Sets the name someone has in this recording only. Empty clears it. */
export function setRecordingAlias(path: string, userId: string, alias: string) {
  return change(path, (s) => {
    const next = { ...(s.speaker_aliases ?? {}) };
    if (alias.trim()) next[userId] = alias.trim();
    else delete next[userId];
    return { ...s, speaker_aliases: next };
  });
}

/** A person's name: from the People list, else from the newest recording they were in. */
export function personName(userId: string, recordings: { people?: Record<string, string> }[]) {
  const fromList = nameOf(userId);
  if (fromList !== userId) return fromList;
  return recordings.find((r) => r.people?.[userId])?.people?.[userId] ?? userId;
}
