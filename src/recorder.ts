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
}

const OFF: LiveState = { on: false, starting: false, waiting: 0, behindMs: 0, error: null };
const IDLE: RecorderState = { recording: false, startedBy: null, segments: [], texts: {}, live: OFF, slot: null, startedAt: 0 };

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
export async function startRecording(opts: { slot: LanguageSlot | undefined; startedBy: "you" | "auto" }): Promise<Blocker | null> {
  setStatus("Starting...");
  try {
    await invoke("start_recording", {
      segmentMergeBufferMs: (await getSetting<number>("segment_merge_buffer_ms")) ?? 1000,
      audioSources: {
        micDeviceId: (await getSetting<string>("mic_device_id")) || null,
        othersDeviceId: (await getSetting<string>("others_device_id")) || null,
      },
    });
  } catch (e) {
    setStatus("");
    const message = String(e);
    return { code: message.startsWith("Not connected to Discord") ? "discord" : "start", message };
  }
  recorder.set({ ...IDLE, recording: true, startedBy: opts.startedBy, slot: opts.slot ?? null, startedAt: Date.now() });
  setStatus("");
  if (opts.slot && (await getSetting<boolean>("transcribe_while_recording"))) {
    const blocker = await setLive(true);
    if (blocker) setStatus(`Not transcribing while recording: ${blocker.message}`);
  }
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
  const slot = recorder.get().slot;
  let stopped: Stopped | null;
  try {
    stopped = await invoke<Stopped | null>("stop_recording");
  } catch (e) {
    setStatus(`Failed to stop: ${e}`);
    return null;
  }
  setStatus("");
  if (stopped) stopListeners.forEach((fn) => fn(stopped!));
  recorder.set(IDLE);
  if (stopped && slot && stopped.untranscribed.length > 0) {
    const { path, untranscribed } = stopped;
    transcribe(path, slot, { only: untranscribed, modelId: liveModelOf(slot) }).catch((e) =>
      setStatus(`Could not finish the transcript: ${e}`),
    );
  }
  return stopped;
}

/** How long you can be alone in the channel before an automatic recording stops. */
const AUTO_STOP_GRACE_MS = 60_000;

/**
 * Turns and live texts as they arrive, and auto-record: start when you are in a voice channel with
 * someone else; stop when you leave it or have been alone for AUTO_STOP_GRACE_MS. Only stops
 * recordings it started. After a manual Stop it waits until you leave that channel.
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
    ];
    return () => {
      unlisteners.forEach((u) => u.then((fn) => fn()));
    };
  }, []);

  useEffect(() => {
    const auto = { channelId: null as string | null, aloneSince: null as number | null, skipChannelId: null as string | null, busy: false };
    async function tick() {
      if (auto.busy) return;
      auto.busy = true;
      try {
        const info = await invoke<{ channel_id: string; channel_name?: string; member_count?: number } | null>("get_channel_info_command");
        const channelId = info?.channel_id ?? null;
        const withOthers = (info?.member_count ?? 0) >= 2;
        const recording = recorder.get().recording;
        if (auto.skipChannelId && auto.skipChannelId !== channelId) auto.skipChannelId = null;

        if (auto.channelId) {
          if (!recording) {
            auto.skipChannelId = auto.channelId;
            auto.channelId = null;
          } else if (channelId !== auto.channelId) {
            auto.channelId = null;
            await stopRecording();
          } else if (withOthers) {
            auto.aloneSince = null;
          } else if (auto.aloneSince === null) {
            auto.aloneSince = Date.now();
          } else if (Date.now() - auto.aloneSince >= AUTO_STOP_GRACE_MS) {
            auto.channelId = null;
            await stopRecording();
          }
          return;
        }

        if (recording || !channelId || !withOthers || auto.skipChannelId === channelId) return;
        if (!(await getSetting<boolean>("auto_record"))) return;
        const slots = await getSetting<LanguageSlot[]>("language_slots");
        const languageId = await getSetting<string>("selected_language_id");
        const slot = slots?.find((l) => l.id === languageId) ?? slots?.[0] ?? DEFAULT_LANGUAGE_SLOTS[0];
        if (!(await startRecording({ slot, startedBy: "auto" }))) {
          auto.channelId = channelId;
          auto.aloneSince = null;
          setStatus(`Recording started automatically in ${info?.channel_name || "the call"}.`);
        }
      } catch (e) {
        console.error("Auto-record check failed:", e);
      } finally {
        auto.busy = false;
      }
    }
    const interval = setInterval(tick, 3000);
    return () => clearInterval(interval);
  }, []);
}
