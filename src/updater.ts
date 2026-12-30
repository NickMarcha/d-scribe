import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, emitTo, listen } from "@tauri-apps/api/event";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { createStore } from "./store";
import { isRecording } from "./recorder";
import { isMainWindow } from "./windowLabel";

/**
 * Updates. The main window does the work, since it stays open (hidden) while d-scribe runs: it
 * looks on startup and every `CHECK_EVERY`. The settings window asks it to check or install
 * (`update-request`) and shows the same state (`update-state`), so the two always agree.
 */

export interface UpdateState {
  phase: "idle" | "checking" | "latest" | "downloading" | "installing";
  /** The newer version, once one is found. */
  version: string | null;
  percent: number | null;
  /** The package manager installs it (the AUR package), so d-scribe only says there is one. */
  external?: boolean;
  /** Why the last check or install failed. */
  error: string | null;
}

type Request = "check" | "install" | "state";

// d-scribe often stays in the tray for days, so a check on startup alone isn't enough.
export const CHECK_EVERY = 6 * 60 * 60 * 1000;

const store = createStore<UpdateState>({ phase: "idle", version: null, percent: null, error: null });
export const useUpdate = store.use;
let found: Update | null = null;

const busy = () => ["checking", "downloading", "installing"].includes(store.get().phase);

/** `quiet`: a check nobody asked for, so a failure (offline, say) is only logged. */
async function runCheck(quiet: boolean) {
  if (busy()) return;
  const before = store.get();
  store.set({ ...before, phase: "checking", error: null });
  try {
    found = await check();
    const external = found !== null && (await invoke<boolean>("updated_by_package_manager"));
    store.set({ phase: found ? "idle" : "latest", version: found?.version ?? null, percent: null, external, error: null });
  } catch (e) {
    console.error("Update check failed:", e);
    store.set(quiet ? before : { ...before, phase: "idle", error: `Update check failed: ${e}` });
  }
}

async function install() {
  if (busy() || !found || store.get().external) return;
  const update = found;
  const idle: UpdateState = { phase: "idle", version: update.version, percent: null, error: null };
  // Installing closes d-scribe, which would cut the recording off.
  const recording = { ...idle, error: "Stop the recording first, then install the update." };
  if (isRecording()) return store.set(recording);
  let total = 0;
  let received = 0;
  store.set({ ...idle, phase: "downloading" });
  try {
    await update.download((event) => {
      if (event.event === "Started") total = event.data.contentLength ?? 0;
      else if (event.event === "Progress") {
        received += event.data.chunkLength;
        if (total) store.set({ ...idle, phase: "downloading", percent: Math.round((received / total) * 100) });
      }
    });
    // Auto-record may have started one during the download.
    if (isRecording()) return store.set(recording);
    store.set({ ...idle, phase: "installing" });
    // On Windows the installer closes d-scribe and starts it again.
    await update.install();
    // On Linux the new version is only put in place.
    await invoke("restart_app");
  } catch (e) {
    store.set({ ...idle, error: `Update failed: ${e}` });
  }
}

function handle(request: Request) {
  if (request === "check") runCheck(false);
  else if (request === "install") install();
}

export function requestUpdate(request: "check" | "install") {
  if (isMainWindow()) handle(request);
  else emitTo("main", "update-request", request).catch((e) => console.error("Could not reach the main window:", e));
}

/** Main window: checks now and then, answers the settings window, and sends it every change. */
export function hostUpdates() {
  const send = () => {
    emit("update-state", store.get()).catch(() => {});
  };
  const offStore = store.subscribe(send);
  const off = listen<Request>("update-request", ({ payload }) => (payload === "state" ? send() : handle(payload)));
  runCheck(true);
  const timer = setInterval(() => runCheck(true), CHECK_EVERY);
  return () => {
    offStore();
    clearInterval(timer);
    off.then((f) => f());
  };
}

/** Settings window: follows the main window's state. */
export function useMirroredUpdate(): UpdateState {
  useEffect(() => {
    // Where both screens share one page (tests), the state is already the main window's.
    if (isMainWindow()) return;
    const off = listen<UpdateState>("update-state", ({ payload }) => store.set(payload));
    off.then(() => emitTo("main", "update-request", "state")).catch(() => {});
    return () => {
      off.then((f) => f());
    };
  }, []);
  return useUpdate();
}
