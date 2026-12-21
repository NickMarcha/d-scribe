import { useState, type FormEvent } from "react";
import { getPeople, resolveName, setAlias, setRecordingAlias, type NameSource } from "../people";
import { openTab } from "../workspace/store";
import { setStatus } from "../status";
import "./People.css";

/**
 * Renames someone from a transcript: everywhere (the name you gave them), or with
 * "Only in this recording" for this one recording. Also opens their tab.
 */
export function SpeakerPopover({
  path,
  rec,
  userId,
  close,
}: {
  /** The recording, or null for the recording in progress (rename everywhere only). */
  path: string | null;
  rec: Partial<NameSource>;
  userId: string;
  close: () => void;
}) {
  const person = getPeople()[userId];
  const here = rec.speaker_aliases?.[userId] ?? "";
  const [onlyHere, setOnlyHere] = useState(!!here);
  const [value, setValue] = useState(here || person?.alias || "");
  // What they would be called with no name given.
  const plain = resolveName(userId, { ...rec, speaker_aliases: {} }, { [userId]: { ...person, alias: null } });

  async function save(e: FormEvent) {
    e.preventDefault();
    try {
      if (onlyHere && path) {
        await setRecordingAlias(path, userId, value);
      } else {
        await setAlias(userId, value);
        if (here && path) await setRecordingAlias(path, userId, "");
      }
      close();
    } catch (err) {
      setStatus(`Could not rename: ${err}`);
    }
  }

  return (
    <form className="speaker-popover" onSubmit={save}>
      <label className="speaker-popover-field">
        Name
        <input autoFocus value={value} placeholder={plain} onChange={(e) => setValue(e.target.value)} />
      </label>
      <p className="field-hint">Discord: {plain}</p>
      {path && (
        <label className="speaker-popover-check">
          <input type="checkbox" checked={onlyHere} onChange={(e) => setOnlyHere(e.target.checked)} />
          Only in this recording
        </label>
      )}
      <div className="speaker-popover-actions">
        <button
          type="button"
          onClick={() => {
            close();
            openTab({ kind: "person", userId });
          }}
        >
          Open person
        </button>
        <button type="submit" className="primary">
          Rename
        </button>
      </div>
    </form>
  );
}
