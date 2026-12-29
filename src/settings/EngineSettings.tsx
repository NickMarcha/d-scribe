import { Fragment, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { setSetting, useSetting } from "../settingsStore";
import { openPath } from "@tauri-apps/plugin-opener";
import { useTasks } from "../tasks";
import {
  clearDownloadError,
  downloadEngine,
  ENGINE_LABELS,
  refreshEngineStatus,
  useDownloadErrors,
  useEngineStatus,
  type EngineKind as Kind,
} from "../installed";

type Download = Exclude<Kind, "system">;

const ENGINES: { kind: Download; label: string; size: string; linuxSize?: string }[] = [
  { kind: "cuda", label: ENGINE_LABELS.cuda, size: "700 MB" },
  { kind: "vulkan", label: ENGINE_LABELS.vulkan, size: "17 MB", linuxSize: "20 MB" },
  { kind: "cpu", label: ENGINE_LABELS.cpu, size: "9 MB", linuxSize: "10 MB" },
];

const labelOf = (kind: Kind) => ENGINE_LABELS[kind];

interface GpuDevice {
  /** The name, plus " #2" etc. when several cards share it. This is what gets saved. */
  id: string;
  name: string;
  integrated: boolean;
}

/** Which graphics card a GPU engine runs on. Saved by id as "gpu_device_<kind>"; empty means the engine's default (the first one). */
function GpuChoice({ kind }: { kind: "system" | "cuda" | "vulkan" }) {
  const [devices, setDevices] = useState<GpuDevice[] | null>(null);
  const [error, setError] = useState("");
  const key = `gpu_device_${kind}`;
  const choice = useSetting<string>(key) ?? "";

  useEffect(() => {
    invoke<GpuDevice[]>("gpu_devices_command", { kind }).then(setDevices).catch((e) => setError(String(e)));
  }, [kind]);

  const choose = (value: string) => setSetting(key, value);

  if (error) return <span className="field-hint" style={{ color: "var(--danger)" }}>Could not list graphics cards: {error}</span>;
  // Nothing to choose with one card (or none, when the engine falls back to CPU).
  if (!devices || (devices.length < 2 && choice === "")) return null;
  const label = (d: GpuDevice) => (d.integrated ? `${d.id} (built-in graphics)` : d.id);

  return (
    <div style={{ marginTop: "0.5rem" }}>
      <label htmlFor="gpu-choice">Graphics card</label>
      <select id="gpu-choice" value={choice} onChange={(e) => choose(e.target.value)}>
        <option value="">Default ({devices[0] ? label(devices[0]) : "none found"})</option>
        {choice !== "" && !devices.some((d) => d.id === choice) && <option value={choice}>{choice} (not found)</option>}
        {devices.map((d) => (
          <option key={d.id} value={d.id}>
            {label(d)}
          </option>
        ))}
      </select>
      <span className="field-hint">
        Built-in graphics is slower than a separate card but leaves it free for games and uses less power. It
        applies to the next transcription or recording.
      </span>
    </div>
  );
}

/** Downloads whisper.cpp engines and picks which one transcribes. Saved as "engine" in settings.json. */
export function EngineSettings() {
  const engine = useEngineStatus();
  const choice = useSetting<string>("engine") || "auto";
  const tasks = useTasks();
  const downloading = ENGINES.find((e) => tasks.some((t) => t.id === `engine:${e.kind}`))?.kind ?? null;
  const downloadErrors = useDownloadErrors();
  const [error, setError] = useState("");

  function refresh() {
    refreshEngineStatus().catch((e) => setError(String(e)));
    // The main window shows which engine will run too.
    emit("installed-changed", { what: "engines" }).catch(() => {});
  }

  useEffect(() => {
    // Engines can also change outside this screen (the CPU engine downloads on first transcribe).
    refreshEngineStatus().catch((e) => setError(String(e)));
  }, []);

  async function choose(value: string) {
    await setSetting("engine", value);
    refresh();
  }

  async function download(kind: Download) {
    setError("");
    // A failure is kept in useDownloadErrors and shown below, even if you left meanwhile.
    await downloadEngine(kind, labelOf(kind)).catch(() => {});
  }

  async function remove(kind: Download) {
    try {
      await invoke("remove_engine_command", { kind });
      if (choice === kind) await choose("auto");
    } catch (e) {
      setError(`Could not remove: ${e}`);
    }
    refresh();
  }

  if (!engine) return null;
  const hasDriver = (kind: Download) => (kind === "cuda" ? engine.nvidia : kind === "vulkan" ? engine.vulkanDriver : true);
  const offered = ENGINES.filter((e) => engine.available.includes(e.kind));
  const gpuEngines = offered.filter((e) => e.kind !== "cpu");
  const noDriver = gpuEngines.filter((e) => !hasDriver(e.kind));
  const outdated = (kind: Kind) => engine.outdated.includes(kind);
  // Nothing to download for this system: the only engine is an installed whisper.cpp.
  const systemOnly = engine.systemSupported && offered.length === 0;

  return (
    <div className="form-group">
      <label htmlFor="engine-choice">Transcription engine</label>
      <select id="engine-choice" value={choice} onChange={(e) => choose(e.target.value)}>
        <option value="auto">Automatic (fastest installed)</option>
        {engine.systemSupported && (
          <option value="system" disabled={!engine.system && choice !== "system"}>
            {ENGINE_LABELS.system}
            {engine.system ? "" : " (not found)"}
          </option>
        )}
        {offered.map((e) => (
          <option key={e.kind} value={e.kind} disabled={!engine[e.kind] && !outdated(e.kind) && choice !== e.kind}>
            {e.label}
            {engine[e.kind] ? "" : outdated(e.kind) ? " (needs an update)" : " (not installed)"}
          </option>
        ))}
      </select>
      <span className="field-hint">
        {engine.active === "system"
          ? `In use: whisper.cpp installed in ${engine.systemDir}.`
          : engine.active && outdated(engine.active)
            ? `The ${labelOf(engine.active)} engine needs an update for this version of d-scribe. Transcriptions wait until it's downloaded.`
          : engine.active
            ? `In use: ${labelOf(engine.active)}.`
            : choice === "system" || systemOnly
              ? "No whisper.cpp found."
              : choice === "auto"
                ? "In use: none yet. The CPU engine downloads by itself the first time you transcribe."
                : `The ${labelOf(choice as Kind)} engine is not installed. Download it below or pick another engine.`}{" "}
        {systemOnly ? (
          <>
            To transcribe on this computer, install whisper.cpp with your package manager. d-scribe finds it without a
            restart.
          </>
        ) : engine.systemSupported ? (
          <>
            On a graphics card, transcribing is about 10 times faster with large models: the Vulkan engine runs on
            AMD, Intel and NVIDIA. If an engine gives errors or wrong text, pick CPU here. d-scribe also uses
            whisper.cpp from your package manager, on Arch <code>whisper-cpp</code> with <code>ggml-vulkan</code> or{" "}
            <code>ggml-cuda</code>.
          </>
        ) : (
          <>
            On a graphics card, transcribing is about 10 times faster with large models. Use the NVIDIA engine on an
            NVIDIA card and the Vulkan engine on AMD or Intel graphics. If an engine gives errors or wrong text, pick
            CPU here.
          </>
        )}
      </span>
      {(engine.active === "system" || engine.active === "cuda" || engine.active === "vulkan") && !outdated(engine.active) && (
        <GpuChoice key={engine.active} kind={engine.active} />
      )}
      {!systemOnly && <div className="button-row" style={{ marginTop: "0.5rem" }}>
        {offered.map((e) => (
          <Fragment key={e.kind}>
            {!engine[e.kind] && (
              <button type="button" onClick={() => download(e.kind)} disabled={downloading != null || !hasDriver(e.kind)}>
                {downloading === e.kind
                  ? `Downloading ${e.label} engine...`
                  : `${outdated(e.kind) ? "Update" : "Download"} ${e.label} engine (${(engine.systemSupported && e.linuxSize) || e.size})`}
              </button>
            )}
            {(engine[e.kind] || outdated(e.kind)) && (
              <button type="button" onClick={() => remove(e.kind)} disabled={downloading != null}>
                Remove {e.label} engine
              </button>
            )}
          </Fragment>
        ))}
        <button
          type="button"
          onClick={() =>
            invoke<string>("get_engines_dir")
              .then((dir) => openPath(dir))
              .catch((e) => setError(`Could not open the folder: ${e}`))
          }
        >
          Open engines folder
        </button>
      </div>}
      {noDriver.length > 0 && (
        <span className="field-hint">
          {noDriver.length === gpuEngines.length && gpuEngines.length > 1
            ? "No graphics driver with GPU support found, so only the CPU engine is available."
            : noDriver
                .map((e) => (e.kind === "cuda" ? "NVIDIA" : "Vulkan"))
                .map((name) => `No ${name} driver found, so the ${name} engine is not available.`)
                .join(" ")}
        </span>
      )}
      {ENGINES.filter((e) => downloadErrors[`engine:${e.kind}`]).map((e) => (
        <span key={e.kind} className="field-hint" style={{ color: "var(--danger)" }}>
          Downloading the {e.label} engine failed: {downloadErrors[`engine:${e.kind}`]}{" "}
          <button type="button" className="link-button" onClick={() => clearDownloadError(`engine:${e.kind}`)}>
            Dismiss
          </button>
        </span>
      ))}
      {error && <span className="field-hint" style={{ color: "var(--danger)" }}>{error}</span>}
    </div>
  );
}
