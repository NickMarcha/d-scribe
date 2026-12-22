import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createStore } from "./store";
import { getSetting } from "./settingsStore";
import { setStatus } from "./status";
import { transcriptionBlocker, type Blocker } from "./blockers";
import { transcribe } from "./transcribe";
import { DEFAULT_LANGUAGE_SLOTS, liveModelOf, type LanguageSlot, type SessionSegment, type SessionState } from "./types";

/** Transcribing while recording (the backend's `LiveState`). */
export interface LiveState {
  on: boolean;
  /** The model is still loading. */
  starting: boolean;
  /** Finished turns not transcribed yet. */
  waiting: number;
  behindMs: number;
  error: string | null;
}

/** The recording in progress. */
export interface RecorderState {
  recording: boolean;
  /** "you" clicked Start, or auto-record started it. */
  startedBy: "you" | "auto" | null;
  /** Finished turns so far, in the order they finished. */
  segments: SessionSegment[];
  /** Live texts by "start-end". */
  texts: Record<string, string>;
  live: LiveState;
  /** The language transcribed in while recording. */
  slot: LanguageSlot | null;
  /** When it started (Date.now()), for the time shown in the sidebar. */
  startedAt: number;
  /** Where it is, for putting the place on a rules list. */
  place: Place | null;
  /** You're muted in Discord, so your microphone is being left out. */
  micSilenced: boolean;
}

/** The backend's `session::Place`. */
export interface Place {
  channelId: string | null;
  channelName: string | null;
  guildId: string | null;
  guildName: string | null;
  /** In a 1:1 call, the other person's id. */
  otherPerson: string | null;
}

const OFF: LiveState = { on: false, starting: false, waiting: 0, behindMs: 0, error: null };
const IDLE: RecorderState = { recording: false, startedBy: null, segments: [], texts: {}, live: OFF, slot: null, startedAt: 0, place: null, micSilenced: false };

const recorder = createStore<RecorderState>(IDLE);
export const useRecorder = recorder.use;
export const isRecording = () => recorder.get().recording;

export const textKey = (s: { start_ms: number; end_ms: number }) => `${s.start_ms}-${s.end_ms}`;

export interface Stopped {
  path: string;
  state: SessionState;
  /** Turns live transcription hadn't done when it stopped (empty when it was off). */
  untranscribed: { start_ms: number; end_ms: number }[];
}

/** Told about a stopped recording before the recorder state changes, so screens can still tell where you were. */
const stopListeners = new Set<(stopped: Stopped) => void>();
export function onStopped(fn: (stopped: Stopped) => void) {
  stopListeners.add(fn);
  return () => {
    stopListeners.delete(fn);
  };
}

/**
 * Starts recording. Returns null if it started, else why not. With "Transcribe while recording"
 * on in Settings, transcription starts with it (if it can run; the recording starts anyway).
 */
export async function startRecording(): Promise<Blocker | null> {
  setStatus("Starting...");
  let transcribeError: string | null;
  try {
    // The backend reads the recording settings itself and starts transcription when it should.
    transcribeError = await invoke<string | null>("start_recording");
  } catch (e) {
    setStatus("");
    const message = String(e);
    return { code: message.startsWith("Not connected to Discord") ? "discord" : "start", message };
  }
  await adoptRecording();
  setStatus(transcribeError ? `Not transcribing while recording: ${transcribeError}` : "");
  return null;
}

/** Switches transcription of the recording in progress on or off. Returns why it can't run, if so. */
export async function setLive(on: boolean): Promise<Blocker | null> {
  const { slot } = recorder.get();
  if (on) {
    if (!slot) return { code: "no-model", message: "No language is chosen for this recording." };
    const blocker = await transcriptionBlocker([liveModelOf(slot)]);
    if (blocker) return blocker;
  }
  try {
    const live = await invoke<LiveState>("set_live_transcription", {
      on,
      modelId: slot ? liveModelOf(slot) : "",
      languageCode: slot?.languageCode ?? null,
    });
    recorder.set((s) => ({ ...s, live }));
    return null;
  } catch (e) {
    return { code: "start", message: String(e) };
  }
}

/**
 * Stops and saves the recording (the backend writes `recording.json` before this returns). If
 * transcription was on, the turns it hadn't reached are finished right after.
 */
export async function stopRecording(): Promise<Stopped | null> {
  setStatus("Stopping...");
  let stopped: Stopped | null;
  try {
    stopped = await invoke<Stopped | null>("stop_recording");
  } catch (e) {
    setStatus(`Failed to stop: ${e}`);
    return null;
  }
  setStatus("");
  finished(stopped);
  return stopped;
}

/** A recording stopped (by you or by auto-record): tell the screens, then finish its transcript. */
function finished(stopped: Stopped | null) {
  const slot = recorder.get().slot;
  if (stopped) stopListeners.forEach((fn) => fn(stopped!));
  recorder.set(IDLE);
  if (stopped && slot && stopped.untranscribed.length > 0) {
    const { path, untranscribed } = stopped;
    transcribe(path, slot, { only: untranscribed, modelId: liveModelOf(slot) }).catch((e) =>
      setStatus(`Could not finish the transcript: ${e}`),
    );
  }
}

/** The backend's recording in progress (`recording_in_progress`). */
interface InProgress {
  startedBy: "you" | "auto";
  elapsedMs: number;
  segments: SessionSegment[];
  live: LiveState;
  place: Place | null;
  micSilenced: boolean;
}

/** The language picked in the top bar, read from settings (the same as `useLanguage`). */
async function selectedSlot(): Promise<LanguageSlot> {
  const saved = await getSetting<LanguageSlot[]>("language_slots");
  const slots = saved && saved.length > 0 ? saved : DEFAULT_LANGUAGE_SLOTS;
  const id = await getSetting<string>("selected_language_id");
  return slots.find((l) => l.id === id) ?? slots[0];
}

/** Shows a recording the backend started (auto-record), or one that was running before this window loaded. */
async function adoptRecording(): Promise<boolean> {
  const p = await invoke<InProgress | null>("recording_in_progress");
  if (!p || recorder.get().recording) return false;
  recorder.set({
    ...IDLE,
    recording: true,
    startedBy: p.startedBy,
    segments: p.segments,
    live: p.live,
    slot: await selectedSlot(),
    startedAt: Date.now() - p.elapsedMs,
    place: p.place,
    micSilenced: p.micSilenced,
  });
  return true;
}

/**
 * Turns and live texts as they arrive, and recordings the backend starts and stops on its own
 * (auto-record lives in `auto_record.rs`). On load it picks up a recording already running.
 */
export function useRecorderEvents() {
  useEffect(() => {
    const unlisteners = [
      listen<SessionSegment>("recording-segment", (e) => {
        if (!recorder.get().recording) return;
        recorder.set((s) => ({ ...s, segments: [...s.segments, e.payload] }));
      }),
      listen<{ start_ms: number; end_ms: number; text: string }>("transcript-segment", (e) => {
        if (!recorder.get().recording) return;
        recorder.set((s) => ({ ...s, texts: { ...s.texts, [textKey(e.payload)]: e.payload.text } }));
      }),
      listen<LiveState>("live-transcription-state", (e) => {
        if (!recorder.get().recording) return;
        recorder.set((s) => ({ ...s, live: e.payload }));
      }),
      listen<boolean>("mic-silenced", (e) => {
        if (!recorder.get().recording) return;
        recorder.set((s) => ({ ...s, micSilenced: e.payload }));
      }),
      listen<{ channelName: string | null; transcribeError: string | null }>("recording-started", async (e) => {
        if (!(await adoptRecording())) return;
        const where = e.payload.channelName || "the call";
        setStatus(
          e.payload.transcribeError
            ? `Recording started automatically in ${where}. Not transcribing while recording: ${e.payload.transcribeError}`
            : `Recording started automatically in ${where}.`,
        );
      }),
      listen<Stopped>("recording-stopped", (e) => {
        if (!recorder.get().recording) return;
        finished(e.payload);
      }),
    ];
    adoptRecording().catch((e) => console.error("Could not read the recording in progress:", e));
    return () => {
      unlisteners.forEach((u) => u.then((fn) => fn()));
    };
  }, []);
}
