import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "@tauri-apps/plugin-opener";
import { enable as enableAutostart, disable as disableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import { setAutoRecord, setAutoTranscribe, useAutoRecord, useAutoTranscribe } from "../automation";
import { setStatus } from "../status";
import { setSetting, useSetting } from "../settingsStore";
import { NumberSetting } from "./fields";
import { RuleEditor } from "./RuleEditor";

/** Segments, how long unsaved recordings are kept, the folder, and what happens on its own. */
export function RecordingSettings() {
  const autoRecord = useAutoRecord();
  const transcribeWhileRecording = useAutoTranscribe();
  const transcribeAfter = useSetting<boolean>("transcribe_after_recording") ?? false;
  const silenceWhenMuted = useSetting<boolean>("silence_mic_when_muted") ?? true;
  const [startAtLogin, setStartAtLogin] = useState(false);
  const [recordingsDir, setRecordingsDir] = useState("");

  useEffect(() => {
    isAutostartEnabled().then(setStartAtLogin).catch(() => setStartAtLogin(false));
    invoke<string>("get_recordings_dir").then(setRecordingsDir).catch(() => setRecordingsDir(""));
  }, []);

  return (
    <>
      <div className="form-group">
        <label className="switch">
          <input type="checkbox" role="switch" checked={autoRecord} onChange={(e) => setAutoRecord(e.target.checked)} />
          Record automatically
        </label>
        <span className="field-hint">
          Starts recording when you are in a voice channel or call with at least one other person. Stops when you
          leave or are alone for a minute. Needs Discord connected.
        </span>
        <RuleEditor settingKey="auto_record_rules" label="Calls to record" />
      </div>
      <div className="form-group">
        <label className="switch">
          <input type="checkbox" role="switch" checked={transcribeWhileRecording} onChange={(e) => setAutoTranscribe(e.target.checked)} />
          Transcribe while recording
        </label>
        <span className="field-hint">
          Turns on transcription when a recording starts, also an automatic one. You can turn it off or on during
          the call. It keeps the graphics card or processor busy for the whole call.
        </span>
        <label className="switch" style={{ marginTop: "0.75rem" }}>
          <input
            type="checkbox"
            role="switch"
            checked={transcribeAfter}
            onChange={(e) => setSetting("transcribe_after_recording", e.target.checked).catch((err) => setStatus(`Could not save: ${err}`))}
          />
          Transcribe after recording
        </label>
        <span className="field-hint">
          Transcribes each recording when it stops, with your language&apos;s regular model. Recordings wait in line
          and are done one at a time, also after a restart.
        </span>
        <RuleEditor settingKey="auto_transcribe_rules" label="Calls to transcribe" />
      </div>
      <div className="form-group">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={silenceWhenMuted}
            onChange={(e) => setSetting("silence_mic_when_muted", e.target.checked).catch((err) => setStatus(`Could not save: ${err}`))}
          />
          Don&apos;t record my microphone while I&apos;m muted
        </label>
        <span className="field-hint">
          While you are muted or deafened in Discord, your track is recorded as silence, so what you say to the room
          stays out of the recording. Takes effect from the next recording.
        </span>
      </div>
      <div className="form-group">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={startAtLogin}
            onChange={async (e) => {
              const on = e.target.checked;
              try {
                await (on ? enableAutostart() : disableAutostart());
                setStartAtLogin(on);
              } catch (err) {
                setStatus(`Could not change start at login: ${err}`);
              }
            }}
          />
          Start at login
        </label>
        <span className="field-hint">
          Starts d-scribe in the tray when you log in, so automatic recording works without opening it. Closing the
          window also keeps d-scribe in the tray; use Quit in the tray menu to stop it.
        </span>
      </div>

      <h3 className="settings-subsection">Keeping recordings</h3>
      <div className="form-group">
        <label htmlFor="recent-retention">Delete the audio of unsaved recordings after (days)</label>
        <NumberSetting id="recent-retention" settingKey="recent_retention_days" fallback={10} min={1} max={365} />
        <span className="field-hint">
          The transcript stays. A recording without one is deleted completely. Default is 10.
        </span>
      </div>
      <div className="form-group">
        <label htmlFor="text-retention">Delete transcripts of unsaved recordings after (days)</label>
        <NumberSetting id="text-retention" settingKey="recent_text_retention_days" fallback={0} min={0} max={3650} />
        <span className="field-hint">
          Counted from the call. 0 keeps them until you delete them, so you can still search old calls. Default is 0.
        </span>
      </div>
      <div className="form-group">
        <label htmlFor="recent-max-gb">Space for unsaved recordings (GB)</label>
        <NumberSetting id="recent-max-gb" settingKey="recent_max_gb" fallback={20} min={0} step={1} parse={parseFloat} />
        <span className="field-hint">
          When unsaved recordings use more than this, the oldest audio is deleted first. An hour of call is about 230 MB. 0
          means no limit. Default is 20.
        </span>
      </div>
      <div className="form-group">
        <label>Recordings folder</label>
        <div className="button-row" style={{ marginTop: 0 }}>
          <code>{recordingsDir}</code>
          {recordingsDir && (
            <button type="button" onClick={() => openPath(recordingsDir).catch((e) => setStatus(`Failed to open folder: ${e}`))}>
              Open folder
            </button>
          )}
        </div>
        <span className="field-hint">
          Each call gets its own folder, named by start time and place (for example "2026-10-12 14.32 Call with
          Haaroon"), holding recording.json (transcript and notes), others.wav and you.wav.
        </span>
      </div>

      <h3 className="settings-subsection">Turns</h3>
      <div className="form-group">
        <label htmlFor="segment-buffer">Segment merge buffer (ms)</label>
        <NumberSetting id="segment-buffer" settingKey="segment_merge_buffer_ms" fallback={1000} min={100} max={5000} step={100} />
        <span className="field-hint">Pauses shorter than this stay in the same segment. Default is 1000 ms.</span>
      </div>
    </>
  );
}
