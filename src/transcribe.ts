import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createStore } from "./store";
import { bytesProgress, endTask, runTask, startTask, updateTask } from "./tasks";
import { refreshEngineStatus } from "./installed";
import { flushDoc } from "./recordings/docs";
import { refreshRecordings, recordingName } from "./recordings/list";
import { setStatus } from "./status";
import type { LanguageSlot } from "./types";

type Key = { start_ms: number; end_ms: number };

/**
 * Transcription. The queue lives in the backend (`queue.rs`), one recording at a time, and goes
 * on after a restart; this mirrors it and shows the running one in the task bar. The backend
 * writes the texts into the recording itself, so a job finishes into it whether it's open or
 * not (see `recording-changed` in recordings/docs.ts).
 */
export interface Queue {
  running: { path: string; model: string } | null;
  /** Paths, next one first. */
  waiting: string[];
  failed: { path: string; error: string }[];
  /** Waiting until the call in progress is no longer being transcribed. */
  paused: boolean;
}

const EMPTY: Queue = { running: null, waiting: [], failed: [], paused: false };
const queue = createStore<Queue>(EMPTY);
export const useQueue = queue.use;

/** The one turn being transcribed again, which doesn't go through the queue. */
const segment = createStore<{ path: string; segment: Key } | null>(null);
export const useSegmentRun = segment.use;

const TASK = "transcribe";

function taskLabel(q: Queue) {
  const more = q.waiting.length > 0 ? `, ${q.waiting.length} more waiting` : "";
  return `Transcribing ${recordingName(q.running!.path)} with ${q.running!.model}${more}`;
}

function show(q: Queue) {
  const before = queue.get();
  queue.set(q);
  if (!q.running) {
    endTask(TASK);
    return;
  }
  const { path } = q.running;
  // The next recording starts from nothing.
  if (path !== before.running?.path) startTask(TASK, taskLabel(q));
  updateTask(TASK, { label: taskLabel(q), cancelPath: path });
}

/** Follows the backend's queue. Used once, by the main window. */
export function useTranscriptionEvents() {
  useEffect(() => {
    const offs = [
      listen<Queue>("transcription-queue", (e) => show(e.payload)),
      listen<{ done: number; total: number }>("transcribe-progress", ({ payload }) => {
        if (queue.get().running) updateTask(TASK, { done: payload.done, total: payload.total, unit: "items", label: taskLabel(queue.get()) });
      }),
      listen<{ kind: string; bytesDownloaded: number; totalBytes: number | null }>("engine-download-progress", ({ payload }) => {
        // The first transcription downloads the CPU engine.
        if (queue.get().running && payload.kind === "cpu") updateTask(TASK, { ...bytesProgress(payload), label: "Downloading the transcription engine" });
      }),
      listen<{ path: string }>("transcription-finished", ({ payload }) => {
        setStatus(`Transcription of ${recordingName(payload.path)} is done.`);
        refreshRecordings();
        refreshEngineStatus().catch((e) => console.error("Could not read engines:", e));
      }),
    ];
    invoke<Queue | null>("transcription_queue")
      .then((q) => q && show(q))
      .catch((e) => console.error("Could not read the transcription queue:", e));
    return () => {
      offs.forEach((p) => p.then((off) => off()));
      show(EMPTY);
    };
  }, []);
}

/** Queues the whole recording, with the language's regular model. */
export async function transcribe(path: string, slot: LanguageSlot) {
  // The backend reads the recording from disk, so save edits first (a split segment, say).
  await flushDoc(path);
  await invoke("enqueue_transcription", {
    path,
    modelId: slot.regularModel,
    englishModelId: slot.englishModel || null,
    languageCode: slot.languageCode,
  });
}

/** Takes a recording out of the queue, stops it if it's running, or dismisses its error. */
export function cancelTranscription(path: string) {
  invoke("cancel_transcription", { path }).catch((e) => setStatus(`Could not cancel: ${e}`));
}

export function retryTranscription(path: string) {
  invoke("retry_transcription", { path }).catch((e) => setStatus(`Could not transcribe: ${e}`));
}

/** Transcribes one turn again, now. Throws the backend's reason when it can't run. */
export async function transcribeSegment(path: string, slot: LanguageSlot, key: Key, modelId: string) {
  if (segment.get()) throw new Error("A transcription is already running");
  const turn = { start_ms: key.start_ms, end_ms: key.end_ms };
  segment.set({ path, segment: turn });
  try {
    await flushDoc(path);
    await runTask(
      "segment",
      `Transcribing one turn of ${recordingName(path)}`,
      [
        {
          // The first transcription downloads the CPU engine.
          event: "engine-download-progress",
          map: (p) => (p.kind === "cpu" ? { ...bytesProgress(p), label: "Downloading the transcription engine" } : null),
        },
      ],
      () => invoke("transcribe_segment", { path, modelId, languageCode: slot.languageCode, segment: turn }),
    );
  } finally {
    segment.set(null);
  }
}
