import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  deleteSegment,
  formatMs,
  groupBlocks,
  mergeWithNext,
  setSpeaker,
  setText,
  splitSegment,
  type TranscriptData,
} from "./transcriptOps";
import { setSetting, useSetting } from "../settingsStore";
import { Menu } from "./Menu";
import { copyText, openContextMenu } from "./ContextMenu";
import { Avatar } from "./Avatar";
import { avatarHash } from "../images";
import { callNotes, placeNotes, type CallNote } from "./callNotes";
import type { CallEvent } from "../types";
import { hasAllWords, wordRanges, words } from "../search/words";
import type { LineRequest } from "../search/store";
import "./Transcript.css";

export interface Speaker {
  id: string;
  name: string;
}

interface TranscriptProps {
  data: TranscriptData;
  activeIndex: number | null;
  /** False while recording: read view only. */
  editable: boolean;
  speakers: Speaker[];
  /** The name a speaker shows under. */
  nameOf: (userId: string) => string;
  /** Content of the small panel that opens from a speaker's name (renaming them). */
  speakerMenu?: (userId: string, close: () => void) => ReactNode;
  /** The picture someone had in this recording (an avatar hash). */
  avatarOf?: (userId: string) => string | null;
  /** Joins, leaves and mutes, shown as lines between the blocks. */
  events?: CallEvent[];
  /** You: your own mutes are shown from a few seconds on, since your microphone is left out then. */
  selfId?: string | null;
  onSeek: (index: number) => void;
  /** `coalesceKey` groups consecutive edits (typing in one segment) into one undo step. */
  onEdit: (next: TranscriptData, coalesceKey?: string) => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  models: { id: string; label: string }[];
  retranscribeModelId: string;
  onRetranscribeModelChange: (id: string) => void;
  onRetranscribe: (index: number) => void;
  retranscribingIndex: number | null;
  /** True while another transcription runs, so whisper isn't started twice. */
  retranscribeDisabled: boolean;
  /** Being transcribed, or in line for it. */
  waiting?: boolean;
  /** From a search result: show this line with the search text found in the reader. */
  lineRequest?: LineRequest;
}

export function Transcript(props: TranscriptProps) {
  const { data, activeIndex, editable } = props;
  const [mode, setMode] = useState<string>("read");
  const [query, setQuery] = useState("");
  /** Position in `matches` of the search result being shown. */
  const [searchPos, setSearchPos] = useState(0);
  const view = editable ? mode : "read";
  const layout: ReaderLayout = useSetting<ReaderLayout>("reader_layout") ?? "turns";
  const rowRefs = useRef(new Map<number, HTMLElement>());
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (activeIndex === null) return;
    // Don't move the view while someone is typing in it.
    if (bodyRef.current?.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA") return;
    rowRefs.current.get(activeIndex)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, view]);

  // Segments with every word of the search query, in order.
  const matches = useMemo(() => {
    const ws = words(query);
    if (ws.length === 0) return [];
    return data.segments.map((_, i) => i).filter((i) => hasAllWords(data.texts[i] ?? "", ws));
  }, [query, data]);
  const currentMatch = matches.length > 0 ? matches[Math.min(searchPos, matches.length - 1)] : null;

  // Show the first match while typing.
  useEffect(() => {
    setSearchPos(0);
  }, [query]);

  // A line asked for from the search tab: fill in the search, then go to that line's match.
  const pendingLine = useRef<LineRequest | null>(null);
  const { lineRequest } = props;
  useEffect(() => {
    if (!lineRequest) return;
    pendingLine.current = lineRequest;
    setMode("read");
    setQuery(lineRequest.query);
  }, [lineRequest]);
  useEffect(() => {
    const want = pendingLine.current;
    if (!want || query !== want.query || view !== "read") return;
    pendingLine.current = null;
    const pos = matches.indexOf(want.index);
    if (pos >= 0) setSearchPos(pos);
    rowRefs.current.get(want.index)?.scrollIntoView({ block: "center" });
  }, [matches, query, view]);
  useEffect(() => {
    if (currentMatch !== null && view === "read") rowRefs.current.get(currentMatch)?.scrollIntoView({ block: "center" });
  }, [currentMatch, view]);

  function jumpMatch(delta: number) {
    if (matches.length === 0) return;
    setSearchPos((p) => (Math.min(p, matches.length - 1) + delta + matches.length) % matches.length);
  }

  const setRowRef = (i: number) => (el: HTMLElement | null) => {
    if (el) rowRefs.current.set(i, el);
    else rowRefs.current.delete(i);
  };

  /** One line as text: time, name and words. */
  const lineText = (i: number) =>
    `[${formatMs(data.segments[i].start_ms)}] ${props.nameOf(data.segments[i].user_id)}: ${(data.texts[i] ?? "").trim()}`;

  /** Right-click on a line in the reader. */
  const lineMenu = (i: number, close: () => void) => {
    const text = (data.texts[i] ?? "").trim();
    const busy = props.retranscribingIndex !== null || props.retranscribeDisabled;
    return (
      <>
        <button type="button" onClick={() => { close(); props.onSeek(i); }}>
          Play from here
        </button>
        {text && (
          <>
            <button type="button" onClick={() => { close(); copyText(text, "Copied the line"); }}>
              Copy text
            </button>
            <button type="button" onClick={() => { close(); copyText(lineText(i), "Copied the line"); }}>
              Copy with name and time
            </button>
          </>
        )}
        {editable && (
          <>
            <div className="menu-separator" />
            <button type="button" disabled={busy} onClick={() => { close(); props.onRetranscribe(i); }}>
              Transcribe this line again
            </button>
            <button type="button" onClick={() => { close(); setMode("edit"); }}>
              Edit transcript
            </button>
          </>
        )}
      </>
    );
  };

  /** Right-click on the reader outside a line. */
  const transcriptMenu = (close: () => void) => {
    const lines = data.segments.map((_, i) => i).filter((i) => (data.texts[i] ?? "").trim());
    return (
      <button
        type="button"
        disabled={lines.length === 0}
        onClick={() => { close(); copyText(lines.map(lineText).join("\n"), "Copied the transcript"); }}
      >
        Copy transcript
      </button>
    );
  };

  function onKeyDown(e: KeyboardEvent) {
    if (view !== "edit" || !(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "z" && !e.shiftKey) {
      e.preventDefault();
      props.onUndo();
    } else if (key === "y" || (key === "z" && e.shiftKey)) {
      e.preventDefault();
      props.onRedo();
    }
  }

  return (
    <div className="transcript" onKeyDown={onKeyDown}>
      <div className="transcript-toolbar">
        {editable && (
          <div className="transcript-tabs">
            <button className={view === "read" ? "active" : ""} onClick={() => setMode("read")}>
              Read
            </button>
            <button className={view === "edit" ? "active" : ""} onClick={() => setMode("edit")}>
              Edit
            </button>
          </div>
        )}
        {view === "read" ? (
          <ReaderSearch
            query={query}
            setQuery={setQuery}
            count={matches.length}
            position={Math.min(searchPos, Math.max(0, matches.length - 1))}
            onJump={jumpMatch}
          >
            <label className="transcript-model">
              Show
              <select value={layout} onChange={(e) => setSetting("reader_layout", e.target.value)}>
                <option value="turns">Each turn</option>
                <option value="grouped">Grouped</option>
              </select>
            </label>
          </ReaderSearch>
        ) : (
          <div className="transcript-tools">
            <button onClick={props.onUndo} disabled={!props.canUndo} title="Ctrl+Z">
              Undo
            </button>
            <button onClick={props.onRedo} disabled={!props.canRedo} title="Ctrl+Y">
              Redo
            </button>
            {props.models.length > 0 && (
              <label className="transcript-model">
                Re-transcribe with
                <select value={props.retranscribeModelId} onChange={(e) => props.onRetranscribeModelChange(e.target.value)}>
                  {props.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
      </div>

      <div
        className={`transcript-body${view === "read" ? " transcript-read" : ""}`}
        ref={bodyRef}
        onContextMenu={view === "read" ? (e) => openContextMenu(e, transcriptMenu) : undefined}
      >
        {data.segments.length === 0 ? (
          <p className="transcript-empty">No segments yet.</p>
        ) : view === "read" ? (
          <Reader
            data={data}
            activeIndex={activeIndex}
            onSeek={props.onSeek}
            setRowRef={setRowRef}
            query={query.trim()}
            currentMatch={currentMatch}
            layout={layout}
            nameOf={props.nameOf}
            speakerMenu={props.speakerMenu}
            avatarOf={props.avatarOf}
            events={props.events}
            selfId={props.selfId}
            lineMenu={lineMenu}
            waiting={props.waiting}
          />
        ) : (
          <Editor {...props} setRowRef={setRowRef} />
        )}
      </div>
    </div>
  );
}

/** Search box with a match count and previous/next (also Shift+Enter / Enter). */
function ReaderSearch({
  query,
  setQuery,
  count,
  position,
  onJump,
  children,
}: {
  children?: ReactNode;
  query: string;
  setQuery: (q: string) => void;
  count: number;
  position: number;
  onJump: (delta: number) => void;
}) {
  return (
    <div className="transcript-search">
      <input
        type="search"
        placeholder="Search transcript"
        aria-label="Search this transcript"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onJump(e.shiftKey ? -1 : 1);
          }
        }}
      />
      {query.trim() && (
        <>
          <span className="transcript-search-count">{count === 0 ? "No matches" : `${position + 1} of ${count}`}</span>
          <button type="button" onClick={() => onJump(-1)} disabled={count < 2} title="Previous match (Shift+Enter)">
            Previous
          </button>
          <button type="button" onClick={() => onJump(1)} disabled={count < 2} title="Next match (Enter)">
            Next
          </button>
        </>
      )}
      {children}
    </div>
  );
}

/** `text` with the words of `query` marked, in a line that holds them all. */
export function highlight(text: string, query: string, current = false): ReactNode {
  const ws = words(query);
  if (!hasAllWords(text, ws)) return text;
  const parts: ReactNode[] = [];
  let from = 0;
  for (const [start, end] of wordRanges(text, ws)) {
    if (start > from) parts.push(text.slice(from, start));
    parts.push(
      <mark key={start} className={current ? "current" : undefined}>
        {text.slice(start, end)}
      </mark>,
    );
    from = end;
  }
  parts.push(text.slice(from));
  return parts;
}

/** After a text the model wasn't sure of. Not part of the text: left out of copies and exports. */
export function MaybeWrong() {
  return (
    <span className="reader-unsure" title="The model wasn't sure of these words">
      may be wrong{" "}
    </span>
  );
}

/** In the grouped view, a pause longer than this starts a new paragraph. */
const PARAGRAPH_GAP_MS = 20_000;

/** Each turn on its own line with its time, or a speaker's turns joined into paragraphs. */
export type ReaderLayout = "turns" | "grouped";

function Reader({
  data,
  waiting,
  activeIndex,
  onSeek,
  setRowRef,
  query,
  currentMatch,
  layout,
  nameOf,
  speakerMenu,
  avatarOf,
  events,
  selfId,
  lineMenu,
}: {
  waiting?: boolean;
  data: TranscriptData;
  activeIndex: number | null;
  onSeek: (i: number) => void;
  setRowRef: (i: number) => (el: HTMLElement | null) => void;
  query: string;
  /** Segment of the search result being shown; its matches stand out. */
  currentMatch: number | null;
  layout: ReaderLayout;
  nameOf: (userId: string) => string;
  speakerMenu?: (userId: string, close: () => void) => ReactNode;
  avatarOf?: (userId: string) => string | null;
  events?: CallEvent[];
  selfId?: string | null;
  /** Right-click on a line. */
  lineMenu: (i: number, close: () => void) => ReactNode;
}) {
  // Once there is text, leave out segments without any (silence, noise).
  const hasText = data.texts.some((t) => t?.trim());
  const blocks = useMemo(() => {
    const keep = data.segments.map((_, i) => i).filter((i) => !hasText || (data.texts[i] ?? "").trim());
    const grouped = groupBlocks(keep.map((i) => data.segments[i]), nameOf).map((b) => ({ ...b, indices: b.indices.map((j) => keep[j]) }));
    if (layout === "turns") return grouped;
    // Start a new paragraph after a long pause, so a speaker's lines don't run together for minutes.
    return grouped.flatMap((b) => {
      const parts = [{ ...b, indices: [b.indices[0]] }];
      for (const i of b.indices.slice(1)) {
        const last = parts[parts.length - 1];
        const prev = data.segments[last.indices[last.indices.length - 1]];
        if (data.segments[i].start_ms - prev.end_ms > PARAGRAPH_GAP_MS) parts.push({ ...b, startMs: data.segments[i].start_ms, indices: [i] });
        else last.indices.push(i);
      }
      return parts;
    });
  }, [data.segments, data.texts, hasText, layout, nameOf]);
  const placed = useMemo(() => {
    const endMs = Math.max(0, ...data.segments.map((s) => s.end_ms));
    return placeNotes(blocks, callNotes(events ?? [], nameOf, endMs, selfId), (i) => data.segments[i].start_ms);
  }, [blocks, events, nameOf, data.segments, selfId]);
  const head = (block: { userId: string; speaker: string }) => <SpeakerName block={block} menu={speakerMenu} avatar={avatarOf?.(block.userId)} />;

  const segment = (i: number) => {
    const text = (data.texts[i] ?? "").trim();
    const seg = data.segments[i];
    return (
      <span
        key={i}
        ref={setRowRef(i)}
        className={`reader-seg${activeIndex === i ? " active" : ""}${text ? "" : " empty"}`}
        onClick={() => onSeek(i)}
        onContextMenu={(e) => openContextMenu(e, (close) => lineMenu(i, close))}
        title={`${formatMs(seg.start_ms)} to ${formatMs(seg.end_ms)}`}
      >
        {text ? highlight(text, query, i === currentMatch) : `${formatMs(seg.end_ms - seg.start_ms)} of speech`}{" "}
        {text && seg.unsure && <MaybeWrong />}
      </span>
    );
  };

  return (
    <>
      {!hasText && !waiting && <p className="transcript-empty">Not transcribed yet. Pick a language and click Transcribe.</p>}
      {layout === "turns" ? (
        <TurnBlocks
          blocks={placed.blocks}
          startOf={(i) => data.segments[i].start_ms}
          line={segment}
          head={head}
          notesBefore={(i) => placed.before.get(i)}
        />
      ) : (
        placed.blocks.map((block) => (
          <Fragment key={block.indices[0]}>
            <Notes notes={placed.before.get(block.indices[0])} />
            <section className="reader-block">
              <div className="reader-head">
                {head(block)}
                <span className="reader-time">{formatMs(data.segments[block.indices[0]].start_ms)}</span>
              </div>
              <p className="reader-text">{block.indices.map(segment)}</p>
            </section>
          </Fragment>
        ))
      )}
      <Notes notes={placed.after} />
    </>
  );
}

/**
 * Every turn on its own line with its time; the speaker's name once per run of their turns.
 * Used by the reader's "Each turn" view and by the recording in progress.
 */
export function TurnBlocks<B extends { userId: string; speaker: string; indices: number[] }>({
  blocks,
  startOf,
  line,
  head = (block) => <SpeakerName block={block} />,
  notesBefore,
}: {
  blocks: B[];
  startOf: (i: number) => number;
  line: (i: number) => ReactNode;
  /** The speaker's name above their turns. */
  head?: (block: B) => ReactNode;
  /** Lines (joined, left, muted) to show before the block that starts at this index. */
  notesBefore?: (i: number) => CallNote[] | undefined;
}) {
  return (
    <>
      {blocks.map((block) => (
        <Fragment key={block.indices[0]}>
          <Notes notes={notesBefore?.(block.indices[0])} />
          <section className="reader-block">
            <div className="reader-head">{head(block)}</div>
            {block.indices.map((i) => (
              <div key={i} className="reader-turn">
                <span className="reader-time">{formatMs(startOf(i))}</span>
                <p className="reader-text">{line(i)}</p>
              </div>
            ))}
          </section>
        </Fragment>
      ))}
    </>
  );
}

/** Someone joined, left or was muted: a quiet line between blocks. */
function Notes({ notes }: { notes?: CallNote[] }) {
  if (!notes?.length) return null;
  return (
    <>
      {notes.map((n, k) => (
        <p key={k} className="reader-note">
          {n.text}
        </p>
      ))}
    </>
  );
}

/**
 * A speaker's picture and name; with `menu`, the name is a button that opens it (rename, open
 * the person). `avatar` is the picture's hash in this recording; without it, their latest one.
 */
function SpeakerName({
  block,
  menu,
  avatar,
}: {
  block: { userId: string; speaker: string };
  menu?: (userId: string, close: () => void) => ReactNode;
  avatar?: string | null;
}) {
  const picture = <Avatar userId={block.userId} name={block.speaker} hash={avatar ?? avatarHash(block.userId)} />;
  if (!menu)
    return (
      <span className="reader-speaker">
        {picture}
        <span className="reader-speaker-name">{block.speaker}</span>
      </span>
    );
  return (
    <div className="reader-speaker" onContextMenu={(e) => openContextMenu(e, (close) => menu(block.userId, close))}>
      {picture}
      <Menu label={block.speaker} align="left" title="Rename or open this person">
        {(close) => menu(block.userId, close)}
      </Menu>
    </div>
  );
}

function Editor(props: TranscriptProps & { setRowRef: (i: number) => (el: HTMLElement | null) => void }) {
  const { data, activeIndex, speakers, onEdit, setRowRef, retranscribingIndex } = props;
  const carets = useRef(new Map<number, number>());
  const [, forceRender] = useState(0);

  function trackCaret(i: number, el: HTMLTextAreaElement) {
    carets.current.set(i, el.selectionStart);
    forceRender((n) => n + 1);
  }

  function split(i: number) {
    const at = carets.current.get(i) ?? 0;
    onEdit(splitSegment(data, i, at));
    carets.current.clear();
  }

  return (
    <>
      {data.segments.map((seg, i) => {
        const text = data.texts[i] ?? "";
        const caret = carets.current.get(i) ?? 0;
        const canSplit = caret > 0 && caret < text.length;
        const busy = retranscribingIndex !== null;
        return (
          <div key={i} ref={setRowRef(i)} className={`editor-row${activeIndex === i ? " active" : ""}`}>
            <div className="editor-row-head">
              <button className="editor-time" onClick={() => props.onSeek(i)} title="Play from here">
                {formatMs(seg.start_ms)}
              </button>
              {seg.unsure && text.trim() && <MaybeWrong />}
              <select
                className="editor-speaker"
                value={seg.user_id}
                onChange={(e) => {
                  const speaker = speakers.find((s) => s.id === e.target.value);
                  onEdit(setSpeaker(data, i, e.target.value, speaker?.name ?? null));
                }}
              >
                {speakers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {props.nameOf(s.id)}
                  </option>
                ))}
              </select>
              <div className="editor-actions">
                <button onClick={() => split(i)} disabled={busy || !canSplit} title="Split at the cursor (Ctrl+Enter)">
                  Split
                </button>
                <button
                  onClick={() => onEdit(mergeWithNext(data, i))}
                  disabled={busy || i === data.segments.length - 1}
                  title="Join with the next segment"
                >
                  Merge down
                </button>
                <button onClick={() => props.onRetranscribe(i)} disabled={busy || props.retranscribeDisabled}>
                  {retranscribingIndex === i ? "Transcribing..." : "Re-transcribe"}
                </button>
                <button className="editor-delete" onClick={() => onEdit(deleteSegment(data, i))} disabled={busy}>
                  Delete
                </button>
              </div>
            </div>
            <textarea
              className="editor-text"
              value={text}
              placeholder="No text yet"
              rows={1}
              onChange={(e) => {
                onEdit(setText(data, i, e.target.value), `text-${i}`);
                trackCaret(i, e.target);
              }}
              onSelect={(e) => trackCaret(i, e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  trackCaret(i, e.currentTarget);
                  split(i);
                }
              }}
            />
          </div>
        );
      })}
    </>
  );
}
