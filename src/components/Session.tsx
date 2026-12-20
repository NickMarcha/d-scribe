import { useState, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { StatsPanel } from "./StatsPanel";
import { PlaybackBar } from "./PlaybackBar";
import { Transcript, type Speaker } from "./Transcript";
import { AiPanel } from "./AiPanel";
import { Menu } from "./Menu";
import { useTasks } from "../tasks";
import { downloadModel as downloadSharedModel, useInstalledModels } from "../installed";
import { getSetting, setSetting, useSetting } from "../settingsStore";
import { RecordingsOverview, placeLabel } from "./RecordingsOverview";
import { DEFAULT_LANGUAGE_SLOTS, type LanguageSlot } from "../types";
import { setStatus, useStatus } from "../status";
import {
  change,
  closeDoc,
  edit,
  flushAll,
  listenForBackendChanges,
  openDoc,
  redo,
  setSaveErrorHandler,
  transcriptData,
  undo,
  useDoc,
} from "../recordings/docs";
import { deleteRecording, refreshRecordings, retention, setSaved, useRecordings } from "../recordings/list";
import { runAiPrompt, useAiRuns } from "../recordings/ai";
import { isRecording, onStopped, startRecording, stopRecording, useRecorder, useRecorderEvents } from "../recorder";
import * as player from "../player";
import { transcribe, useTranscribing } from "../transcribe";
import "./Session.css";

/**
 * "recordings": the list and an opened recording. "recording": the recording in progress.
 * One component shows both, so neither loses its state when you switch tabs.
 */
export type SessionView = "recordings" | "recording";

type RegistryModel = { id: string; type: "integrated" | "remote"; sourceId?: string; modelName?: string };
type RemoteSource = { id: string; name: string; host: string; transcriptionPath?: string; apiKey?: string };

export function Session({ view }: { view: SessionView }) {
  /** The recording open in the list view. */
  const [openPath, setOpenPath] = useState<string | null>(null);
  const doc = useDoc(openPath);
  const session = doc?.state ?? null;
  const projects = useRecordings();
  const rec = useRecorder();
  const status = useStatus();
  const playback = usePlayback(openPath);
  const running = useTranscribing();
  const aiRuns = useAiRuns();
  const [retentionShown, setRetentionShown] = useState({ days: 10, maxGb: 20 });
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const headRef = useRef<HTMLDivElement>(null);
  /** Title being typed, or null when not renaming. */
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [headHeight, setHeadHeight] = useState(0);
  // Edited in Settings; useSetting keeps these current while this tab stays mounted.
  const savedSlots = useSetting<LanguageSlot[]>("language_slots");
  const languageSlots = savedSlots && savedSlots.length > 0 ? savedSlots : DEFAULT_LANGUAGE_SLOTS;
  const [selectedLanguageId, setSelectedLanguageId] = useState("en");
  const remoteSources = useSetting<RemoteSource[]>("remote_sources") ?? [];
  const modelRegistry = useSetting<RegistryModel[]>("model_registry") ?? [];
  const installedModels = useInstalledModels();
  const tasks = useTasks();
  const [retranscribeModelId, setRetranscribeModelId] = useState("");

  const openPathRef = useRef(openPath);
  openPathRef.current = openPath;
  const viewRef = useRef(view);
  viewRef.current = view;

  useRecorderEvents();

  useEffect(() => {
    const unlisten = listenForBackendChanges();
    setSaveErrorHandler((e) => setStatus(`Auto-save failed: ${e}`));
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  async function loadProjects() {
    setRetentionShown(await retention());
    await refreshRecordings();
  }

  useEffect(() => {
    loadProjects();
    getSetting<string>("selected_language_id").then((id) => id && setSelectedLanguageId(id));
  }, []);

  function chooseLanguage(id: string) {
    setSelectedLanguageId(id);
    setSetting("selected_language_id", id).catch(() => {});
  }

  /** Opens `path` in place of the open recording, which is saved and closed. */
  async function openRecording(path: string, state?: Parameters<typeof openDoc>[1]) {
    const previous = openPathRef.current;
    if (previous && previous !== path) {
      player.unload(previous);
      await closeDoc(previous);
    }
    await openDoc(path, state);
    openPathRef.current = path;
    setOpenPath(path);
  }

  // A stopped recording opens if you were following it or had nothing open; otherwise what
  // you're reading stays (an automatic stop shouldn't pull you away).
  useEffect(
    () =>
      onStopped(async (stopped) => {
        const show = viewRef.current === "recording" || !openPathRef.current;
        try {
          if (show) await openRecording(stopped.path, stopped.state);
          setStatus(
            show
              ? "Recording stopped. You can edit the transcript and export it."
              : "Recording stopped and saved. It's in the recordings list.",
          );
        } catch (e) {
          setStatus(`Could not open the recording: ${e}`);
        }
        loadProjects();
      }),
    [],
  );

  // Quit from the tray while recording: stop and save first, then exit.
  useEffect(() => {
    const unlisten = listen("quit-requested", async () => {
      if (isRecording()) await stopRecording();
      await flushAll();
      await invoke("exit_app");
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  const selectedSlot = languageSlots.find((s) => s.id === selectedLanguageId) ?? languageSlots[0];
  const regularModelId = selectedSlot?.regularModel ?? "";

  function getModelType(modelId: string): "integrated" | "remote" | null {
    return modelRegistry.find((m) => m.id === modelId)?.type ?? null;
  }

  /** A remote model whose source has no address can't run. */
  function remoteSourceMissing(modelId: string) {
    const entry = modelRegistry.find((m) => m.id === modelId);
    if (entry?.type !== "remote") return false;
    const source = remoteSources.find((s) => s.id === entry.sourceId);
    return !entry.modelName || !source?.host.trim();
  }

  /** First local model the selected language needs that isn't downloaded yet. */
  const missingModel =
    installedModels == null
      ? null
      : ([regularModelId, selectedSlot?.englishModel].find(
          (id) => id && getModelType(id) === "integrated" && !installedModels.includes(id),
        ) ?? null);

  async function backToRecordings() {
    const path = openPathRef.current;
    if (path) {
      try {
        player.unload(path);
        await closeDoc(path);
      } catch (e) {
        setStatus(`Auto-save failed: ${e}`);
        return;
      }
    }
    openPathRef.current = null;
    setOpenPath(null);
    loadProjects();
  }

  async function saveOrUnsave(path: string, saved: boolean) {
    try {
      await setSaved(path, saved);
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
      if (path && typeof path === "string") await loadProjectByPath(path);
    } catch (e) {
      setStatus(`Load failed: ${e}`);
    }
  }

  async function loadProjectByPath(path: string) {
    try {
      await openRecording(path);
      setStatus("");
    } catch (e) {
      setStatus(`Load failed: ${e}`);
    }
  }

  async function confirmDelete() {
    const path = deleteTarget;
    if (!path) return;
    try {
      if (openPathRef.current === path) {
        player.unload(path);
        await closeDoc(path);
        openPathRef.current = null;
        setOpenPath(null);
      }
      await deleteRecording(path);
      setDeleteTarget(null);
      setStatus("Recording deleted.");
    } catch (e) {
      setStatus(`Delete failed: ${e}`);
    }
  }

  function setTitle(title: string) {
    if (!openPath || !session || (session.title ?? "") === title) return;
    change(openPath, (s) => ({ ...s, title: title || null }));
  }

  async function transcribeSession() {
    if (!openPath || !session || running || !selectedSlot) return;
    const title = session.title || session.session_id;
    setStatus("");
    try {
      await transcribe(openPath, selectedSlot);
      setStatus(openPathRef.current === openPath ? "Transcription complete." : `Transcription of ${title} is done.`);
    } catch (e) {
      setStatus(`Transcription failed: ${e}`);
    }
  }

  async function retranscribeSegment(index: number) {
    const segment = session?.segments[index];
    if (!openPath || !segment || running || !selectedSlot) return;
    try {
      await transcribe(openPath, selectedSlot, { segment, modelId: retranscribeModelId || regularModelId });
    } catch (e) {
      setStatus(`Transcription failed: ${e}`);
    }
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
          texts: session.segments.map((_, i) => session.transcript_texts[i] ?? ""),
        });
        setStatus(`Exported to ${format.toUpperCase()}.`);
      }
    } catch (e) {
      setStatus(`Export failed: ${e}`);
    }
  }

  const segments = session?.segments ?? [];
  const texts = session?.transcript_texts ?? [];

  // Load the audio when a recording opens so the seek slider knows the length before Play.
  useEffect(() => {
    if (openPath && session) player.load(openPath, session.audio_paths);
  }, [openPath, session?.audio_paths?.loopback, session?.audio_paths?.microphone]);

  const activeSegmentIndex = (() => {
    if (!playback.touched) return null;
    const ms = playback.time * 1000;
    const i = segments.findIndex((seg) => seg.start_ms <= ms && ms < seg.end_ms);
    return i >= 0 ? i : null;
  })();

  function seekToSegment(index: number) {
    const seg = segments[index];
    if (!seg) return;
    player.seek(seg.start_ms / 1000);
    player.play();
  }

  // The transcript toolbar sticks just under the session header, so it needs its height.
  useEffect(() => {
    const el = headRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setHeadHeight(el.offsetHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, [session != null, rec.recording, view]);

  const isSaved = !!openPath && projects.some((p) => p.path === openPath && p.saved);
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

  const liveSpeakers: Speaker[] = [...new Map(rec.segments.map((seg) => [seg.user_id, seg.speaker_name ?? seg.user_id]))].map(
    ([id, name]) => ({ id, name }),
  );
  const showRecording = view === "recording" && rec.recording;
  const busyTranscribing = running !== null;
  const transcribingThis = running?.path === openPath && running?.segment === null;
  const retranscribingIndex =
    running && running.path === openPath && running.segment
      ? segments.findIndex((s) => s.start_ms === running.segment!.start_ms && s.end_ms === running.segment!.end_ms)
      : -1;
  const canTranscribe = !remoteSourceMissing(regularModelId);
  const aiRun = openPath ? aiRuns[openPath] : undefined;

  return (
    <div className="session" style={{ ["--session-head-h" as string]: `${headHeight}px` }}>
      {showRecording && (
        <>
          <div className="session-head" ref={headRef}>
            <div className="session-head-row">
              <span className="recording-indicator">● Recording</span>
              <span className="session-title">{rec.live ? "Live transcript" : "Who is speaking"}</span>
              <div className="session-head-actions">
                <button type="button" className="stop-btn" onClick={stopRecording}>
                  Stop recording
                </button>
              </div>
            </div>
            {status && <p className="session-status">{status}</p>}
            {!rec.live && (
              <p className="field-hint">Transcribe the recording after you stop it, or use Start live recording next time to see text as people speak.</p>
            )}
          </div>
          <Transcript
            data={{ segments: rec.segments, texts: rec.texts }}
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
            {rec.recording
              ? "Recording now. The Recording tab shows who is speaking and has the Stop button."
              : "Connect to Discord in Settings, join a voice channel, then start recording."}
          </p>
          <div className="form-group">
            <label htmlFor="language-select">Language</label>
            <select id="language-select" value={selectedSlot?.id ?? ""} onChange={(e) => chooseLanguage(e.target.value)}>
              {languageSlots.map((slot) => (
                <option key={slot.id} value={slot.id}>
                  {slot.label}
                </option>
              ))}
            </select>
          </div>
          <div className="button-row">
            {!rec.recording && (
              <>
                <button type="button" onClick={() => startRecording({ live: false, slot: selectedSlot, startedBy: "you" })}>
                  Start recording
                </button>
                <button
                  type="button"
                  onClick={() => startRecording({ live: true, slot: selectedSlot, startedBy: "you" })}
                  disabled={remoteSourceMissing(selectedSlot?.liveModel ?? "")}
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
          {!rec.recording && (
            <p className="field-hint" style={{ marginTop: "0.5rem" }}>
              Live recording transcribes each segment as it ends. Set up a live model or remote API in Settings first.
            </p>
          )}
          <RecordingsOverview
            projects={projects}
            retentionDays={retentionShown.days}
            maxGb={retentionShown.maxGb}
            onOpen={loadProjectByPath}
            onSetSaved={saveOrUnsave}
            onDelete={(path) => setDeleteTarget(path)}
          />
        </div>
      )}

      {!showRecording && session && openPath && (
        <div className="session-head" ref={headRef}>
          <div className="session-head-row">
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
                <button type="button" className="session-title-text" onClick={() => setTitleDraft(session.title ?? "")} title="Click to rename">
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
                onChange={(e) => chooseLanguage(e.target.value)}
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
                  {transcribingThis ? "Transcribing..." : "Transcribe"}
                </button>
              )}
              <button
                type="button"
                className={isSaved ? "active" : ""}
                onClick={() => saveOrUnsave(openPath, !isSaved)}
                title={isSaved ? "Saved. Click to unsave, so it gets deleted like other unsaved recordings." : "Keep this recording until you delete it"}
              >
                {isSaved ? "Saved" : "Save"}
              </button>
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
                    <div className="menu-separator" />
                    <button
                      type="button"
                      className="menu-danger"
                      onClick={() => {
                        close();
                        setDeleteTarget(openPath);
                      }}
                    >
                      Delete recording
                    </button>
                  </>
                )}
              </Menu>
            </div>
          </div>
          <PlaybackBar
            isPlaying={playback.playing}
            onPlay={player.play}
            onPause={player.pause}
            onSeekTime={player.seek}
            playbackMode={playback.mode}
            setPlaybackModeAndPlay={player.setMode}
            remoteVolume={playback.remoteVolume}
            setRemoteVolume={(v) => player.setVolume("remote", v)}
            localVolume={playback.localVolume}
            setLocalVolume={(v) => player.setVolume("local", v)}
            currentTime={playback.time}
            duration={playback.duration}
            hasAudio={!!(session.audio_paths?.loopback || session.audio_paths?.microphone)}
          />
          {status && <p className="session-status">{status}</p>}
        </div>
      )}

      {!showRecording && session && openPath && (
        <Transcript
          data={transcriptData(session)}
          activeIndex={activeSegmentIndex}
          editable
          speakers={speakers}
          onSeek={seekToSegment}
          onEdit={(next, key) => edit(openPath, next, key)}
          canUndo={!!doc?.canUndo}
          canRedo={!!doc?.canRedo}
          onUndo={() => undo(openPath)}
          onRedo={() => redo(openPath)}
          models={modelRegistry.map((m) => ({ id: m.id, label: m.id }))}
          retranscribeModelId={retranscribeModelId || regularModelId}
          onRetranscribeModelChange={setRetranscribeModelId}
          onRetranscribe={retranscribeSegment}
          retranscribingIndex={retranscribingIndex >= 0 ? retranscribingIndex : null}
          retranscribeDisabled={busyTranscribing}
          extraViews={[
            { id: "stats", label: "Stats", render: () => <StatsPanel segments={segments} texts={texts} collapsed={false} /> },
            {
              id: "ai",
              label: "AI",
              render: () => (
                <AiPanel
                  key={openPath}
                  data={transcriptData(session)}
                  outputs={session.ai_outputs ?? []}
                  running={!!aiRun?.running}
                  error={aiRun?.error ?? ""}
                  onRun={(command, input, promptName) => runAiPrompt(openPath, command, input, promptName)}
                  onDelete={(index) => change(openPath, (s) => ({ ...s, ai_outputs: (s.ai_outputs ?? []).filter((_, i) => i !== index) }))}
                />
              ),
            },
          ]}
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

/** The player's state, for the recording at `path` (stopped and at 0 when another one is loaded). */
function usePlayback(path: string | null) {
  const p = player.usePlayer();
  return p.path === path ? p : { ...p, playing: false, time: 0, duration: 0, touched: false };
}
