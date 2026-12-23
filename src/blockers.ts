import { invoke } from "@tauri-apps/api/core";

/** Why something can't run. The notice under the control offers a fix by `code`. */
export interface Blocker {
  /** "no-model", "model-missing", "remote-source", "engine", "no-engine", "discord" */
  code: string;
  message: string;
  /** The model to download, for "model-missing". */
  model?: string | null;
}

/** What stops a transcription with these models, if anything. Same checks as the job itself. */
export function transcriptionBlocker(modelIds: (string | undefined)[]): Promise<Blocker | null> {
  return invoke<Blocker | null>("transcription_blocker", { modelIds: modelIds.filter((id): id is string => !!id) });
}
