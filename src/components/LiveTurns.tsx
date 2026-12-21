import { formatMs } from "./transcriptOps";
import type { SessionSegment } from "../types";
import "./Transcript.css";

/**
 * The recording in progress, one turn per row with its own time. Unlike the reader, turns are
 * never joined: while recording you want to see each one arrive.
 */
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
  if (segments.length === 0) return <p className="transcript-empty">Nobody has spoken yet.</p>;
  return (
    <div className="transcript live-turns">
      {segments.map((seg) => {
        const text = textOf(seg).trim();
        return (
          <section key={`${seg.start_ms}-${seg.end_ms}`} className="reader-block">
            <div className="reader-meta">
              <span className="reader-speaker">{seg.speaker_name ?? seg.user_id}</span>
              <span className="reader-time">{formatMs(seg.start_ms)}</span>
            </div>
            <p className="reader-text">
              {text ? (
                text
              ) : (
                <span className="reader-seg empty">
                  {transcribing ? "Waiting for transcription" : `${formatMs(seg.end_ms - seg.start_ms)} of speech`}
                </span>
              )}
            </p>
          </section>
        );
      })}
    </div>
  );
}
