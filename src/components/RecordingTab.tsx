import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Transcript, type Speaker } from "./Transcript";
import { Menu } from "./Menu";
import { Blocked } from "./Blocked";
import { placeLabel } from "./RecordingsOverview";
import { requestDelete } from "./DeleteDialog";
import { useSetting } from "../settingsStore";
import { useLanguage } from "../language";
import { transcriptionBlocker, type Blocker } from "../blockers";
import { setStatus } from "../status";
import { change, edit, openDoc, redo, transcriptData, undo, useDoc } from "../recordings/docs";
import { setSaved, useRecordings } from "../recordings/list";
import { transcribe, useTranscribing } from "../transcribe";
import { openTab, useWorkspace, tabId } from "../workspace/store";
import * as player from "../player";
import type { SessionState } from "../types";
import "./Session.css";

type RegistryModel = { id: string };

/** The title a recording shows: its own title, or where the call was. */
export function recordingTitle(state: Pick<SessionState, "title" | "guild_name" | "channel_name" | "channel_type" | "user_labels" | "self_user_id">) {
  return state.title || placeOf(state);
}

function placeOf(state: Pick<SessionState, "guild_name" | "channel_name" | "channel_type" | "user_labels" | "self_user_id">) {
  return placeLabel({
    guild_name: state.guild_name,
    channel_name: state.channel_name,
    channel_type: state.channel_type ?? null,
    others: Object.entries(state.user_labels ?? {})
      .filter(([id]) => id !== state.self_user_id)
      .map(([, name]) => name)
      .sort(),
  });
}

/** One open recording: its header (title, language, Transcribe, Save, More) and transcript. */
export function RecordingTab({ path }: { path: string }) {
  const doc = useDoc(path);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    openDoc(path).catch((e) => setLoadError(String(e)));
  }, [path]);

  if (loadError) return <p className="tab-message">Could not open this recording: {loadError}</p>;
  if (!doc) return <p className="tab-message">Loading...</p>;
  return <OpenRecording path={path} state={doc.state} canUndo={doc.canUndo} canRedo={doc.canRedo} />;
}

function OpenRecording({ path, state, canUndo, canRedo }: { path: string; state: SessionState; canUndo: boolean; canRedo: boolean }) {
  const projects = useRecordings();
  const running = useTranscribing();
  const playback = player.usePlayer();
  const { slots, selected, choose } = useLanguage();
  const modelRegistry = useSetting<RegistryModel[]>("model_registry") ?? [];
  const active = useWorkspace().activeTabId === tabId({ kind: "recording", path });
  const [retranscribeModelId, setRetranscribeModelId] = useState("");
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [blocker, setBlocker] = useState<Blocker | null>(null);

  const segments = state.segments;
  const place = placeOf(state);
  const audioFile = state.audio_paths?.loopback || state.audio_paths?.microphone || null;
  const isSaved = projects.some((p) => p.path === path && p.saved);
  const busyTranscribing = running !== null;
  const transcribingThis = running?.path === path && running?.segment === null;
  const retranscribingIndex =
    running && running.path === path && running.segment
      ? segments.findIndex((s) => s.start_ms === running.segment!.start_ms && s.end_ms === running.segment!.end_ms)
      : -1;

  // The player follows the tab you look at, unless something is playing.
  useEffect(() => {
    if (active && !player.isPlaying()) player.load(path, state.audio_paths);
  }, [active, path, state.audio_paths?.loopback, state.audio_paths?.microphone]);

  const loaded = playback.path === path;
  const activeIndex = (() => {
    if (!loaded || !playback.touched) return null;
    const ms = playback.time * 1000;
    const i = segments.findIndex((seg) => seg.start_ms <= ms && ms < seg.end_ms);
    return i >= 0 ? i : null;
  })();

  function seekToSegment(index: number) {
    const seg = segments[index];
    if (!seg) return;
    player.load(path, state.audio_paths);
    player.seek(seg.start_ms / 1000);
    player.play();
  }

  const speakers: Speaker[] = (() => {
    const map = new Map<string, string>();
    for (const [id, name] of Object.entries(state.user_labels ?? {})) map.set(id, name);
    for (const seg of segments) if (!map.has(seg.user_id)) map.set(seg.user_id, seg.speaker_name ?? seg.user_id);
    return [...map].map(([id, name]) => ({ id, name }));
  })();

  function setTitle(title: string) {
    if ((state.title ?? "") === title) return;
    change(path, (s) => ({ ...s, title: title || null }));
  }

  async function saveOrUnsave(saved: boolean) {
    try {
      await setSaved(path, saved);
    } catch (e) {
      setStatus(`Could not ${saved ? "save" : "unsave"}: ${e}`);
    }
  }

  async function transcribeAll() {
    if (running || !selected) return;
    setStatus("");
    setBlocker(null);
    const why = await transcriptionBlocker([selected.regularModel, selected.englishModel]);
    if (why) {
      setBlocker(why);
      return;
    }
    try {
      await transcribe(path, selected);
      setStatus(`Transcription of ${recordingTitle(state)} is done.`);
    } catch (e) {
      setStatus(`Transcription failed: ${e}`);
    }
  }

  async function retranscribeSegment(index: number) {
    const segment = segments[index];
    if (!segment || running || !selected) return;
    const modelId = retranscribeModelId || selected.regularModel;
    const why = await transcriptionBlocker([modelId]);
    if (why) {
      setBlocker(why);
      return;
    }
    try {
      await transcribe(path, selected, { segment, modelId });
    } catch (e) {
      setStatus(`Transcription failed: ${e}`);
    }
  }

  async function exportTranscript(format: "srt" | "vtt") {
    try {
      const target = await save({
        defaultPath: `${state.session_id}.${format}`,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      });
      if (target) {
        await invoke("export_transcript", {
          path: target,
          format,
          segments: state.segments,
          texts: state.segments.map((_, i) => state.transcript_texts[i] ?? ""),
        });
        setStatus(`Exported to ${format.toUpperCase()}.`);
      }
    } catch (e) {
      setStatus(`Export failed: ${e}`);
    }
  }

  return (
    <div className="tab-page">
      <div className="session-head">
        <div className="session-head-row">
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
              <button type="button" className="session-title-text" onClick={() => setTitleDraft(state.title ?? "")} title="Click to rename">
                {state.title || place}
              </button>
              <span className="session-date">
                {state.title && `${place}, `}
                {new Date(state.created_at * 1000).toLocaleString()}
              </span>
            </span>
          )}
          <div className="session-head-actions">
            <select value={selected?.id ?? ""} onChange={(e) => choose(e.target.value)} aria-label="Language" title="Language to transcribe in">
              {slots.map((slot) => (
                <option key={slot.id} value={slot.id}>
                  {slot.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={state.transcript_texts.some((t) => t) ? "" : "primary"}
              onClick={transcribeAll}
              disabled={busyTranscribing}
            >
              {transcribingThis ? "Transcribing..." : "Transcribe"}
            </button>
            <button
              type="button"
              className={isSaved ? "active" : ""}
              onClick={() => saveOrUnsave(!isSaved)}
              title={isSaved ? "Saved. Click to unsave, so it gets deleted like other unsaved recordings." : "Keep this recording until you delete it"}
            >
              {isSaved ? "Saved" : "Save"}
            </button>
            <Menu label="More" title="Rename, export and delete">
              {(close) => (
                <>
                  <button type="button" onClick={() => { close(); setTitleDraft(state.title ?? ""); }}>
                    Rename
                  </button>
                  <button type="button" onClick={() => { close(); openTab({ kind: "recording", path }, { split: "right" }); }}>
                    Move to the side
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
                  <button type="button" className="menu-danger" onClick={() => { close(); requestDelete(path); }}>
                    Delete recording
                  </button>
                </>
              )}
            </Menu>
          </div>
        </div>
        {blocker && <Blocked blocker={blocker} onClose={() => setBlocker(null)} />}
      </div>
      <Transcript
        data={transcriptData(state)}
        activeIndex={activeIndex}
        editable
        speakers={speakers}
        onSeek={seekToSegment}
        onEdit={(next, key) => edit(path, next, key)}
        canUndo={canUndo}
        canRedo={canRedo}
        onUndo={() => undo(path)}
        onRedo={() => redo(path)}
        models={modelRegistry.map((m) => ({ id: m.id, label: m.id }))}
        retranscribeModelId={retranscribeModelId || selected?.regularModel || ""}
        onRetranscribeModelChange={setRetranscribeModelId}
        onRetranscribe={retranscribeSegment}
        retranscribingIndex={retranscribingIndex >= 0 ? retranscribingIndex : null}
        retranscribeDisabled={busyTranscribing}
      />
    </div>
  );
}
