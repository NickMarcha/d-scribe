import { invoke } from "@tauri-apps/api/core";
import { setStatus } from "./status";

/** Pages of the settings window. */
export type SettingsSection = "recording" | "audio" | "discord" | "models" | "languages" | "ai" | "about";

/** Shows the settings window at `section` (from the Settings button, a shortcut or a "go fix it" button). */
export function openSettings(section?: SettingsSection) {
  invoke("open_settings_window", { section: section ?? null }).catch((e) => setStatus(`Could not open Settings: ${e}`));
}

/** The settings page that fixes a blocker, by its code. */
export function sectionForBlocker(code: string): SettingsSection | undefined {
  switch (code) {
    case "no-model":
      return "languages";
    case "model-missing":
    case "remote-source":
    case "engine":
    case "no-engine":
      return "models";
    case "discord":
      return "discord";
    default:
      return undefined;
  }
}
