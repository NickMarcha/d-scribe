import { PlaybackBar } from "./PlaybackBar";
import { recordingTitle } from "./RecordingTab";
import { useDoc } from "../recordings/docs";
import { openTab } from "../workspace/store";
import * as player from "../player";

/** Bottom left: the one player, with the title of the recording it has loaded. */
export function PlayerBar() {
  const p = player.usePlayer();
  const doc = useDoc(p.path);
  const hasAudio = !!(p.files.loopback || p.files.microphone);
  return (
    <div className="player-bar">
      <PlaybackBar
        isPlaying={p.playing}
        onPlay={player.play}
        onPause={player.pause}
        onSeekTime={player.seek}
        playbackMode={p.mode}
        setPlaybackModeAndPlay={player.setMode}
        remoteVolume={p.remoteVolume}
        setRemoteVolume={(v) => player.setVolume("remote", v)}
        localVolume={p.localVolume}
        setLocalVolume={(v) => player.setVolume("local", v)}
        currentTime={p.time}
        duration={p.duration}
        hasAudio={hasAudio}
      />
      {p.path && doc && (
        <button
          type="button"
          className="link-button player-title"
          onClick={() => openTab({ kind: "recording", path: p.path! })}
          title="Show this recording"
        >
          {recordingTitle(doc.state)}
        </button>
      )}
    </div>
  );
}
