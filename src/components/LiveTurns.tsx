import { formatMs, groupBlocks } from "./transcriptOps";
import { TurnBlocks } from "./Transcript";
import type { SessionSegment } from "../types";
import { useNames } from "../people";
import "./Transcript.css";

/** The recording in progress, like the reader's "Each turn" view: every turn with its own time. */
export function LiveTurns({
  segments,
  textOf,
  transcribing,
}: {
  segments: SessionSegment[];
  textOf: (seg: SessionSegment) => string;
  /** Transcription is on, so a turn without text is still waiting for it. */
  transcribing: boolean;
}) {
  const nameOf = useNames({ segments });
  if (segments.length === 0) return <p className="transcript-empty">Nobody has spoken yet.</p>;
  return (
    <div className="transcript-read live-turns">
      <TurnBlocks
        blocks={groupBlocks(segments, nameOf)}
        startOf={(i) => segments[i].start_ms}
        line={(i) => {
          const seg = segments[i];
          const text = textOf(seg).trim();
          if (text) return text;
          return (
            <span className="reader-seg empty">
              {transcribing ? "Waiting for transcription" : `${formatMs(seg.end_ms - seg.start_ms)} of speech`}
            </span>
          );
        }}
      />
    </div>
  );
}
