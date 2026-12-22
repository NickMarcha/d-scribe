import { useEffect, useState } from "react";
import { Blocked } from "./Blocked";
import type { Blocker } from "../blockers";
import { useLanguage } from "../language";
import { startRecording, stopRecording, useRecorder } from "../recorder";
import { openTab } from "../workspace/store";
import { formatMs } from "./transcriptOps";

/** Top of the sidebar: the Start button, or the recording in progress with its time and Stop. */
export function RecorderCard() {
  const rec = useRecorder();
  const { slots, selected, choose } = useLanguage();
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const now = useNow(rec.recording);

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
          Start recording
        </button>
      </div>
      {blocker && <Blocked blocker={blocker} onClose={() => setBlocker(null)} />}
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
