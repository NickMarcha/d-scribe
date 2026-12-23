import { ask } from "@tauri-apps/plugin-dialog";
import { setSetting, useSetting } from "./settingsStore";

/**
 * The two global switches, Auto-record and Auto-transcribe: in the top bar and in Settings,
 * both reading and writing the same settings.
 */
export function useAutoRecord() {
  return useSetting<boolean>("auto_record") ?? false;
}

export function useAutoTranscribe() {
  return useSetting<boolean>("transcribe_while_recording") ?? false;
}

/** Turning auto-record on asks first, with a short note about recording rules. */
export async function setAutoRecord(on: boolean) {
  if (
    on &&
    !(await ask(
      "d-scribe will record every call you join with someone else, without asking each time.\n\n" +
        "Rules for recording calls differ between countries. Check what applies where you and the " +
        "people you talk to live, and let them know you record, for example for meeting notes.",
      { title: "Record calls automatically?", kind: "warning", okLabel: "Turn on", cancelLabel: "Cancel" },
    ))
  )
    return;
  await setSetting("auto_record", on);
}

export async function setAutoTranscribe(on: boolean) {
  await setSetting("transcribe_while_recording", on);
}
