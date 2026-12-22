import { useLineRequest } from "../search/store";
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
import { change, edit, flushDoc, openDoc, redo, transcriptData, undo, useDoc } from "../recordings/docs";
import { nameOf, useNames } from "../people";
import { avatarHash } from "../images";
import { SpeakerPopover } from "./SpeakerPopover";
import { setSaved, useRecordings } from "../recordings/list";
import { cancelTranscription, retryTranscription, transcribe, transcribeSegment, useQueue, useSegmentRun } from "../transcribe";
import { openTab, useWorkspace, tabId } from "../workspace/store";
import * as player from "../player";
import type { SessionState } from "../types";
import "./Session.css";

type RegistryModel = { id: string };

/** The title a recording shows: its own title, or where the call was. Read people with `usePeople` to follow renames. */
export function recordingTitle(state: SessionState) {
  return state.title || placeOf(state);
}

function placeOf(state: SessionState) {
  const ids = new Set([...Object.keys(state.participants ?? {}), ...Object.keys(state.user_labels ?? {})]);
  ids.delete(state.self_user_id ?? "");
  return placeLabel({
    guild_name: state.guild_name,
    channel_name: state.channel_name,
    channel_type: state.channel_type ?? null,
    others: [...ids].map((id) => nameOf(id, state)).sort(),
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
  const queue = useQueue();
  const segmentRun = useSegmentRun();
  const playback = player.usePlayer();
  const { slots, selected, choose } = useLanguage();
  const modelRegistry = useSetting<RegistryModel[]>("model_registry") ?? [];
  const active = useWorkspace().activeTabId === tabId({ kind: "recording", path });
  const [retranscribeModelId, setRetranscribeModelId] = useState("");
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const [blocker, setBlocker] = useState<Blocker | null>(null);
  const names = useNames(state);

  const segments = state.segments;
  const place = placeOf(state);
  const audioFile = state.audio_paths?.loopback || state.audio_paths?.microphone || null;
  const isSaved = projects.some((p) => p.path === path && p.saved);
  const transcribingThis = queue.running?.path === path;
  const position = queue.waiting.indexOf(path);
  const queued = transcribingThis || position >= 0;
  const failure = queue.failed.find((f) => f.path === path)?.error;
  const noAudio = state.audio_removed === true;
  // One turn is transcribed again right away, so it can't while the queue is at work.
  const segmentBusy = noAudio || queue.running !== null || segmentRun !== null;
  const retranscribingIndex =
    segmentRun?.path === path
      ? segments.findIndex((s) => s.start_ms === segmentRun.segment.start_ms && s.end_ms === segmentRun.segment.end_ms)
      : -1;

  // The player follows the tab you look at, unless something is playing.
  useEffect(() => {
    if (active && !player.isPlaying()) player.load(path, state.audio_paths);
  }, [active, path, state.audio_paths?.loopback, state.audio_paths?.microphone]);

  const loaded = playback.path === path;
  const lineRequest = useLineRequest(path);
  const activeIndex = (() => {
    if (!loaded || !playback.touched) return null;
    const ms = playback.time * 1000;
    const i = segments.findIndex((seg) => seg.start_ms <= ms && ms < seg.end_ms);
    return i >= 0 ? i : null;
  })();

  function seekToSegment(index: number) {
    const seg = segments[index];
    if (!seg || noAudio) return;
    player.load(path, state.audio_paths);
    player.seek(seg.start_ms / 1000);
    player.play();
  }

  const speakers: Speaker[] = [
    ...new Set([...Object.keys(state.participants ?? {}), ...Object.keys(state.user_labels ?? {}), ...segments.map((s) => s.user_id)]),
  ].map((id) => ({ id, name: names(id) }));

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
    if (queued || noAudio || !selected) return;
    setStatus("");
    setBlocker(null);
    const why = await transcriptionBlocker([selected.regularModel, selected.englishModel]);
    if (why) {
      setBlocker(why);
      return;
    }
    try {
      await transcribe(path, selected);
    } catch (e) {
      setStatus(`Transcription failed: ${e}`);
    }
  }

  async function retranscribeSegment(index: number) {
    const segment = segments[index];
    if (!segment || segmentBusy || !selected) return;
    const modelId = retranscribeModelId || selected.regularModel;
    const why = await transcriptionBlocker([modelId]);
    if (why) {
      setBlocker(why);
      return;
    }
    try {
      await transcribeSegment(path, selected, segment, modelId);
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
        await flushDoc(path);
        await invoke("export_transcript", { recording: path, path: target, format });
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
              disabled={queued || noAudio}
              title={noAudio ? "The audio was deleted, so this can't be transcribed again" : undefined}
            >
              {transcribingThis ? "Transcribing..." : queued ? "Waiting to transcribe" : "Transcribe"}
            </button>
            {queued && (
              <button type="button" onClick={() => cancelTranscription(path)} title="The text so far stays">
                Cancel
              </button>
            )}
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
        {failure && !queued && (
          <div className="blocked" role="status">
            <span>Transcription failed: {failure}</span>
            <div className="blocked-actions">
              <button type="button" onClick={() => retryTranscription(path)}>
                Try again
              </button>
              <button type="button" className="link-button" onClick={() => cancelTranscription(path)}>
                Dismiss
              </button>
            </div>
          </div>
        )}
        {position >= 0 && (
          <p className="field-hint">
            {queue.paused
              ? "Waits until the call in progress is no longer being transcribed."
              : position === 0
                ? "Next in line, after the transcription that is running."
                : `Number ${position + 1} in line.`}
          </p>
        )}
        {noAudio && (
          <p className="field-hint">
            The audio of this recording was deleted to free up space. The transcript stays. Save a recording to keep its audio.
          </p>
        )}
        {state.live_model && selected && state.live_model !== selected.regularModel && !queued && !noAudio && (
          <div className="notice" role="note">
            <span>
              Transcribed while recording with {state.live_model}, a smaller model that makes more mistakes.
              Transcribe again for a better transcript with {selected.regularModel}.
            </span>
            <div className="blocked-actions">
              <button type="button" onClick={transcribeAll}>
                Transcribe again
              </button>
            </div>
          </div>
        )}
      </div>
      <Transcript
        data={transcriptData(state)}
        activeIndex={activeIndex}
        editable
        speakers={speakers}
        nameOf={names}
        avatarOf={(id) => avatarHash(id, state)}
        events={state.events}
        selfId={state.self_user_id}
        speakerMenu={(userId, close) => <SpeakerPopover path={path} rec={state} userId={userId} close={close} />}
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
        waiting={queued}
        retranscribeDisabled={segmentBusy}
        lineRequest={lineRequest}
      />
    </div>
  );
}
