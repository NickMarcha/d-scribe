import { invoke } from "@tauri-apps/api/core";
import { createStore } from "../store";
import type { AiOutput } from "../components/aiConfig";
import { change } from "./docs";

/** AI prompts running, by recording path, so a run survives leaving the AI tab or the recording. */
const runs = createStore<Record<string, { running: boolean; error: string }>>({});
export const useAiRuns = runs.use;

/** Runs an AI prompt and saves its output to the recording at `path`, open or not. */
export async function runAiPrompt(path: string, command: string, input: string, promptName: string) {
  if (runs.get()[path]?.running) return;
  runs.set((r) => ({ ...r, [path]: { running: true, error: "" } }));
  let error = "";
  try {
    const output = await invoke<string>("run_ai_command", { command, input });
    const entry: AiOutput = { prompt_name: promptName, output, created_at: Math.floor(Date.now() / 1000) };
    await change(path, (state) => ({ ...state, ai_outputs: [...(state.ai_outputs ?? []), entry] }));
  } catch (e) {
    error = String(e);
  }
  runs.set((r) => ({ ...r, [path]: { running: false, error } }));
}
