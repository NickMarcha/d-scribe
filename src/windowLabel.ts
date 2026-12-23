import { getCurrentWindow } from "@tauri-apps/api/window";

/** "main" or "settings". Both windows load the same bundle; this says which one this is. */
export function windowLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return "main";
  }
}

export const isMainWindow = () => windowLabel() === "main";
