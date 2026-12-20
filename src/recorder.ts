import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createStore } from "./store";
import { getSetting } from "./settingsStore";
import { setStatus } from "./status";
import type { LanguageSlot, SessionSegment, SessionState } from "./types";

/** The recording in progress. */
export interface RecorderState {
  recording: boolean;
  /** Transcribes as it goes. */
  live: boolean;
  /** "you" clicked Start, or auto-record started it. */
  startedBy: "you" | "auto" | null;
  /** Segments and texts so far (live recordings only). */
  segments: SessionSegment[];
  texts: string[];
}

const recorder = createStore<RecorderState>({ recording: false, live: false, startedBy: null, segments: [], texts: [] });
export const useRecorder = recorder.use;
export const isRecording = () => recorder.get().recording;

export interface Stopped {
  path: string;
  state: SessionState;
}

/** Told about a stopped recording before the recorder state changes, so screens can still tell where you were. */
const stopListeners = new Set<(stopped: Stopped) => void>();
export function onStopped(fn: (stopped: Stopped) => void) {
  stopListeners.add(fn);
  return () => {
    stopListeners.delete(fn);
  };
}

/** Starts recording. Returns whether it started; the reason it didn't goes to the status line. */
export async function startRecording(opts: { live: boolean; slot: LanguageSlot | undefined; startedBy: "you" | "auto" }) {
  setStatus("Starting...");
  try {
    await invoke("start_recording", {
      segmentMergeBufferMs: (await getSetting<number>("segment_merge_buffer_ms")) ?? 1000,
      liveRealtime: opts.live,
      liveModelId: opts.live ? (opts.slot?.liveModel ?? "") : null,
      liveLanguageCode: opts.live ? (opts.slot?.languageCode ?? null) : null,
      audioSources: {
        micDeviceId: (await getSetting<string>("mic_device_id")) || null,
        othersDeviceId: (await getSetting<string>("others_device_id")) || null,
      },
    });
    recorder.set({ recording: true, live: opts.live, startedBy: opts.startedBy, segments: [], texts: [] });
    setStatus(opts.live ? "Recording with live transcription. Text appears as people speak." : "Recording. Join a voice channel and speak.");
    return true;
  } catch (e) {
    setStatus(`Failed to start: ${e}`);
    return false;
  }
}

/** Stops and saves the recording. The backend writes `recording.json` before this returns. */
export async function stopRecording(): Promise<Stopped | null> {
  setStatus("Stopping...");
  try {
    const stopped = await invoke<Stopped | null>("stop_recording");
    if (stopped) stopListeners.forEach((fn) => fn(stopped));
    recorder.set({ recording: false, live: false, startedBy: null, segments: [], texts: [] });
    return stopped;
  } catch (e) {
    setStatus(`Failed to stop: ${e}`);
    return null;
  }
}

/** How long you can be alone in the channel before an automatic recording stops. */
const AUTO_STOP_GRACE_MS = 60_000;

/**
 * Live texts as they arrive, and auto-record: start when you are in a voice channel with
 * someone else; stop when you leave it or have been alone for AUTO_STOP_GRACE_MS. Only stops
 * recordings it started. After a manual Stop it waits until you leave that channel.
 */
export function useRecorderEvents() {
  useEffect(() => {
    const unlisten = listen<{ segment: SessionSegment; text: string; index: number }>("transcript-segment", (evt) => {
      if (!recorder.get().recording) return;
      const { segment, text, index } = evt.payload;
      recorder.set((s) => {
        const segments = [...s.segments];
        const texts = [...s.texts];
        while (segments.length <= index) segments.push(segment);
        while (texts.length <= index) texts.push("");
        segments[index] = segment;
        texts[index] = text;
        return { ...s, segments, texts };
      });
    });
    return () => {
      unlisten.then((fn) => fn());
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
        if (await startRecording({ live: false, slot: undefined, startedBy: "auto" })) {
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
