import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Blocked } from "./Blocked";
import type { Blocker } from "../blockers";
import { useLanguage } from "../language";
import { openSettings } from "../navigation";
import { resolveName, usePeople } from "../people";
import { startRecording, stopRecording, useRecorder } from "../recorder";
import { callsLabel, type RuleItem } from "../rules";
import { openTab } from "../workspace/store";
import { formatMs } from "./transcriptOps";

/** Top of the sidebar: the Start button, or the recording in progress with its time and Stop. */
export function RecorderCard() {
  const rec = useRecorder();
  const { slots, selected, choose } = useLanguage();
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const now = useNow(rec.recording);
  const skipped = useSkipped();

  async function start() {
    setBlocker(null);
    const why = await startRecording();
    if (why) setBlocker(why);
    else openTab({ kind: "live" });
  }

  if (rec.recording) {
    return (
      <div className="recorder-card recorder-card--on">
        <button type="button" className="recorder-card-open" onClick={() => openTab({ kind: "live" })} title="Show the recording">
          <span className="recording-indicator" aria-hidden="true">
            ●
          </span>{" "}
          Recording <span className="recorder-card-time">{formatMs(now - rec.startedAt)}</span>
          {rec.micSilenced && (
            <span className="recorder-card-time" title="You're muted in Discord, so your microphone isn't being recorded">
              mic off
            </span>
          )}
        </button>
        <button type="button" className="stop-btn" onClick={stopRecording}>
          Stop
        </button>
      </div>
    );
  }
  return (
    <div className="recorder-card">
      <div className="recorder-card-row">
        <select value={selected?.id ?? ""} onChange={(e) => choose(e.target.value)} aria-label="Language" title="Language to transcribe in">
          {slots.map((slot) => (
            <option key={slot.id} value={slot.id}>
              {slot.label}
            </option>
          ))}
        </select>
        <button type="button" className="primary" onClick={start}>
          {skipped ? "Record anyway" : "Start recording"}
        </button>
      </div>
      {skipped && <SkippedNotice item={skipped.item} />}
      {blocker && <Blocked blocker={blocker} onClose={() => setBlocker(null)} />}
    </div>
  );
}

/** The backend's `auto_record::Skipped`: the exception, or null when the call isn't on an "only these" list. */
interface Skipped {
  item: RuleItem | null;
}

/** Why auto-record leaves out the call you're in, if its rules do. */
function useSkipped() {
  const [skipped, setSkipped] = useState<Skipped | null>(null);
  useEffect(() => {
    const unlisten = listen<Skipped | null>("auto-record-skipped", (e) => setSkipped(e.payload));
    unlisten
      .then(() => invoke<Skipped | null>("auto_record_skipped"))
      .then(setSkipped)
      .catch((e) => console.error("Could not read why auto-record is waiting:", e));
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);
  return skipped;
}

function SkippedNotice({ item }: { item: RuleItem | null }) {
  const people = usePeople();
  const named = item?.kind === "person" && people[item.id] ? { ...item, name: resolveName(item.id, null, people) } : item;
  return (
    <div className="field-hint" role="status">
      Not recording: {named ? `your auto-record list leaves out ${callsLabel(named)}` : "this call isn't on your auto-record list"}.{" "}
      <button type="button" className="link-button" onClick={() => openSettings("recording")}>
        Change
      </button>
    </div>
  );
}

/** Date.now(), updated every second while `on`. */
function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}
