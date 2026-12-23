import { useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";

/** A long-running job shown in the bar at the bottom of the window. */
export interface Task {
  id: string;
  label: string;
  done: number;
  /** null until known: the bar shows as indeterminate. */
  total: number | null;
  unit: "items" | "bytes";
  /** When the total became known, and how far along it was then. Used for the time left. */
  started?: { at: number; done: number };
  /** The recording being transcribed, for the Cancel button. */
  cancelPath?: string;
}

/** Maps a backend progress event to an update of the task. Return null to ignore the event. */
export interface TaskListener {
  event: string;
  map: (payload: any) => Partial<Omit<Task, "id">> | null;
}

let tasks: Task[] = [];
const subscribers = new Set<() => void>();

function emit() {
  subscribers.forEach((fn) => fn());
}

/** Changes a running task; nothing happens when there is none with this id. */
export function updateTask(id: string, changes: Partial<Task>) {
  tasks = tasks.map((t) => {
    if (t.id !== id) return t;
    const next = { ...t, ...changes };
    // Restart the clock when the work being measured changes (e.g. engine download, then segments).
    if (next.total != null && (next.total !== t.total || next.unit !== t.unit)) {
      next.started = { at: Date.now(), done: next.done };
    }
    return next;
  });
  emit();
}

/** Shows a task that ends with `endTask`. `runTask` does both around a promise. */
export function startTask(id: string, label: string) {
  tasks = [...tasks.filter((t) => t.id !== id), { id, label, done: 0, total: null, unit: "items" }];
  emit();
}

export function endTask(id: string) {
  if (!tasks.some((t) => t.id === id)) return;
  tasks = tasks.filter((t) => t.id !== id);
  emit();
}

/** Estimated milliseconds left, from the average rate so far. Null until there's enough to go on. */
export function timeLeftMs(t: Task, now = Date.now()): number | null {
  if (!t.total || !t.started || t.done >= t.total) return null;
  const elapsed = now - t.started.at;
  const progressed = t.done - t.started.done;
  if (elapsed < 3000 || progressed <= 0) return null;
  return (elapsed / progressed) * (t.total - t.done);
}

/**
 * Runs `fn` as a task with a progress bar. State lives outside React, so progress keeps
 * showing when the component that started the task is unmounted (e.g. leaving Settings).
 */
export async function runTask<T>(
  id: string,
  label: string,
  listeners: TaskListener[],
  fn: () => Promise<T>,
): Promise<T> {
  startTask(id, label);
  const unlisteners = listeners.map((l) =>
    listen(l.event, (e) => {
      const changes = l.map(e.payload);
      if (changes) updateTask(id, changes);
    }),
  );
  try {
    return await fn();
  } finally {
    unlisteners.forEach((u) => u.then((off) => off()));
    endTask(id);
  }
}

/** Progress events carrying `bytesDownloaded` / `totalBytes`. */
export function bytesProgress(payload: { bytesDownloaded: number; totalBytes: number | null }) {
  return { done: payload.bytesDownloaded, total: payload.totalBytes ?? null, unit: "bytes" as const };
}

/**
 * The settings window shows the main window's tasks: the main window runs every job and sends
 * its list (see `installed.ts`). This replaces the list in the settings window.
 */
export function mirrorTasks(list: Task[]) {
  tasks = list;
  emit();
}

export function currentTasks(): Task[] {
  return tasks;
}

export function subscribe(fn: () => void) {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}

export function useTasks(): Task[] {
  return useSyncExternalStore(subscribe, () => tasks);
}
