import { useEffect, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { setSetting, useSetting } from "../settingsStore";

interface AudioDevice {
  id: string;
  name: string;
}

interface AudioDevices {
  inputs: AudioDevice[];
  outputs: AudioDevice[];
  default_input: string | null;
  default_output: string | null;
}

type TestState =
  | { step: "idle" }
  /** `level` is what it hears right now. */
  | { step: "listening"; level: number }
  /** `level` is the loudest it heard. */
  | { step: "done"; level: number }
  | { step: "failed"; error: string };

/** Under this, a source counts as silent. */
const HEARD = 0.01;

/** Picks the microphone and the source for the other participants. Saves on change. */
export function AudioSettings() {
  const [devices, setDevices] = useState<AudioDevices | null>(null);
  const micId = useSetting<string>("mic_device_id") ?? "";
  const othersId = useSetting<string>("others_device_id") ?? "";
  const [error, setError] = useState("");

  async function refresh() {
    try {
      setDevices(await invoke<AudioDevices>("list_audio_devices_command"));
    } catch (e) {
      setError(String(e));
    }
  }

  useEffect(() => {
    refresh();
  }, []);

  if (!devices) return error ? <p className="field-hint">{error}</p> : null;
  const missing = (id: string, list: AudioDevice[]) => id !== "" && !list.some((d) => d.id === id);

  return (
    <>
      <div className="form-group">
        <label htmlFor="mic-device">Your microphone</label>
        <div className="device-row">
          <select
            id="mic-device"
            value={micId}
            onChange={(e) => {
              setSetting("mic_device_id", e.target.value);
            }}
          >
            <option value="">System default ({devices.default_input ?? "none"})</option>
            {missing(micId, devices.inputs) && <option value={micId}>Not connected</option>}
            {devices.inputs.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          <LevelTest mic deviceId={micId} />
        </div>
        <span className="field-hint">
          Pick the same microphone you use in Discord. Click Test and say something: the bar moves while d-scribe hears you.
        </span>
      </div>
      <div className="form-group">
        <label htmlFor="others-device">Other people in the call</label>
        <div className="device-row">
          <select
            id="others-device"
            value={othersId}
            onChange={(e) => {
              setSetting("others_device_id", e.target.value);
            }}
          >
            <option value="">Discord app (recommended)</option>
            {missing(othersId, devices.outputs) && <option value={othersId}>Not connected</option>}
            {devices.outputs.map((d) => (
              <option key={d.id} value={d.id}>
                Everything played on {d.name}
              </option>
            ))}
          </select>
          <LevelTest mic={false} deviceId={othersId} />
        </div>
        <span className="field-hint">
          Discord app records only Discord, whatever speakers or headset it plays to, and picks it up again if
          Discord restarts during a call. Choose an output device only if you use Discord in a browser: then
          everything played on that device is recorded, including music and games.
        </span>
      </div>
      <button type="button" className="link-button" onClick={refresh}>
        Refresh device list
      </button>
    </>
  );
}

/** Listens for a few seconds with a bar that follows the sound, then says whether it heard anything. */
function LevelTest({ mic, deviceId }: { mic: boolean; deviceId: string }) {
  const [state, setState] = useState<TestState>({ step: "idle" });
  // The result is about the device it was tested on.
  useEffect(() => setState({ step: "idle" }), [deviceId]);

  async function run() {
    setState({ step: "listening", level: 0 });
    const onLevel = new Channel<number>();
    onLevel.onmessage = (level) => setState((s) => (s.step === "listening" ? { step: "listening", level } : s));
    try {
      const level = await invoke<number>("measure_audio_level_command", { mic, deviceId: deviceId || null, onLevel });
      setState({ step: "done", level });
    } catch (e) {
      setState({ step: "failed", error: String(e) });
    }
  }

  return (
    <div className="level-test">
      <button type="button" onClick={run} disabled={state.step === "listening"}>
        {state.step === "listening" ? "Listening..." : state.step === "idle" ? "Test" : "Test again"}
      </button>
      {state.step === "listening" && (
        <>
          <span className="level-track">
            <span className="level-fill" style={{ width: `${barWidth(state.level)}%` }} />
          </span>
          <span>{mic ? "Say something" : "Have someone talk in Discord"}</span>
        </>
      )}
      {state.step === "done" &&
        (state.level >= HEARD ? (
          <span className="level-ok">{mic ? "Works, d-scribe can hear you." : "Works, d-scribe can hear this."}</span>
        ) : (
          <span className="level-error">
            {mic ? "Heard nothing. Check that this is the right microphone and that it isn't muted." : "Heard nothing. Try again while someone is talking."}
          </span>
        ))}
      {state.step === "failed" && <span className="level-error">{state.error}</span>}
    </div>
  );
}

/** Loudness is heard on a log scale: -60 dB is empty and 0 dB full, so normal talking fills most of the bar. */
function barWidth(level: number) {
  if (level <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round(((20 * Math.log10(level) + 60) / 60) * 100)));
}
