import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit as emitEvent, emitTo, listen } from "@tauri-apps/api/event";
import { runTask, bytesProgress, currentTasks, mirrorTasks, subscribe as subscribeTasks, type Task } from "./tasks";
import { setStatus } from "./status";
import { isMainWindow } from "./windowLabel";

/**
 * What's installed (Whisper models, engines) and the downloads that change it. Kept outside
 * React like tasks.ts: a download outlives the screen that started it, so the lists refresh
 * here when it ends, and its error is kept until the next try.
 *
 * Downloads always run in the main window, which stays open (hidden) while d-scribe runs. The
 * settings window asks it to start one (`run-download`) and shows the main window's tasks and
 * errors (`jobs-state`). When a download ends, `installed-changed` tells both windows to read
 * the lists again.
 */

export type EngineKind = "system" | "cuda" | "vulkan" | "cpu";

export const ENGINE_LABELS: Record<EngineKind, string> = {
  system: "Installed whisper.cpp",
  cuda: "NVIDIA GPU",
  vulkan: "GPU (Vulkan)",
  cpu: "CPU",
};

export interface EngineStatus {
  /** A whisper-server installed on the system (on PATH), used before the downloaded ones. */
  system: boolean;
  /** Whether an installed whisper-server is looked for at all (not on Windows). */
  systemSupported: boolean;
  /** Where the installed whisper-server is. */
  systemDir: string | null;
  cpu: boolean;
  cuda: boolean;
  vulkan: boolean;
  nvidia: boolean;
  vulkanDriver: boolean;
  /** Engines this system can download, fastest first. */
  available: EngineKind[];
  /** Engines from before d-scribe moved to a newer whisper.cpp. They're downloaded again before they run. */
  outdated: EngineKind[];
  /** The engine transcription will use (it can be an outdated one), or null if the chosen one isn't installed. */
  active: EngineKind | null;
}

let models: string[] | null = null;
let engine: EngineStatus | null = null;
/** Failed downloads by task id ("model:<name>", "engine:<kind>"). */
let errors: Record<string, string> = {};
const running = new Map<string, Promise<unknown>>();
const subscribers = new Set<() => void>();

function emit() {
  subscribers.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

export async function refreshInstalledModels() {
  models = await invoke<string[]>("list_installed_model_names_command");
  emit();
}

export async function refreshEngineStatus() {
  engine = await invoke<EngineStatus>("engine_status_command");
  emit();
}

/**
 * After an update of d-scribe that brings a newer whisper.cpp: downloads the new build of the
 * engines you had, the one in use first. Transcriptions wait for it in the backend. Run by the
 * main window at startup; what fails is tried again at the next start or transcription.
 */
export async function updateEngines() {
  await refreshEngineStatus();
  const { outdated, active } = engine!;
  for (const kind of [...outdated].sort((a, b) => Number(b === active) - Number(a === active))) {
    await downloadEngine(kind, ENGINE_LABELS[kind]).catch((e) =>
      setStatus(`Could not update the ${ENGINE_LABELS[kind]} engine: ${e}`),
    );
  }
}

/** For a transcription's task: the progress of the engine download it waits for, or null for other engines. */
export function engineWait(p: { kind: string; bytesDownloaded: number; totalBytes: number | null }) {
  // On Automatic with nothing installed that's the CPU engine.
  if (p.kind !== (engine?.active ?? "cpu")) return null;
  return { ...bytesProgress(p), label: "Downloading the transcription engine" };
}

/** Installed model names; null until the first read. */
export function useInstalledModels(): string[] | null {
  useEffect(() => {
    if (models === null) refreshInstalledModels().catch((e) => console.error("Could not list models:", e));
  }, []);
  return useSyncExternalStore(subscribe, () => models);
}

export function useEngineStatus(): EngineStatus | null {
  useEffect(() => {
    if (engine === null) refreshEngineStatus().catch((e) => console.error("Could not read engines:", e));
  }, []);
  return useSyncExternalStore(subscribe, () => engine);
}

/** Download errors by task id, e.g. errors["model:small"]. */
export function useDownloadErrors(): Record<string, string> {
  return useSyncExternalStore(subscribe, () => errors);
}

export function clearDownloadError(id: string) {
  if (!isMainWindow()) {
    emitTo("main", "clear-download-error", id).catch(() => {});
    return;
  }
  if (!(id in errors)) return;
  const { [id]: _, ...rest } = errors;
  errors = rest;
  emit();
}

/** Runs one download per id: a second call while it runs gets the same promise. */
function download<T>(id: string, start: () => Promise<T>, refresh: () => Promise<void>): Promise<T> {
  const existing = running.get(id);
  if (existing) return existing as Promise<T>;
  clearDownloadError(id);
  const job = start()
    .catch((e) => {
      errors = { ...errors, [id]: String(e) };
      emit();
      throw e;
    })
    .finally(() => {
      running.delete(id);
      emitEvent("installed-changed", { what: id.startsWith("model:") ? "models" : "engines" }).catch(() => {});
      return refresh().catch((e) => console.error("Could not refresh after download:", e));
    });
  running.set(id, job);
  return job;
}

type DownloadRequest = { kind: "model"; name: string } | { kind: "engine"; engine: EngineKind; label: string };
type JobsState = { tasks: Task[]; errors: Record<string, string> };

/** Download requests from the settings window, waiting for `download-finished`. */
const requested = new Map<string, { resolve: (v: any) => void; reject: (e: unknown) => void }>();

function requestId(r: DownloadRequest) {
  return r.kind === "model" ? `model:${r.name}` : `engine:${r.engine}`;
}

/** From the settings window: asks the main window to run the download and waits for it. */
function requestDownload<T>(r: DownloadRequest): Promise<T> {
  const id = requestId(r);
  return new Promise<T>((resolve, reject) => {
    requested.set(id, { resolve, reject });
    emitTo("main", "run-download", r).catch(reject);
  });
}

/** Main window: runs downloads asked for by the settings window and sends tasks and errors to it. */
export function hostJobs() {
  const send = () => emitEvent("jobs-state", { tasks: currentTasks(), errors } satisfies JobsState).catch(() => {});
  const offTasks = subscribeTasks(send);
  subscribers.add(send);
  const offs = [
    listen<DownloadRequest>("run-download", ({ payload: r }) => {
      const job: Promise<unknown> = r.kind === "model" ? downloadModel(r.name) : downloadEngine(r.engine, r.label);
      job.then(
        (value) => emitEvent("download-finished", { id: requestId(r), value }),
        (e) => emitEvent("download-finished", { id: requestId(r), error: String(e) }),
      );
    }),
    listen("jobs-state-request", send),
    listen<string>("clear-download-error", ({ payload }) => clearDownloadError(payload)),
  ];
  return () => {
    offTasks();
    subscribers.delete(send);
    offs.forEach((p) => p.then((off) => off()));
  };
}

/** Settings window: shows the main window's tasks and errors, and hears when downloads end. */
export function mirrorJobs() {
  // Where both screens share one page (tests), the main window's lists are already these.
  if (isMainWindow()) return () => {};
  const offs = [
    listen<JobsState>("jobs-state", ({ payload }) => {
      errors = payload.errors;
      mirrorTasks(payload.tasks);
      emit();
    }),
    listen<{ id: string; value?: unknown; error?: string }>("download-finished", ({ payload }) => {
      const waiting = requested.get(payload.id);
      requested.delete(payload.id);
      if (payload.error !== undefined) waiting?.reject(payload.error);
      else waiting?.resolve(payload.value);
    }),
  ];
  emitTo("main", "jobs-state-request").catch(() => {});
  return () => offs.forEach((p) => p.then((off) => off()));
}

/** Both windows: read the lists again when a download ends or the engine choice changes. */
export function listenForInstalledChanges() {
  const off = listen<{ what: "models" | "engines" }>("installed-changed", ({ payload }) => {
    const refresh = payload.what === "models" ? refreshInstalledModels : refreshEngineStatus;
    refresh().catch((e) => console.error("Could not refresh:", e));
  });
  return () => {
    off.then((f) => f());
  };
}

/** Downloads a Whisper model. Resolves with its path. */
export function downloadModel(name: string): Promise<string> {
  if (!isMainWindow()) return requestDownload({ kind: "model", name });
  const id = `model:${name}`;
  return download(
    id,
    () =>
      runTask(id, `Downloading ${name}`, [{ event: "download-progress", map: (p) => (p.modelName === name ? bytesProgress(p) : null) }], () =>
        invoke<string>("download_model_command", { modelName: name }),
      ),
    refreshInstalledModels,
  );
}

export function downloadEngine(kind: EngineKind, label: string): Promise<void> {
  if (!isMainWindow()) return requestDownload({ kind: "engine", engine: kind, label });
  const id = `engine:${kind}`;
  return download(
    id,
    () =>
      runTask(id, `Downloading the ${label} engine`, [{ event: "engine-download-progress", map: (p) => (p.kind === kind ? bytesProgress(p) : null) }], () =>
        invoke<void>("download_engine_command", { kind }),
      ),
    refreshEngineStatus,
  );
}
