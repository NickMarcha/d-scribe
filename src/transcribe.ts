import { invoke } from "@tauri-apps/api/core";
import { createStore } from "./store";
import { getSetting } from "./settingsStore";
import { bytesProgress, runTask } from "./tasks";
import { refreshEngineStatus } from "./installed";
import { change, flushDoc } from "./recordings/docs";
import type { LanguageSlot, SegmentText } from "./types";

type Key = { start_ms: number; end_ms: number };

/**
 * Transcription jobs. One whisper run at a time: a second would only slow the first down. The
 * backend writes the texts into the recording itself, so a job finishes into it whether it's
 * open or not (see `recording-changed` in recordings/docs.ts).
 */
export interface Running {
  path: string;
  /** The one segment being re-transcribed, or null for the whole recording (or several turns). */
  segment: Key | null;
}

const running = createStore<Running | null>(null);
export const useTranscribing = running.use;

/** "medium.en", or the model name on its remote source. */
async function modelLabel(id: string) {
  const registry = (await getSetting<{ id: string; type: string; modelName?: string }[]>("model_registry")) ?? [];
  const entry = registry.find((m) => m.id === id);
  return entry?.type === "remote" && entry.modelName ? entry.modelName : id;
}

/**
 * Transcribes the recording at `path` with the language's regular model. With `segment`, only
 * that turn; with `only`, those turns (what live transcription didn't reach). Throws the
 * backend's reason when it can't run.
 */
export async function transcribe(
  path: string,
  slot: LanguageSlot,
  opts: { segment?: Key; only?: Key[]; modelId?: string } = {},
): Promise<SegmentText[]> {
  if (running.get()) throw new Error("A transcription is already running");
  const modelId = opts.modelId || slot.regularModel;
  const englishModelId = opts.segment || opts.only ? undefined : slot.englishModel;
  const segment = opts.segment ? { start_ms: opts.segment.start_ms, end_ms: opts.segment.end_ms } : null;
  const only = segment ? [segment] : (opts.only ?? null);
  running.set({ path, segment });
  try {
    // The backend reads the recording from disk, so save edits first (a split segment, say).
    await flushDoc(path);
    const args = {
      path,
      modelId,
      englishModelId: englishModelId ?? null,
      languageCode: slot.languageCode,
      only,
    };
    if (segment) return await invoke<SegmentText[]>("transcribe_recording", args);
    const main = await modelLabel(modelId);
    const models = englishModelId && englishModelId !== modelId ? `${main}, ${await modelLabel(englishModelId)} for English` : main;
    const remote = main !== modelId;
    const texts = await runTask(
      "transcribe",
      opts.only ? `Finishing the transcript with ${models}` : remote ? `Starting ${models}` : `Loading ${models}`,
      [
        {
          event: "transcribe-progress",
          map: (p) => ({ done: p.done, total: p.total, unit: "items", label: `Transcribing with ${models}` }),
        },
        {
          event: "engine-download-progress",
          map: (p) => ({ ...bytesProgress(p), label: "Downloading the Whisper engine" }),
        },
      ],
      () => invoke<SegmentText[]>("transcribe_recording", args),
    );
    // A full run replaces what the smaller model wrote while recording.
    if (!opts.only) await change(path, (s) => (s.live_model ? { ...s, live_model: null } : s));
    return texts;
  } finally {
    running.set(null);
    // The first transcription downloads the CPU engine.
    if (!segment) refreshEngineStatus().catch((e) => console.error("Could not read engines:", e));
  }
}
