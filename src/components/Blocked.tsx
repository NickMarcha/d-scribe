import { useState } from "react";
import type { Blocker } from "../blockers";
import { downloadModel } from "../installed";
import { openSettings, sectionForBlocker } from "../navigation";
import { sizeNote } from "../settings/models";

/**
 * Says why a control can't do its job, with one button that goes to the fix. Shown under the
 * control when it's clicked: controls aren't disabled for missing setup, only while busy.
 */
export function Blocked({ blocker, onClose }: { blocker: Blocker; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function download(model: string) {
    setBusy(true);
    setError("");
    try {
      await downloadModel(model);
      onClose();
    } catch (e) {
      setError(`Download failed: ${e}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="blocked" role="status">
      <span>{blocker.message}</span>
      {error && <span className="blocked-error">{error}</span>}
      <div className="blocked-actions">
        {blocker.code === "model-missing" && blocker.model ? (
          <button type="button" onClick={() => download(blocker.model!)} disabled={busy}>
            {busy ? `Downloading ${blocker.model}...` : `Download ${blocker.model}${sizeNote(blocker.model)}`}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => {
              openSettings(sectionForBlocker(blocker.code));
              onClose();
            }}
          >
            Open Settings
          </button>
        )}
        <button type="button" className="link-button" onClick={onClose}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
