import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSyncExternalStore } from "react";
import type { TranscriptData } from "../components/transcriptOps";
import type { SegmentText, SessionState } from "../types";

/**
 * Open recordings by the path of their `recording.json`: state, undo history and pending save.
 * Kept outside React, so a job that finishes after you left a recording still has somewhere to
 * land, and so several recordings can be open at once later.
 */
interface Doc {
  state: SessionState;
  past: TranscriptData[];
  future: TranscriptData[];
  /** Edits with the same key (typing in one field) are one undo step. */
  lastKey?: string;
  dirty: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Edits are saved this long after the last change. */
const SAVE_DELAY_MS = 800;
const MAX_UNDO = 200;

const docs = new Map<string, Doc>();
const subscribers = new Set<() => void>();
let version = 0;

function emit() {
  version++;
  subscribers.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

export interface DocView {
  state: SessionState;
  canUndo: boolean;
  canRedo: boolean;
}

/** The open recording at `path`, or null if it isn't open. */
export function useDoc(path: string | null): DocView | null {
  useSyncExternalStore(subscribe, () => version);
  const doc = path ? docs.get(path) : undefined;
  return doc ? { state: doc.state, canUndo: doc.past.length > 0, canRedo: doc.future.length > 0 } : null;
}

export function openPaths(): string[] {
  return [...docs.keys()];
}

export function transcriptData(state: SessionState): TranscriptData {
  return { segments: state.segments, texts: state.transcript_texts };
}

function withTranscript(state: SessionState, data: TranscriptData): SessionState {
  return { ...state, segments: data.segments, transcript_texts: data.texts };
}

/** Opens a recording from disk, or with `state` when it was just saved (a stopped recording). */
export async function openDoc(path: string, state?: SessionState) {
  if (docs.has(path)) return;
  const loaded = state ?? (await invoke<SessionState>("load_project_command", { path }));
  if (docs.has(path)) return;
  docs.set(path, { state: loaded, past: [], future: [], dirty: false });
  emit();
}

/** Saves pending edits now. */
export async function flushDoc(path: string) {
  const doc = docs.get(path);
  if (!doc) return;
  clearTimeout(doc.timer);
  doc.timer = undefined;
  if (!doc.dirty) return;
  doc.dirty = false;
  await invoke("save_project_command", { path, state: doc.state });
}

/** Saves pending edits and forgets the recording. */
export async function closeDoc(path: string) {
  if (!docs.has(path)) return;
  await flushDoc(path);
  docs.delete(path);
  emit();
}

export async function flushAll() {
  await Promise.all(openPaths().map(flushDoc));
}

/** Called with an error when an automatic save fails. */
let onSaveError: (e: unknown) => void = (e) => console.error("Auto-save failed:", e);
export function setSaveErrorHandler(fn: (e: unknown) => void) {
  onSaveError = fn;
}

function changed(path: string, doc: Doc) {
  doc.dirty = true;
  clearTimeout(doc.timer);
  doc.timer = setTimeout(() => flushDoc(path).catch(onSaveError), SAVE_DELAY_MS);
  emit();
}

function pushUndo(doc: Doc, key?: string) {
  if (!key || key !== doc.lastKey) {
    doc.past.push(transcriptData(doc.state));
    if (doc.past.length > MAX_UNDO) doc.past.shift();
  }
  doc.future = [];
  doc.lastKey = key;
}

/** A transcript edit, with undo. */
export function edit(path: string, next: TranscriptData, coalesceKey?: string) {
  const doc = docs.get(path);
  if (!doc) return;
  pushUndo(doc, coalesceKey);
  doc.state = withTranscript(doc.state, next);
  changed(path, doc);
}

export function undo(path: string) {
  const doc = docs.get(path);
  const prev = doc?.past.pop();
  if (!doc || !prev) return;
  doc.future.push(transcriptData(doc.state));
  doc.lastKey = undefined;
  doc.state = withTranscript(doc.state, prev);
  changed(path, doc);
}

export function redo(path: string) {
  const doc = docs.get(path);
  const next = doc?.future.pop();
  if (!doc || !next) return;
  doc.past.push(transcriptData(doc.state));
  doc.lastKey = undefined;
  doc.state = withTranscript(doc.state, next);
  changed(path, doc);
}

/**
 * A change outside the transcript (title, AI outputs). Applied to the open recording, or, when
 * it isn't open, loaded, changed and saved.
 */
export async function change(path: string, fn: (state: SessionState) => SessionState) {
  const doc = docs.get(path);
  if (doc) {
    doc.state = fn(doc.state);
    changed(path, doc);
    return;
  }
  const saved = await invoke<SessionState>("load_project_command", { path });
  await invoke("save_project_command", { path, state: fn(saved) });
}

/** Puts texts on the segments with the same start and end time; others are left alone. */
export function placeTexts(state: SessionState, texts: SegmentText[]): SessionState {
  const next = [...state.transcript_texts];
  while (next.length < state.segments.length) next.push("");
  const segments = [...state.segments];
  for (const t of texts) {
    const i = segments.findIndex((s) => s.start_ms === t.start_ms && s.end_ms === t.end_ms);
    if (i < 0) continue;
    next[i] = t.text;
    segments[i] = { ...segments[i], unsure: t.unsure || undefined };
  }
  return { ...state, segments, transcript_texts: next };
}

/**
 * The backend wrote texts into a recording (transcription). It's already on disk; an open
 * recording takes them too, as an undo step, and saves them with your edits.
 */
export function listenForBackendChanges() {
  return listen<{ path: string; texts: SegmentText[]; full?: boolean }>("recording-changed", (e) => {
    const doc = docs.get(e.payload.path);
    if (!doc) return;
    // The whole transcript was replaced, so what live transcription used no longer matters.
    if (e.payload.full && doc.state.live_model) {
      doc.state = { ...doc.state, live_model: null };
      changed(e.payload.path, doc);
    }
    if (e.payload.texts.length === 0) return;
    pushUndo(doc);
    doc.state = placeTexts(doc.state, e.payload.texts);
    changed(e.payload.path, doc);
  });
}
