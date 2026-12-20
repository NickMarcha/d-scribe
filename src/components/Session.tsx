import { useState, useEffect, useCallback, useRef } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { load } from "@tauri-apps/plugin-store";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { StatsPanel } from "./StatsPanel";
import { PlaybackBar } from "./PlaybackBar";
import { Transcript, type Speaker } from "./Transcript";
import { type TranscriptData } from "./transcriptOps";
import { AiPanel } from "./AiPanel";
import { Menu } from "./Menu";
import { runTask, bytesProgress, useTasks } from "../tasks";
import { downloadModel as downloadSharedModel, refreshEngineStatus, useInstalledModels } from "../installed";
import { useSetting } from "../settingsStore";
import { RecordingsOverview, placeLabel, type ProjectMeta } from "./RecordingsOverview";
import type { AiOutput } from "./aiConfig";
import "./Session.css";

interface SessionSegment {
  start_ms: number;
  end_ms: number;
  user_id: string;
  speaker_name: string | null;
}

interface SessionState {
  session_id: string;
  created_at: number;
  title?: string | null;
  guild_name: string | null;
  guild_id: string | null;
  channel_name: string | null;
  channel_id: string | null;
  channel_type?: number; // 1=dm, 2=guild_voice, 3=group_dm
  live_mode_enabled?: boolean;
  self_user_id: string | null;
  user_labels?: Record<string, string>;
  segments: SessionSegment[];
  transcript_texts: string[];
  live_transcript_texts?: string[];
  audio_paths: { loopback: string | null; microphone: string | null };
  ai_outputs?: AiOutput[];
}

interface LanguageSlot {
  id: string;
  label: string;
  languageCode: string;
  liveModel: string;
  regularModel: string;
  /** Optional: turns this model detects as English are kept as English; the rest use regularModel. */
  englishModel?: string;
}

const DEFAULT_LANGUAGE_SLOTS: LanguageSlot[] = [
  { id: "en", label: "English", languageCode: "en", liveModel: "base.en", regularModel: "medium.en" },
  { id: "multilingual", label: "Multilingual", languageCode: "auto", liveModel: "tiny", regularModel: "large-v3" },
];

/** How long you can be alone in the channel before an automatic recording stops. */
const AUTO_STOP_GRACE_MS = 60_000;

/**
 * "recordings": the list and an opened recording. "recording": the recording in progress.
 * One component shows both, so neither loses its state when you switch tabs.
 */
export type SessionView = "recordings" | "recording";

export function Session({
  view,
  onRecordingChange,
}: {
  view: SessionView;
  /** Called when a recording starts (`manual`: you clicked Start, not auto-record) and stops. */
  onRecordingChange?: (recording: boolean, manual: boolean) => void;
}) {
  const [recording, setRecording] = useState(false);
  /** The recording in progress transcribes as it goes. */
  const [liveMode, setLiveMode] = useState(false);
  const [session, setSession] = useState<SessionState | null>(null);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [retention, setRetention] = useState({ days: 10, maxGb: 20 });
  const [currentProjectPath, setCurrentProjectPath] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [playbackMode, setPlaybackMode] = useState<"remote" | "local" | "both">("both");
  const [localVolume, setLocalVolume] = useState(1);
  const [remoteVolume, setRemoteVolume] = useState(1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [activeSegmentIndex, setActiveSegmentIndex] = useState<number | null>(null);
  const [liveSegments, setLiveSegments] = useState<SessionSegment[]>([]);
  const [liveTexts, setLiveTexts] = useState<string[]>([]);
  const headRef = useRef<HTMLDivElement>(null);
  /** Title being typed, or null when not renaming. */
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [headHeight, setHeadHeight] = useState(0);
  const [playbackCurrentTime, setPlaybackCurrentTime] = useState(0);
  const [playbackDuration, setPlaybackDuration] = useState(0);
  // Edited in Settings; useSetting keeps these current while this tab stays mounted.
  const savedSlots = useSetting<LanguageSlot[]>("language_slots");
  const languageSlots = savedSlots && savedSlots.length > 0 ? savedSlots : DEFAULT_LANGUAGE_SLOTS;
  const [selectedLanguageId, setSelectedLanguageId] = useState("en");
  const remoteSources = useSetting<{ id: string; name: string; host: string; transcriptionPath?: string; apiKey?: string }[]>("remote_sources") ?? [];
  const modelRegistry = useSetting<{ id: string; type: "integrated" | "remote"; sourceId?: string; modelName?: string }[]>("model_registry") ?? [];
  const installedModels = useInstalledModels();
  const tasks = useTasks();
  const audioRemoteRef = useRef<HTMLAudioElement | null>(null);
  const audioLocalRef = useRef<HTMLAudioElement | null>(null);
  const [retranscribeModelId, setRetranscribeModelId] = useState("");
  /** The segment being re-transcribed, in the recording it belongs to. */
  const [retranscribing, setRetranscribing] = useState<{ sessionId: string; index: number } | null>(null);
  /** AI prompts running, by recording, so a run survives leaving the AI tab or the recording. */
  const [aiRuns, setAiRuns] = useState<Record<string, { running: boolean; error: string }>>({});
  const history = useRef<{ past: TranscriptData[]; future: TranscriptData[]; lastKey?: string }>({ past: [], future: [] });
  const [historySize, setHistorySize] = useState({ past: 0, future: 0 });
  // Set by edits and transcription so only real changes get auto-saved.
  const dirty = useRef(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;

  const currentPathRef = useRef(currentProjectPath);
  currentPathRef.current = currentProjectPath;
  const viewRef = useRef(view);
  viewRef.current = view;
  const onRecordingChangeRef = useRef(onRecordingChange);
  onRecordingChangeRef.current = onRecordingChange;

  const loadProjects = useCallback(async () => {
    try {
      const store = await load("settings.json", { defaults: {}, autoSave: true });
      const days = (await store.get<number>("recent_retention_days")) ?? 10;
      const maxGb = (await store.get<number>("recent_max_gb")) ?? 20;
      setRetention({ days, maxGb });
      await invoke("purge_recent_command", {
        retentionDays: days,
        maxBytes: Math.round(maxGb * 1024 ** 3),
        keepPath: currentPathRef.current,
      });
      setProjects(await invoke<ProjectMeta[]>("list_projects_with_meta_command"));
    } catch (e) {
      console.error("Failed to list projects:", e);
    }
  }, []);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    (async () => {
      try {
        const store = await load("settings.json", { defaults: {}, autoSave: true });
        const pm = await store.get<string>("playback_mode");
        if (pm === "remote" || pm === "local" || pm === "both") setPlaybackMode(pm);
        setSelectedLanguageId((await store.get<string>("selected_language_id")) || "en");
      } catch {
        /* ignore */
      }
    })();
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const store = await load("settings.json", { defaults: {}, autoSave: true });
        await store.set("playback_mode", playbackMode);
        await store.save();
      } catch {
        /* ignore */
      }
    })();
  }, [playbackMode]);

  useEffect(() => {
    (async () => {
      try {
        const store = await load("settings.json", { defaults: {}, autoSave: true });
        await store.set("selected_language_id", selectedLanguageId);
        await store.save();
      } catch {
        /* ignore */
      }
    })();
  }, [selectedLanguageId]);

  const selectedSlot = languageSlots.find((s) => s.id === selectedLanguageId) ?? languageSlots[0];

  function getLiveModelId() {
    return selectedSlot?.liveModel ?? "";
  }

  function getRegularModelId() {
    return selectedSlot?.regularModel ?? "";
  }

  /** First local model the selected language needs that isn't downloaded yet. */
  const missingModel =
    installedModels == null
      ? null
      : ([getRegularModelId(), selectedSlot?.englishModel].find(
          (id) => id && getModelType(id) === "integrated" && !installedModels.includes(id),
        ) ?? null);

  function getLanguageCode(): string | null {
    return selectedSlot?.languageCode ?? null;
  }

  function getModelType(modelId: string): "integrated" | "remote" | null {
    return modelRegistry.find((m) => m.id === modelId)?.type ?? null;
  }

  function resolveRemoteConfig(modelId: string): { baseUrl: string; apiKey: string | null; modelName: string } | null {
    const entry = modelRegistry.find((m) => m.id === modelId);
    if (!entry || entry.type !== "remote" || !entry.sourceId || !entry.modelName) return null;
    const source = remoteSources.find((s) => s.id === entry.sourceId);
    if (!source?.host.trim()) return null;
    const host = source.host.trim().replace(/\/+$/, "");
    const path = (source.transcriptionPath?.trim() || "/v1/audio/transcriptions").replace(/^\/?/, "/");
    return {
      baseUrl: `${host}${path}`,
      apiKey: source.apiKey?.trim() || null,
      modelName: entry.modelName,
    };
  }

  // Save pending transcript edits now, before a new recording replaces the open session.
  async function flushPendingSave() {
    const latest = sessionRef.current;
    if (!dirty.current || !latest || !currentProjectPath) return;
    dirty.current = false;
    await invoke("save_project_command", { path: currentProjectPath, state: latest });
  }

  /** Returns whether recording started. `manual`: you clicked Start (auto-record passes false). */
  async function startRecording(liveRealtime = false, manual = true): Promise<boolean> {
    if (liveRealtime) {
      const modelId = getLiveModelId();
      const modelType = getModelType(modelId);
      if (!modelType) {
        setStatus("Select a model in Settings for live transcription.");
        return false;
      }
      const remoteConfig = modelType === "remote" ? resolveRemoteConfig(modelId) : null;
      const useRemote = !!remoteConfig;
      if (!useRemote) {
        const path = await invoke<string | null>("resolve_model_path_command", { modelName: modelId });
        if (!path) {
          setStatus(`Download the ${modelId} model in Settings to use live transcription.`);
          return false;
        }
      }
      if (modelType === "remote" && !remoteConfig) {
        setStatus("Set up a remote API source in Settings to use live transcription.");
        return false;
      }
    }
    setStatus("Starting...");
    try {
      const store = await load("settings.json", { defaults: {}, autoSave: true });
      const bufferMs = (await store.get<number>("segment_merge_buffer_ms")) ?? 1000;

      let liveModelPath: string | null = null;
      let liveTranscriptionMode: string = "integrated";
      let liveRemoteBaseUrl: string | null = null;
      let liveRemoteModel: string | null = null;
      let liveRemoteApiKey: string | null = null;

      if (liveRealtime) {
        const modelId = getLiveModelId();
        const modelType = getModelType(modelId);
        const remoteConfig = modelType === "remote" ? resolveRemoteConfig(modelId) : null;
        if (remoteConfig) {
          liveTranscriptionMode = "remote";
          liveRemoteBaseUrl = remoteConfig.baseUrl;
          liveRemoteModel = remoteConfig.modelName;
          liveRemoteApiKey = remoteConfig.apiKey;
        } else if (modelType === "integrated") {
          const path = await invoke<string | null>("resolve_model_path_command", { modelName: modelId });
          liveModelPath = path;
        }
      }

      const args: Record<string, unknown> = {
        segmentMergeBufferMs: bufferMs,
        liveRealtime,
        liveModelPath,
        liveTranscriptionMode,
        liveRemoteBaseUrl,
        liveRemoteModel,
        liveRemoteApiKey,
        liveLanguageCode: liveRealtime ? getLanguageCode() : null,
        audioSources: {
          micDeviceId: (await store.get<string>("mic_device_id")) || null,
          othersDeviceId: (await store.get<string>("others_device_id")) || null,
        },
      };
      await invoke("start_recording", args);
      setRecording(true);
      setLiveMode(liveRealtime);
      setLiveSegments([]);
      setLiveTexts([]);
      onRecordingChangeRef.current?.(true, manual);
      setStatus(liveRealtime ? "Recording with live transcription. Text appears as people speak." : "Recording. Join a voice channel and speak.");
      return true;
    } catch (e) {
      setStatus(`Failed to start: ${e}`);
      return false;
    }
  }

  async function stopRecording() {
    setStatus("Stopping...");
    try {
      const state = await invoke<SessionState | null>("stop_recording");
      // Read before telling App, which moves you off the Recording tab.
      const watching = viewRef.current === "recording";
      setRecording(false);
      onRecordingChangeRef.current?.(false, false);
      let path: string | null = null;
      let saveError = "";
      if (state) {
        try {
          path = await invoke<string>("auto_save_project_command", { state });
        } catch (e) {
          saveError = `Auto-save failed: ${e}`;
        }
      }
      // Open the finished recording if you were following it or had nothing open; otherwise
      // leave what you're reading alone (an automatic stop shouldn't pull you away).
      const open = !!state && (watching || !sessionRef.current);
      if (open) {
        await flushPendingSave();
        setSession(state);
        setCurrentProjectPath(path);
        currentPathRef.current = path; // so loadProjects below never purges it
      }
      setStatus(
        saveError ||
          (!state
            ? ""
            : open
              ? "Recording stopped. You can edit the transcript and export it."
              : "Recording stopped and saved. It's in the recordings list."),
      );
      loadProjects();
    } catch (e) {
      setStatus(`Failed to stop: ${e}`);
    }
  }

  // Auto-record: start when you are in a voice channel with someone else; stop when you leave
  // it or have been alone for AUTO_STOP_GRACE_MS. Only stops recordings it started. After a
  // manual Stop it waits until you leave that channel before starting again.
  const auto = useRef({ channelId: null as string | null, aloneSince: null as number | null, skipChannelId: null as string | null, busy: false });
  const recordingRef = useRef(recording);
  recordingRef.current = recording;
  const recordingActions = useRef({ startRecording, stopRecording, flushPendingSave });
  recordingActions.current = { startRecording, stopRecording, flushPendingSave };

  // Quit from the tray while recording: stop and save first, then exit.
  useEffect(() => {
    const unlisten = listen("quit-requested", async () => {
      if (recordingRef.current) await recordingActions.current.stopRecording();
      await recordingActions.current.flushPendingSave();
      await invoke("exit_app");
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    async function tick() {
      const a = auto.current;
      if (a.busy) return;
      a.busy = true;
      try {
        const info = await invoke<{ channel_id: string; channel_name?: string; member_count?: number } | null>(
          "get_channel_info_command"
        );
        const channelId = info?.channel_id ?? null;
        const withOthers = (info?.member_count ?? 0) >= 2;
        if (a.skipChannelId && a.skipChannelId !== channelId) a.skipChannelId = null;

        if (a.channelId) {
          if (!recordingRef.current) {
            a.skipChannelId = a.channelId;
            a.channelId = null;
          } else if (channelId !== a.channelId) {
            a.channelId = null;
            await recordingActions.current.stopRecording();
          } else if (withOthers) {
            a.aloneSince = null;
          } else if (a.aloneSince === null) {
            a.aloneSince = Date.now();
          } else if (Date.now() - a.aloneSince >= AUTO_STOP_GRACE_MS) {
            a.channelId = null;
            await recordingActions.current.stopRecording();
          }
          return;
        }

        if (recordingRef.current || !channelId || !withOthers || a.skipChannelId === channelId) return;
        const store = await load("settings.json", { defaults: {}, autoSave: true });
        if (!(await store.get<boolean>("auto_record"))) return;
        if (await recordingActions.current.startRecording(false, false)) {
          a.channelId = channelId;
          a.aloneSince = null;
          setStatus(`Recording started automatically in ${info?.channel_name || "the call"}.`);
        }
      } catch (e) {
        console.error("Auto-record check failed:", e);
      } finally {
        a.busy = false;
      }
    }
    const interval = setInterval(tick, 3000);
    return () => clearInterval(interval);
  }, []);

  async function backToRecordings() {
    try {
      await flushPendingSave();
    } catch (e) {
      setStatus(`Auto-save failed: ${e}`);
      return;
    }
    setSession(null);
    loadProjects();
  }

  /** Save keeps a recording until you delete it; unsaved ones are cleaned up after a while. */
  async function setSaved(path: string, saved: boolean) {
    try {
      if (path === currentProjectPath) await flushPendingSave();
      await invoke("set_project_saved_command", { path, saved });
      loadProjects();
    } catch (e) {
      setStatus(`Could not ${saved ? "save" : "unsave"}: ${e}`);
    }
  }

  async function loadProject() {
    try {
      const path = await open({
        multiple: false,
        filters: [{ name: "Discord Scribe", extensions: ["json"] }],
      });
      if (path && typeof path === "string") {
        await loadProjectByPath(path);
      }
    } catch (e) {
      setStatus(`Load failed: ${e}`);
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return;
    try {
      await invoke("delete_project_command", { path: deleteTarget });
      if (currentProjectPath === deleteTarget) {
        setSession(null);
        setCurrentProjectPath(null);
      }
      setDeleteTarget(null);
      loadProjects();
      setStatus("Recording deleted.");
    } catch (e) {
      setStatus(`Delete failed: ${e}`);
    }
  }

  async function loadProjectByPath(path: string) {
    try {
      const state = await invoke<SessionState>("load_project_command", { path });
      setSession(state);
      setCurrentProjectPath(path);
      setStatus("");
    } catch (e) {
      setStatus(`Load failed: ${e}`);
    }
  }

  function transcriptData(state: SessionState): TranscriptData {
    return { segments: state.segments, texts: state.transcript_texts, liveTexts: state.live_transcript_texts };
  }

  function withTranscript(state: SessionState, data: TranscriptData): SessionState {
    return { ...state, segments: data.segments, transcript_texts: data.texts, live_transcript_texts: data.liveTexts };
  }

  function syncHistorySize() {
    const h = history.current;
    setHistorySize({ past: h.past.length, future: h.future.length });
  }

  function applyEdit(next: TranscriptData, coalesceKey?: string) {
    const session = sessionRef.current;
    if (!session) return;
    const h = history.current;
    if (!coalesceKey || coalesceKey !== h.lastKey) {
      h.past.push(transcriptData(session));
      if (h.past.length > 200) h.past.shift();
    }
    h.future = [];
    h.lastKey = coalesceKey;
    dirty.current = true;
    setSession(withTranscript(session, next));
    syncHistorySize();
  }

  function setTitle(title: string) {
    const latest = sessionRef.current;
    if (!latest || (latest.title ?? "") === title) return;
    dirty.current = true;
    setSession({ ...latest, title: title || null });
  }

  function updateAiOutputs(change: (list: AiOutput[]) => AiOutput[]) {
    const latest = sessionRef.current;
    if (!latest) return;
    dirty.current = true;
    setSession({ ...latest, ai_outputs: change(latest.ai_outputs ?? []) });
  }

  function undo() {
    const h = history.current;
    const prev = h.past.pop();
    if (!session || !prev) return;
    h.future.push(transcriptData(session));
    h.lastKey = undefined;
    dirty.current = true;
    setSession(withTranscript(session, prev));
    syncHistorySize();
  }

  function redo() {
    const h = history.current;
    const next = h.future.pop();
    if (!session || !next) return;
    h.past.push(transcriptData(session));
    h.lastKey = undefined;
    dirty.current = true;
    setSession(withTranscript(session, next));
    syncHistorySize();
  }

  useEffect(() => {
    history.current = { past: [], future: [] };
    syncHistorySize();
    dirty.current = false;
  }, [session?.session_id]);

  // Edits are saved to the open project file shortly after they happen.
  useEffect(() => {
    if (!session || !currentProjectPath || !dirty.current) return;
    const timer = setTimeout(async () => {
      dirty.current = false;
      try {
        await invoke("save_project_command", { path: currentProjectPath, state: session });
      } catch (e) {
        setStatus(`Auto-save failed: ${e}`);
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [session, currentProjectPath]);

  const [transcribing, setTranscribing] = useState(false);

  /** Runs transcription with `modelId`. Returns the new texts, or null if it couldn't start or failed. */
  async function runTranscription(
    state: SessionState,
    modelId: string,
    onlyIndices?: number[],
    englishModelId?: string,
  ): Promise<string[] | null> {
    const modelType = getModelType(modelId);
    if (!modelType) {
      setStatus("Select a model in Settings for transcription.");
      return null;
    }
    const remoteConfig = modelType === "remote" ? resolveRemoteConfig(modelId) : null;
    if (modelType === "remote" && !remoteConfig) {
      setStatus("Set up a remote API source in Settings.");
      return null;
    }
    let modelPath: string | null = null;
    if (!remoteConfig) {
      modelPath = await invoke<string | null>("resolve_model_path_command", { modelName: modelId });
      if (!modelPath) {
        setStatus(`Download the ${modelId} model in Settings, or pick a remote model for this language.`);
        return null;
      }
    }
    let englishModelPath: string | null = null;
    if (!remoteConfig && englishModelId && getModelType(englishModelId) === "integrated") {
      englishModelPath = await invoke<string | null>("resolve_model_path_command", { modelName: englishModelId });
      if (!englishModelPath) {
        setStatus(`Download the ${englishModelId} model in Settings, or turn off English turns for this language.`);
        return null;
      }
    }
    try {
      const newState = await invoke<SessionState>("transcribe_session_command", {
        state,
        modelPath,
        englishModelPath,
        transcriptionMode: remoteConfig ? "remote" : "integrated",
        remoteBaseUrl: remoteConfig?.baseUrl ?? null,
        remoteModel: remoteConfig?.modelName ?? null,
        remoteApiKey: remoteConfig?.apiKey ?? null,
        languageCode: getLanguageCode(),
        onlyIndices: onlyIndices ?? null,
      });
      return newState.transcript_texts;
    } catch (e) {
      setStatus(`Transcription failed: ${e}`);
      return null;
    }
  }

  /**
   * Changes a recording by id, wherever the user is now. Long jobs finish through this: if the
   * recording is open its state changes (with undo), otherwise it's loaded, changed and saved.
   */
  async function updateRecording(target: { id: string; path: string | null }, change: (state: SessionState) => SessionState) {
    const open = sessionRef.current;
    if (open && open.session_id === target.id) {
      const next = change(open);
      if (next.segments !== open.segments || next.transcript_texts !== open.transcript_texts) {
        const h = history.current;
        h.past.push(transcriptData(open));
        if (h.past.length > 200) h.past.shift();
        h.future = [];
        h.lastKey = undefined;
        syncHistorySize();
      }
      dirty.current = true;
      sessionRef.current = next;
      setSession(next);
      return;
    }
    if (!target.path) throw new Error("The recording was closed before it was saved");
    const saved = await invoke<SessionState>("load_project_command", { path: target.path });
    await invoke("save_project_command", { path: target.path, state: change(saved) });
  }

  /**
   * Puts texts transcribed from `from` onto the matching segments of `state`. Segments are
   * matched by start and end time, so edits made meanwhile (speakers, other texts) are kept;
   * a segment that was split or merged meanwhile keeps what it has.
   */
  function placeTexts(state: SessionState, from: SessionSegment[], texts: string[], only?: number[]): SessionState {
    const next = [...state.transcript_texts];
    while (next.length < state.segments.length) next.push("");
    for (const i of only ?? from.map((_, i) => i)) {
      const seg = from[i];
      const j = state.segments.findIndex((s) => s.start_ms === seg.start_ms && s.end_ms === seg.end_ms);
      if (j >= 0) next[j] = texts[i] ?? "";
    }
    return { ...state, transcript_texts: next };
  }

  const busyTranscribing = transcribing || retranscribing !== null;

  async function transcribeSession() {
    const started = session;
    if (!started || busyTranscribing) return;
    const target = { id: started.session_id, path: currentProjectPath };
    setTranscribing(true);
    setStatus("");
    const modelId = getRegularModelId();
    const remoteModel = resolveRemoteConfig(modelId)?.modelName;
    const englishModelId = selectedSlot?.englishModel;
    const models =
      remoteModel ?? (englishModelId && englishModelId !== modelId ? `${modelId}, ${englishModelId} for English` : modelId);
    try {
      const texts = await runTask(
        "transcribe",
        remoteModel ? `Starting ${models}` : `Loading ${models}`,
        [
          {
            event: "transcribe-progress",
            map: (p) => ({ done: p.done, total: p.total, unit: "items", label: `Transcribing with ${models}` }),
          },
          {
            event: "engine-download-progress",
            map: (p) => ({ ...bytesProgress(p), label: "Downloading the Whisper engine" }),
          },
        ],
        () => runTranscription(started, modelId, undefined, englishModelId),
      );
      if (texts) {
        await updateRecording(target, (state) => placeTexts(state, started.segments, texts));
        setStatus(sessionRef.current?.session_id === target.id ? "Transcription complete." : `Transcription of ${started.title || started.session_id} is done.`);
      }
    } catch (e) {
      setStatus(`Could not save the transcription: ${e}`);
    } finally {
      setTranscribing(false);
      // The first transcription downloads the CPU engine.
      refreshEngineStatus().catch((e) => console.error("Could not read engines:", e));
    }
  }

  async function retranscribeSegment(index: number) {
    const started = session;
    if (!started || busyTranscribing) return;
    const target = { id: started.session_id, path: currentProjectPath };
    setRetranscribing({ sessionId: started.session_id, index });
    try {
      const texts = await runTranscription(started, retranscribeModelId || getRegularModelId(), [index]);
      if (texts) await updateRecording(target, (state) => placeTexts(state, started.segments, texts, [index]));
    } catch (e) {
      setStatus(`Could not save the transcription: ${e}`);
    } finally {
      setRetranscribing(null);
    }
  }

  /** Runs an AI prompt on the open recording and saves the output to it, even if you leave. */
  async function runAiPrompt(command: string, input: string, promptName: string) {
    const started = session;
    if (!started || aiRuns[started.session_id]?.running) return;
    const id = started.session_id;
    const target = { id, path: currentProjectPath };
    setAiRuns((runs) => ({ ...runs, [id]: { running: true, error: "" } }));
    let error = "";
    try {
      const output = await invoke<string>("run_ai_command", { command, input });
      const entry: AiOutput = { prompt_name: promptName, output, created_at: Math.floor(Date.now() / 1000) };
      await updateRecording(target, (state) => ({ ...state, ai_outputs: [...(state.ai_outputs ?? []), entry] }));
    } catch (e) {
      error = String(e);
    }
    setAiRuns((runs) => ({ ...runs, [id]: { running: false, error } }));
  }

  async function downloadModel(modelName: string) {
    setStatus("");
    try {
      const path = await downloadSharedModel(modelName);
      setStatus(`Model downloaded to ${path}`);
    } catch (e) {
      setStatus(`Download failed: ${e}`);
    }
  }

  async function exportTranscript(format: "srt" | "vtt") {
    if (!session) return;
    try {
      const path = await save({
        defaultPath: `${session.session_id}.${format}`,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      });
      if (path) {
        await invoke("export_transcript", {
          path,
          format,
          segments: session.segments,
          texts: session.transcript_texts.length >= session.segments.length
            ? session.transcript_texts
            : session.segments.map((_, i) => session.transcript_texts[i] ?? ""),
        });
        setStatus(`Exported to ${format.toUpperCase()}.`);
      }
    } catch (e) {
      setStatus(`Export failed: ${e}`);
    }
  }

  const segments = session?.segments ?? [];
  const texts = session?.transcript_texts ?? [];

  const playAudio = useCallback(
    (modeOverride?: "remote" | "local" | "both") => {
      const mode = modeOverride ?? playbackMode;
      const remotePath = session?.audio_paths?.loopback;
      const localPath = session?.audio_paths?.microphone;

      const playOne = (audio: HTMLAudioElement | null, path: string | null | undefined, vol: number) => {
        if (!audio || !path) return;
        loadSource(audio, path);
        audio.volume = vol;
        audio.play().catch(() => {});
      };

      try {
        if (mode === "both") {
          playOne(audioRemoteRef.current, remotePath, remoteVolume);
          playOne(audioLocalRef.current, localPath, localVolume);
          if (remotePath || localPath) setIsPlaying(true);
        } else {
          const path = mode === "remote" ? remotePath : localPath;
          const audio = mode === "remote" ? audioRemoteRef.current : audioLocalRef.current;
          const vol = mode === "remote" ? remoteVolume : localVolume;
          if (!path || !audio) return;
          loadSource(audio, path);
          audio.volume = vol;
          audio.play().then(() => setIsPlaying(true)).catch(() => setIsPlaying(false));
        }
      } catch {
        setIsPlaying(false);
      }
    },
    [session?.audio_paths, playbackMode, remoteVolume, localVolume]
  );

  const seekTo = useCallback(
    (index: number) => {
      const seg = segments[index];
      if (!seg) return;
      setActiveSegmentIndex(index);
      const seconds = seg.start_ms / 1000;
      const sources: [HTMLAudioElement | null, string | null | undefined][] = [
        [audioRemoteRef.current, session?.audio_paths?.loopback],
        [audioLocalRef.current, session?.audio_paths?.microphone],
      ];
      for (const [audio, path] of sources) {
        if (audio && path) {
          loadSource(audio, path);
          audio.currentTime = seconds;
        }
      }
      playAudio();
    },
    [segments, session?.audio_paths, playAudio]
  );

  const seekToTime = useCallback(
    (seconds: number) => {
      const sources: [HTMLAudioElement | null, string | null | undefined][] = [
        [audioRemoteRef.current, session?.audio_paths?.loopback],
        [audioLocalRef.current, session?.audio_paths?.microphone],
      ];
      for (const [audio, path] of sources) {
        if (audio && path) {
          loadSource(audio, path);
          audio.currentTime = seconds;
        }
      }
      setPlaybackCurrentTime(seconds);
      const ms = seconds * 1000;
      const index = segments.findIndex((seg) => seg.start_ms <= ms && ms < seg.end_ms);
      if (index >= 0) setActiveSegmentIndex(index);
    },
    [segments, session?.audio_paths],
  );

  // Load the audio up front so the seek slider knows the length before the first Play.
  useEffect(() => {
    if (audioRemoteRef.current && session?.audio_paths?.loopback) loadSource(audioRemoteRef.current, session.audio_paths.loopback);
    if (audioLocalRef.current && session?.audio_paths?.microphone) loadSource(audioLocalRef.current, session.audio_paths.microphone);
  }, [session?.audio_paths?.loopback, session?.audio_paths?.microphone]);

  // The transcript toolbar sticks just under the session header, so it needs its height.
  useEffect(() => {
    const el = headRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeadHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [session != null, recording, view]);

  const pauseAudio = useCallback(() => {
    audioRemoteRef.current?.pause();
    audioLocalRef.current?.pause();
    setIsPlaying(false);
  }, []);

  const handleTimeUpdate = useCallback(() => {
    const audio = playbackMode === "local" ? audioLocalRef.current : audioRemoteRef.current;
    if (!audio) return;
    const ms = audio.currentTime * 1000;
    setPlaybackCurrentTime(audio.currentTime);
    setPlaybackDuration(audio.duration);
    if (segments.length > 0) {
      const idx = segments.findIndex((s) => s.start_ms <= ms && ms < s.end_ms);
      if (idx !== -1) {
        setActiveSegmentIndex(idx);
      }
    }
  }, [segments, playbackMode]);

  const handleLoadedMetadata = useCallback(() => {
    const audio = playbackMode === "local" ? audioLocalRef.current : audioRemoteRef.current;
    if (audio) setPlaybackDuration(audio.duration);
  }, [playbackMode]);

  const setPlaybackModeAndPlay = useCallback(
    (mode: "remote" | "local" | "both") => {
      if (mode === playbackMode) return;
      if (isPlaying) {
        pauseAudio();
        setPlaybackMode(mode);
        requestAnimationFrame(() => playAudio(mode));
      } else {
        setPlaybackMode(mode);
      }
    },
    [playbackMode, isPlaying, pauseAudio, playAudio]
  );

  useEffect(() => {
    setActiveSegmentIndex(null);
    setIsPlaying(false);
    setPlaybackCurrentTime(0);
    setPlaybackDuration(0);
  }, [session?.session_id]);

  useEffect(() => {
    if (!isPlaying) return;
    if (audioRemoteRef.current && (playbackMode === "remote" || playbackMode === "both")) {
      audioRemoteRef.current.volume = remoteVolume;
    }
    if (audioLocalRef.current && (playbackMode === "local" || playbackMode === "both")) {
      audioLocalRef.current.volume = localVolume;
    }
  }, [remoteVolume, localVolume, playbackMode, isPlaying]);

  useEffect(() => {
    if (!recording) return;
    const unlisten = listen<{ segment: SessionSegment; text: string; index: number }>(
      "transcript-segment",
      (evt) => {
        const { segment, text, index } = evt.payload;
        setLiveSegments((prev) => {
          const next = [...prev];
          while (next.length <= index) next.push(segment);
          next[index] = segment;
          return next;
        });
        setLiveTexts((prev) => {
          const next = [...prev];
          while (next.length <= index) next.push("");
          next[index] = text;
          return next;
        });
      }
    );
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [recording]);

  const isSaved = !!currentProjectPath && projects.some((p) => p.path === currentProjectPath && p.saved);
  const place = session
    ? placeLabel({
        guild_name: session.guild_name,
        channel_name: session.channel_name,
        channel_type: session.channel_type ?? null,
        others: Object.entries(session.user_labels ?? {})
          .filter(([id]) => id !== session.self_user_id)
          .map(([, name]) => name)
          .sort(),
      })
    : "";
  const audioFile = session?.audio_paths?.loopback || session?.audio_paths?.microphone || null;

  const speakers: Speaker[] = (() => {
    const map = new Map<string, string>();
    for (const [id, name] of Object.entries(session?.user_labels ?? {})) map.set(id, name);
    for (const seg of segments) if (!map.has(seg.user_id)) map.set(seg.user_id, seg.speaker_name ?? seg.user_id);
    return [...map].map(([id, name]) => ({ id, name }));
  })();

  const liveSpeakers: Speaker[] = [...new Map(liveSegments.map((seg) => [seg.user_id, seg.speaker_name ?? seg.user_id]))].map(
    ([id, name]) => ({ id, name }),
  );
  const showRecording = view === "recording" && recording;

  const canTranscribe = !(() => {
    const modelType = getModelType(getRegularModelId());
    return modelType === "remote" && !resolveRemoteConfig(getRegularModelId());
  })();

  return (
    <div className="session" style={{ ["--session-head-h" as string]: `${headHeight}px` }}>
      {showRecording && (
        <>
          <div className="session-head" ref={headRef}>
            <div className="session-head-row">
              <span className="recording-indicator">● Recording</span>
              <span className="session-title">{liveMode ? "Live transcript" : "Who is speaking"}</span>
              <div className="session-head-actions">
                <button type="button" className="stop-btn" onClick={stopRecording}>
                  Stop recording
                </button>
              </div>
            </div>
            {status && <p className="session-status">{status}</p>}
            {!liveMode && (
              <p className="field-hint">Transcribe the recording after you stop it, or use Start live recording next time to see text as people speak.</p>
            )}
          </div>
          <Transcript
            data={{ segments: liveSegments, texts: liveTexts }}
            activeIndex={null}
            editable={false}
            speakers={liveSpeakers}
            onSeek={() => {}}
            onEdit={() => {}}
            canUndo={false}
            canRedo={false}
            onUndo={() => {}}
            onRedo={() => {}}
            models={[]}
            retranscribeModelId=""
            onRetranscribeModelChange={() => {}}
            onRetranscribe={() => {}}
            retranscribingIndex={null}
            retranscribeDisabled
          />
        </>
      )}

      {!showRecording && !session && <h2>Recordings</h2>}

      {!showRecording && !session && (
        <div className="session-idle">
          <p>
            {recording
              ? "Recording now. The Recording tab shows who is speaking and has the Stop button."
              : "Connect to Discord in Settings, join a voice channel, then start recording."}
          </p>
          <div className="form-group">
            <label htmlFor="language-select">Language</label>
            <select
              id="language-select"
              value={selectedSlot?.id ?? ""}
              onChange={(e) => setSelectedLanguageId(e.target.value)}
            >
              {languageSlots.map((slot) => (
                <option key={slot.id} value={slot.id}>
                  {slot.label}
                </option>
              ))}
            </select>
          </div>
          <div className="button-row">
            {!recording && (
              <>
            <button type="button" onClick={() => startRecording(false)}>
              Start recording
            </button>
            <button
              type="button"
              onClick={() => startRecording(true)}
              disabled={
                (() => {
                  const modelId = getLiveModelId();
                  const modelType = getModelType(modelId);
                  return modelType === "remote" && !resolveRemoteConfig(modelId);
                })()
              }
              title="Transcribe while recording. Pick a live model in Settings first."
            >
              Start live recording
            </button>
              </>
            )}
            <button type="button" onClick={loadProject}>
              Open file
            </button>
          </div>
          {!recording && (
            <p className="field-hint" style={{ marginTop: "0.5rem" }}>
              Live recording transcribes each segment as it ends. Set up a live model or remote API in Settings first.
            </p>
          )}
          <RecordingsOverview
            projects={projects}
            retentionDays={retention.days}
            maxGb={retention.maxGb}
            onOpen={loadProjectByPath}
            onSetSaved={setSaved}
            onDelete={(path) => {
              setDeleteTarget(path);
            }}
          />
        </div>
      )}

      {!showRecording && session && (
        <div className="session-head" ref={headRef}>
          <div className="session-head-row">
                <>
                  <button type="button" className="link-button" onClick={backToRecordings}>
                    Recordings
                  </button>
                  {titleDraft !== null ? (
                    <input
                      className="session-title-input"
                      value={titleDraft}
                      autoFocus
                      placeholder={place}
                      aria-label="Title"
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onFocus={(e) => e.target.select()}
                      onBlur={() => {
                        setTitle(titleDraft.trim());
                        setTitleDraft(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                        if (e.key === "Escape") setTitleDraft(null);
                      }}
                    />
                  ) : (
                    <span className="session-title">
                      <button
                        type="button"
                        className="session-title-text"
                        onClick={() => setTitleDraft(session.title ?? "")}
                        title="Click to rename"
                      >
                        {session.title || place}
                      </button>
                      <span className="session-date">
                        {session.title && `${place}, `}
                        {new Date(session.created_at * 1000).toLocaleString()}
                      </span>
                      {session.live_mode_enabled && <span className="meta-badge">Live</span>}
                    </span>
                  )}
                  <div className="session-head-actions">
                    <select
                      value={selectedSlot?.id ?? ""}
                      onChange={(e) => setSelectedLanguageId(e.target.value)}
                      aria-label="Language"
                      title="Language to transcribe in"
                    >
                      {languageSlots.map((slot) => (
                        <option key={slot.id} value={slot.id}>
                          {slot.label}
                        </option>
                      ))}
                    </select>
                    {missingModel ? (
                      <button
                        type="button"
                        onClick={() => downloadModel(missingModel)}
                        disabled={busyTranscribing || tasks.some((t) => t.id === `model:${missingModel}`)}
                      >
                        {tasks.some((t) => t.id === `model:${missingModel}`) ? `Downloading ${missingModel}...` : `Download ${missingModel}`}
                      </button>
                    ) : (
                      <button type="button" onClick={transcribeSession} disabled={busyTranscribing || !canTranscribe}>
                        {transcribing ? "Transcribing..." : "Transcribe"}
                      </button>
                    )}
                    {currentProjectPath && (
                      <button
                        type="button"
                        className={isSaved ? "active" : ""}
                        onClick={() => setSaved(currentProjectPath, !isSaved)}
                        title={isSaved ? "Saved. Click to unsave, so it gets deleted like other unsaved recordings." : "Keep this recording until you delete it"}
                      >
                        {isSaved ? "Saved" : "Save"}
                      </button>
                    )}
                    <Menu label="More" title="Rename, export and delete">
                      {(close) => (
                        <>
                          <button type="button" onClick={() => { close(); setTitleDraft(session.title ?? ""); }}>
                            Rename
                          </button>
                          {audioFile && (
                            <button
                              type="button"
                              onClick={() => {
                                close();
                                revealItemInDir(audioFile).catch((e) => setStatus(`Could not open the folder: ${e}`));
                              }}
                            >
                              Show in folder
                            </button>
                          )}
                          <div className="menu-separator" />
                          <button type="button" onClick={() => { close(); exportTranscript("srt"); }}>
                            Export SRT subtitles
                          </button>
                          <button type="button" onClick={() => { close(); exportTranscript("vtt"); }}>
                            Export VTT subtitles
                          </button>
                          {currentProjectPath && (
                            <>
                              <div className="menu-separator" />
                              <button
                                type="button"
                                className="menu-danger"
                                onClick={() => {
                                  close();
                                  setDeleteTarget(currentProjectPath);
                                }}
                              >
                                Delete recording
                              </button>
                            </>
                          )}
                        </>
                      )}
                    </Menu>
                  </div>
                </>
          </div>
            <PlaybackBar
              isPlaying={isPlaying}
              onPlay={() => playAudio()}
              onPause={pauseAudio}
              onSeekTime={seekToTime}
              playbackMode={playbackMode}
              setPlaybackModeAndPlay={setPlaybackModeAndPlay}
              remoteVolume={remoteVolume}
              setRemoteVolume={setRemoteVolume}
              localVolume={localVolume}
              setLocalVolume={setLocalVolume}
              currentTime={playbackCurrentTime}
              duration={playbackDuration}
              hasAudio={!!(session.audio_paths?.loopback || session.audio_paths?.microphone)}
            />
          {status && <p className="session-status">{status}</p>}
        </div>
      )}

      {session && (
        <>
          <audio
            ref={audioRemoteRef}
            preload="metadata"
            onTimeUpdate={handleTimeUpdate}
            onLoadedMetadata={handleLoadedMetadata}
            onEnded={() => {
              if (playbackMode === "both") pauseAudio();
              else setIsPlaying(false);
            }}
          />
          <audio
            ref={audioLocalRef}
            preload="metadata"
            onTimeUpdate={handleTimeUpdate}
            onLoadedMetadata={handleLoadedMetadata}
            onEnded={() => {
              if (playbackMode === "both") pauseAudio();
              else setIsPlaying(false);
            }}
          />
        </>
      )}

      {!showRecording && session && (
        <Transcript
          data={transcriptData(session)}
          activeIndex={activeSegmentIndex}
          editable
          speakers={speakers}
          onSeek={seekTo}
          onEdit={applyEdit}
          canUndo={historySize.past > 0}
          canRedo={historySize.future > 0}
          onUndo={undo}
          onRedo={redo}
          models={modelRegistry.map((m) => ({ id: m.id, label: m.id }))}
          retranscribeModelId={retranscribeModelId || getRegularModelId()}
          onRetranscribeModelChange={setRetranscribeModelId}
          onRetranscribe={retranscribeSegment}
          retranscribingIndex={retranscribing && retranscribing.sessionId === session?.session_id ? retranscribing.index : null}
          retranscribeDisabled={busyTranscribing}
          extraViews={
            session
              ? [
                  { id: "stats", label: "Stats", render: () => <StatsPanel segments={segments} texts={texts} collapsed={false} /> },
                  {
                    id: "ai",
                    label: "AI",
                    render: () => (
                      <AiPanel
                        key={session.session_id}
                        data={transcriptData(session)}
                        outputs={session.ai_outputs ?? []}
                        running={!!aiRuns[session.session_id]?.running}
                        error={aiRuns[session.session_id]?.error ?? ""}
                        onRun={runAiPrompt}
                        onDelete={(index) => updateAiOutputs((list) => list.filter((_, i) => i !== index))}
                      />
                    ),
                  },
                ]
              : undefined
          }
        />
      )}

      {deleteTarget && (
        <div className="delete-modal-overlay" onClick={() => setDeleteTarget(null)}>
          <div className="delete-modal" onClick={(e) => e.stopPropagation()}>
            <h4>Delete recording?</h4>
            <p>This deletes its folder: the transcript, notes and audio.</p>
            <div className="delete-modal-actions">
              <button type="button" onClick={() => setDeleteTarget(null)}>
                Cancel
              </button>
              <button type="button" className="delete-confirm-btn" onClick={confirmDelete}>
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {status && !session && !showRecording && <p className="status">{status}</p>}
    </div>
  );
}


/** Point an audio element at a file, keeping its position if it already plays that file. */
function loadSource(audio: HTMLAudioElement, path: string) {
  if (audio.dataset.path === path) return;
  audio.src = convertFileSrc(path);
  audio.dataset.path = path;
}
