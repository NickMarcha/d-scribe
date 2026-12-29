import { invoke } from "@tauri-apps/api/core";

/** Opens a folder, file or web address in the system's own program (`outside.rs`). */
export function openOutside(target: string) {
  return invoke<void>("open_outside", { target });
}
