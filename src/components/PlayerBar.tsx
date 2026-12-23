import { PlaybackBar } from "./PlaybackBar";
import { recordingTitle } from "./RecordingTab";
import { useDoc } from "../recordings/docs";
import { openTab } from "../workspace/store";
import * as player from "../player";

/** Bottom left: the one player, with the title of the recording it has loaded. */
export function PlayerBar() {
  const p = player.usePlayer();
  const doc = useDoc(p.path);
  return (
    <div className="player-bar">
      <PlaybackBar />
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
