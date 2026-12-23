import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "@tauri-apps/plugin-opener";
import { EngineSettings } from "./EngineSettings";
import { useTasks } from "../tasks";
import { clearDownloadError, downloadModel, useDownloadErrors } from "../installed";
import { setStatus } from "../status";
import { WHISPER_MODELS, sizeNote, useModels, type RegistryModel, type RemoteSource } from "./models";

/** Engines, Whisper models on this machine, and remote sources with their models. */
export function ModelSettings() {
  const m = useModels();
  const { registry, sources, slots, installedNames } = m;
  const downloadErrors = useDownloadErrors();
  const tasks = useTasks();
  const downloadingModel = tasks.find((t) => t.id.startsWith("model:"))?.id.slice("model:".length) ?? null;
  const [modelsDir, setModelsDir] = useState<string | null>(null);

  const [addIntegratedModel, setAddIntegratedModel] = useState("");
  const [addRemoteSourceId, setAddRemoteSourceId] = useState("");
  const [addRemoteModel, setAddRemoteModel] = useState("");
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);

  useEffect(() => {
    invoke<string>("get_models_dir").then(setModelsDir).catch(() => setModelsDir(null));
  }, []);

  const integratedNotInRegistry = WHISPER_MODELS.filter((id) => !registry.some((r) => r.id === id));
  const allIntegratedAdded = integratedNotInRegistry.length === 0;
  const integratedChoice = integratedNotInRegistry.includes(addIntegratedModel) ? addIntegratedModel : integratedNotInRegistry[0] ?? "";
  const sourceChoice = sources.some((s) => s.id === addRemoteSourceId) ? addRemoteSourceId : sources[0]?.id ?? "";

  /** Drops models from the list and points languages that used them at another model. */
  function removeModels(keep: RegistryModel[], removedIds: (id: string) => boolean, nextSources = sources) {
    m.setRegistry(keep);
    const firstReady = keep.find((r) =>
      r.type === "integrated" ? installedNames.includes(r.id) : nextSources.some((s) => s.id === r.sourceId && s.host.trim()),
    )?.id;
    const fallback = firstReady || keep[0]?.id || "";
    m.setSlots(
      slots.map((slot) => ({
        ...slot,
        liveModel: slot.liveModel && removedIds(slot.liveModel) ? "" : slot.liveModel,
        regularModel: removedIds(slot.regularModel) ? fallback : slot.regularModel,
      })),
    );
  }

  function addModel(model: RegistryModel) {
    if (registry.some((r) => r.id === model.id)) return;
    m.setRegistry([...registry, model]);
  }

  async function download(name: string) {
    // A failure is kept in useDownloadErrors and shown under the list, even if you left meanwhile.
    await downloadModel(name).catch(() => {});
  }

  function updateSource(id: string, changes: Partial<RemoteSource>) {
    m.setSources(sources.map((s) => (s.id === id ? { ...s, ...changes } : s)));
  }

  function removeSource(id: string) {
    const remaining = sources.filter((s) => s.id !== id);
    m.setSources(remaining);
    removeModels(
      registry.filter((r) => r.sourceId !== id),
      (modelId) => modelId.startsWith(`${id}:`),
      remaining,
    );
  }

  async function fetchRemoteModels() {
    const source = sources.find((s) => s.id === sourceChoice);
    if (!source?.host.trim()) {
      setStatus("Select a source with a host URL first.");
      return;
    }
    setFetchingModels(true);
    setStatus("Fetching models...");
    try {
      const models = await invoke<string[]>("list_remote_models_command", {
        host: source.host.trim(),
        modelsPath: source.modelsPath?.trim() || null,
        apiKey: source.apiKey?.trim() || null,
      });
      setFetchedModels(models);
      setStatus(models.length > 0 ? `Found ${models.length} models.` : "The source returned no models.");
    } catch {
      setFetchedModels([]);
      setStatus("Could not fetch models. Type the model name instead.");
    } finally {
      setFetchingModels(false);
    }
  }

  return (
    <>
      <EngineSettings />

      <h3 className="settings-subsection">Models</h3>
      <p className="field-hint">Integrated models run Whisper on this machine. Remote models call one of the sources below.</p>
      <div className="model-registry-list">
        {registry.map((r) => (
          <div key={r.id} className="model-registry-item">
            <span className="model-registry-id">{m.label(r)}</span>
            <span className={`model-registry-badge model-registry-badge--${r.type}`}>{r.type === "integrated" ? "Integrated" : "Remote"}</span>
            {r.type === "integrated" && (
              <span className="model-registry-status">
                {installedNames.includes(r.id) ? (
                  <span className="model-status-installed">Installed</span>
                ) : (
                  <>
                    <span className="model-status-missing">Not installed</span>
                    <button type="button" className="model-download-btn" onClick={() => download(r.id)} disabled={downloadingModel !== null}>
                      {downloadingModel === r.id ? "Downloading..." : `Download${sizeNote(r.id)}`}
                    </button>
                  </>
                )}
              </span>
            )}
            {r.type === "remote" && <span className="model-registry-status model-status-remote">Available</span>}
            <button
              type="button"
              className="model-remove-btn"
              onClick={() => removeModels(registry.filter((x) => x.id !== r.id), (id) => id === r.id)}
              title="Remove from list"
            >
              Remove
            </button>
          </div>
        ))}
      </div>
      {Object.entries(downloadErrors)
        .filter(([id]) => id.startsWith("model:"))
        .map(([id, message]) => (
          <p key={id} className="field-hint" style={{ color: "var(--danger)" }}>
            Downloading {id.slice("model:".length)} failed: {message}{" "}
            <button type="button" className="link-button" onClick={() => clearDownloadError(id)}>
              Dismiss
            </button>
          </p>
        ))}
      <div className="model-add-area">
        <div className="model-add-row">
          <label>Add Whisper model</label>
          <select value={integratedChoice} onChange={(e) => setAddIntegratedModel(e.target.value)}>
            {integratedNotInRegistry.map((id) => (
              <option key={id} value={id}>
                {id + sizeNote(id)}
              </option>
            ))}
            {allIntegratedAdded && <option value="">All added</option>}
          </select>
          <button
            type="button"
            onClick={() => {
              addModel({ id: integratedChoice, type: "integrated" });
              download(integratedChoice);
            }}
            disabled={downloadingModel !== null || allIntegratedAdded}
          >
            Download and add
          </button>
          {allIntegratedAdded && <span className="field-hint">All Whisper models are already in your list.</span>}
        </div>
        <div className="model-add-row">
          <label>Add remote model</label>
          <select value={sourceChoice} onChange={(e) => setAddRemoteSourceId(e.target.value)} disabled={sources.length === 0}>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name || s.id}
              </option>
            ))}
            {sources.length === 0 && <option value="">Add a source first</option>}
          </select>
          <button type="button" onClick={fetchRemoteModels} disabled={fetchingModels || sources.length === 0}>
            {fetchingModels ? "Fetching..." : "Fetch models"}
          </button>
          <input
            type="text"
            list="models-datalist"
            value={addRemoteModel}
            onChange={(e) => setAddRemoteModel(e.target.value)}
            placeholder="Model name, e.g. whisper-1"
            className="model-input"
          />
          <datalist id="models-datalist">
            {fetchedModels.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
          <button
            type="button"
            onClick={() => {
              const modelName = addRemoteModel.trim();
              addModel({ id: `${sourceChoice}:${modelName}`, type: "remote", sourceId: sourceChoice, modelName });
              setAddRemoteModel("");
            }}
            disabled={!addRemoteModel.trim() || !sourceChoice || registry.some((r) => r.id === `${sourceChoice}:${addRemoteModel.trim()}`)}
          >
            Add
          </button>
        </div>
      </div>
      <div className="form-group">
        <label>Models folder</label>
        <div className="button-row" style={{ marginTop: 0 }}>
          {modelsDir && <code>{modelsDir}</code>}
          <button
            type="button"
            onClick={() => (modelsDir ? openPath(modelsDir) : Promise.reject("unknown")).catch((e) => setStatus(`Failed to open folder: ${e}`))}
          >
            Open models folder
          </button>
        </div>
        <span className="field-hint">Whisper models (.bin files) you download are stored here.</span>
      </div>

      <h3 className="settings-subsection">Remote sources</h3>
      <p className="field-hint">Add an OpenAI-compatible API to transcribe remotely. Only the host is required.</p>
      {sources.map((src) => (
        <div key={src.id} className="remote-source-card">
          <div className="form-group">
            <label>Name</label>
            <input type="text" value={src.name} onChange={(e) => updateSource(src.id, { name: e.target.value })} placeholder="e.g. OpenAI" />
          </div>
          <div className="form-group">
            <label>Host</label>
            <input type="text" value={src.host} onChange={(e) => updateSource(src.id, { host: e.target.value })} placeholder="http://localhost:8000" />
          </div>
          <div className="form-group">
            <label>Transcription path (optional)</label>
            <input
              type="text"
              value={src.transcriptionPath || ""}
              onChange={(e) => updateSource(src.id, { transcriptionPath: e.target.value || undefined })}
              placeholder="/v1/audio/transcriptions"
            />
          </div>
          <div className="form-group">
            <label>Models path (optional, used by Fetch models)</label>
            <input
              type="text"
              value={src.modelsPath || ""}
              onChange={(e) => updateSource(src.id, { modelsPath: e.target.value || undefined })}
              placeholder="/v1/models"
            />
          </div>
          <div className="form-group">
            <label>API key (optional)</label>
            <input
              type="password"
              value={src.apiKey || ""}
              onChange={(e) => updateSource(src.id, { apiKey: e.target.value || undefined })}
              placeholder="Bearer token"
            />
          </div>
          <button type="button" className="model-remove-btn" onClick={() => removeSource(src.id)}>
            Remove source
          </button>
        </div>
      ))}
      <button
        type="button"
        className="add-source-btn"
        onClick={() => {
          const id = `src_${Date.now()}`;
          m.setSources([...sources, { id, name: "New source", host: "", apiKey: "" }]);
          setAddRemoteSourceId(id);
        }}
      >
        Add source
      </button>
    </>
  );
}
