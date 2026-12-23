import { Menu } from "./Menu";
import * as player from "../player";
import "./PlaybackBar.css";

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60).toString().padStart(2, "0");
  return h > 0 ? `${h}:${m.toString().padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** How far the skip buttons jump. */
const SKIP_S = 10;

/**
 * One-row player: play or pause, skip back and ahead, position, time, speed, volume, and a menu
 * for who you hear.
 */
export function PlaybackBar() {
  const p = player.usePlayer();
  const hasAudio = !!(p.files.loopback || p.files.microphone);
  return (
    <div className="playback-bar">
      <button type="button" className="playback-toggle" onClick={p.playing ? player.pause : player.play} disabled={!hasAudio} title="Play or pause (Space)">
        {p.playing ? "Pause" : "Play"}
      </button>
      <button
        type="button"
        className="playback-skip"
        onClick={() => player.skip(-SKIP_S)}
        disabled={!hasAudio}
        aria-label={`Back ${SKIP_S} seconds`}
        title={`Back ${SKIP_S} seconds (Left arrow: 5 seconds)`}
      >
        -{SKIP_S}s
      </button>
      <button
        type="button"
        className="playback-skip"
        onClick={() => player.skip(SKIP_S)}
        disabled={!hasAudio}
        aria-label={`Ahead ${SKIP_S} seconds`}
        title={`Ahead ${SKIP_S} seconds (Right arrow: 5 seconds)`}
      >
        +{SKIP_S}s
      </button>
      <input
        type="range"
        className="playback-seek"
        min={0}
        max={p.duration || 0}
        step={0.1}
        value={Math.min(p.time, p.duration || 0)}
        onChange={(e) => player.seek(parseFloat(e.target.value))}
        disabled={!hasAudio || !p.duration}
        aria-label="Position"
      />
      <span className="playback-time">
        {formatTime(p.time)} / {formatTime(p.duration)}
      </span>
      <select
        className="playback-rate"
        value={p.rate}
        onChange={(e) => player.setRate(parseFloat(e.target.value))}
        aria-label="Speed"
        title="Playback speed (Shift+< slower, Shift+> faster)"
      >
        {player.RATES.map((r) => (
          <option key={r} value={r}>
            {r}x
          </option>
        ))}
      </select>
      <div className="playback-volume">
        <button
          type="button"
          className="icon-button"
          onClick={player.toggleMute}
          aria-label={p.muted ? "Unmute" : "Mute"}
          aria-pressed={p.muted}
          title={p.muted ? "Unmute" : "Mute"}
        >
          <SpeakerIcon muted={p.muted || p.volume === 0} />
        </button>
        <input
          type="range"
          min="0"
          max="1"
          step="0.05"
          value={p.muted ? 0 : p.volume}
          onChange={(e) => player.setMasterVolume(parseFloat(e.target.value))}
          aria-label="Volume"
        />
      </div>
      <Menu label="Audio" up title="Choose who you hear and set the volume of each track">
        {() => (
          <>
            <label className="menu-field">
              Play
              <select value={p.mode} onChange={(e) => player.setMode(e.target.value as player.PlaybackMode)}>
                <option value="both">Everyone</option>
                <option value="remote">Others only</option>
                <option value="local">You only</option>
              </select>
            </label>
            <label className="menu-field">
              Others
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={p.remoteVolume}
                onChange={(e) => player.setVolume("remote", parseFloat(e.target.value))}
              />
            </label>
            <label className="menu-field">
              You
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={p.localVolume}
                onChange={(e) => player.setVolume("local", parseFloat(e.target.value))}
              />
            </label>
          </>
        )}
      </Menu>
    </div>
  );
}

/** A speaker, with waves or crossed out. */
function SpeakerIcon({ muted }: { muted: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round">
      <path d="M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z" fill="currentColor" fillOpacity="0.25" />
      {muted ? <path d="M11 6l4 4M15 6l-4 4" /> : <path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.5a6 6 0 0 1 0 9" />}
    </svg>
  );
}
