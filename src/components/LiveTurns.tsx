import { formatMs, groupBlocks } from "./transcriptOps";
import { MaybeWrong, TurnBlocks } from "./Transcript";
import type { SessionSegment } from "../types";
import { useNames } from "../people";
import "./Transcript.css";

/** The recording in progress, like the reader's "Each turn" view: every turn with its own time. */
export function LiveTurns({
  segments,
  textOf,
  unsure,
  transcribing,
}: {
  segments: SessionSegment[];
  /** The turn's text; "" when transcription heard no words, undefined while it hasn't got there. */
  textOf: (seg: SessionSegment) => string | undefined;
  /** The turn's text may be wrong. */
  unsure: (seg: SessionSegment) => boolean | undefined;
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
          const text = textOf(seg);
          if (text?.trim()) {
            return (
              <>
                {text.trim()} {unsure(seg) && <MaybeWrong />}
              </>
            );
          }
          const waiting = transcribing && text === undefined;
          return (
            <span className="reader-seg empty">
              {waiting ? "Waiting for transcription" : text === "" ? "No words heard" : `${formatMs(seg.end_ms - seg.start_ms)} of speech`}
            </span>
          );
        }}
      />
    </div>
  );
}
