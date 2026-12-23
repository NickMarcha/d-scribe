import { invoke } from "@tauri-apps/api/core";
import { createStore } from "../store";
import { getSetting } from "../settingsStore";
import { placeLabel, type ProjectMeta } from "../components/RecordingsOverview";
import { flushDoc, openPaths } from "./docs";
import { allTabs, getWorkspace } from "../workspace/store";

/** The recordings list, newest first. */
const recordings = createStore<ProjectMeta[]>([]);
export const useRecordings = recordings.use;

/** The title a recording shows in the list, by path. */
export function recordingName(path: string) {
  const p = recordings.get().find((r) => r.path === path);
  return p ? p.title || placeLabel(p) : "a recording";
}

/** Retention for unsaved recordings, from Settings. */
export async function retention() {
  return {
    days: (await getSetting<number>("recent_retention_days")) ?? 10,
    maxGb: (await getSetting<number>("recent_max_gb")) ?? 20,
    /** 0: transcripts stay after their audio is deleted. */
    textDays: (await getSetting<number>("recent_text_retention_days")) ?? 0,
  };
}

/** Cleans up unsaved recordings (never one that is open or in a tab), then reads the list again. */
export async function refreshRecordings() {
  try {
    const { days, maxGb, textDays } = await retention();
    await invoke("purge_recent_command", {
      retentionDays: days,
      maxBytes: Math.round(maxGb * 1024 ** 3),
      textRetentionDays: textDays,
      // Open recordings and every recording in a tab, loaded or not.
      keepPaths: [
        ...openPaths(),
        ...allTabs(getWorkspace().layout).flatMap((t) => (t.ref.kind === "recording" ? [t.ref.path] : [])),
      ],
    });
    recordings.set(await invoke<ProjectMeta[]>("list_projects_with_meta_command"));
  } catch (e) {
    console.error("Failed to list recordings:", e);
  }
}

/** Save keeps a recording until you delete it; unsaved ones are cleaned up after a while. */
export async function setSaved(path: string, saved: boolean) {
  await flushDoc(path);
  await invoke("set_project_saved_command", { path, saved });
  await refreshRecordings();
}

export async function deleteRecording(path: string) {
  await invoke("delete_project_command", { path });
  await refreshRecordings();
}
