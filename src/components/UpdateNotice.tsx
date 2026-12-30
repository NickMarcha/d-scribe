import { requestUpdate, useMirroredUpdate, useUpdate, type UpdateState } from "../updater";

function InstallButton() {
  return (
    <button type="button" onClick={() => requestUpdate("install")}>
      Install and restart
    </button>
  );
}

function progress(state: UpdateState): string | null {
  if (state.phase === "downloading") return `Downloading update${state.percent !== null ? ` ${state.percent}%` : ""}`;
  if (state.phase === "installing") return "Installing update";
  return null;
}

/** Toolbar notice: shown only when an update is available or installing. */
export function UpdateNotice() {
  const state = useUpdate();
  if (!state.version) return null;
  const doing = progress(state);
  if (doing) return <div className="update-notice">{doing}</div>;
  return (
    <div className="update-notice">
      {state.error ? (
        <span className="update-notice--error">{state.error}</span>
      ) : (
        <span>Version {state.version} is available{state.external && "."}</span>
      )}
      {state.external ? <span>Update it with your package manager.</span> : <InstallButton />}
    </div>
  );
}

/** "Check for updates", its result and the install button, for Settings. */
export function UpdateCheck() {
  const state = useMirroredUpdate();
  const doing = progress(state);
  return (
    <span className="update-check">
      <button
        type="button"
        className="link-button"
        onClick={() => requestUpdate("check")}
        disabled={doing !== null || state.phase === "checking"}
      >
        Check for updates
      </button>
      {state.phase === "checking" && <span>Checking...</span>}
      {state.phase === "latest" && <span>You have the latest version.</span>}
      {doing && <span>{doing}</span>}
      {state.version && state.phase === "idle" && (
        <>
          <span>Version {state.version} is available.</span>
          {state.external ? <span>Update it with your package manager.</span> : <InstallButton />}
        </>
      )}
      {state.error && <span className="update-check--error">{state.error}</span>}
    </span>
  );
}
