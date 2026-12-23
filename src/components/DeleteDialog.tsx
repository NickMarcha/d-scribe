import { createStore } from "../store";
import { closeDoc } from "../recordings/docs";
import { deleteRecording } from "../recordings/list";
import { closeRef } from "../workspace/store";
import { setStatus } from "../status";
import * as player from "../player";

/** The recording waiting for "Delete recording?" to be answered. One dialog for the whole window. */
const target = createStore<string | null>(null);

export function requestDelete(path: string) {
  target.set(path);
}

export function DeleteDialog() {
  const path = target.use();
  if (!path) return null;

  async function confirm() {
    if (!path) return;
    try {
      player.unload(path);
      closeRef({ kind: "recording", path });
      await closeDoc(path);
      await deleteRecording(path);
      target.set(null);
      setStatus("Recording deleted.");
    } catch (e) {
      setStatus(`Delete failed: ${e}`);
    }
  }

  return (
    <div className="delete-modal-overlay" onClick={() => target.set(null)}>
      <div className="delete-modal" role="dialog" aria-label="Delete recording?" onClick={(e) => e.stopPropagation()}>
        <h4>Delete recording?</h4>
        <p>This deletes its folder: the transcript, notes and audio.</p>
        <div className="delete-modal-actions">
          <button type="button" onClick={() => target.set(null)}>
            Cancel
          </button>
          <button type="button" className="delete-confirm-btn" onClick={confirm}>
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}
