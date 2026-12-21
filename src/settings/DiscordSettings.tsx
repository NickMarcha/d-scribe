import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { setSetting, useSetting } from "../settingsStore";
import { setStatus } from "../status";

/** The d-scribe Discord app. Used when the Client ID field is empty. Only its App Testers can connect. */
const SHARED_CLIENT_ID = "1477100857064689897";
/** The d-scribe Discord server, where people ask to be added as App Testers (#request-access). Hidden while empty. */
const ACCESS_REQUEST_URL = "https://discord.gg/WPvhz8x7SF";

/** Connecting to Discord, with the shared app or your own Client ID. */
export function DiscordSettings() {
  const clientId = useSetting<string>("client_id") ?? "";
  const [showInstructions, setShowInstructions] = useState(false);

  async function connect() {
    setStatus("Connecting...");
    try {
      await invoke("discord_rpc_connect", { clientId: clientId.trim() || SHARED_CLIENT_ID });
      setStatus("Connected. Join a voice channel to start recording.");
    } catch (e) {
      setStatus(`Connection failed: ${e}`);
    }
  }

  return (
    <>
      <p className="settings-hint">
        By default d-scribe uses its own Discord app. Discord only lets accounts on that app&apos;s tester list
        connect, so you need to ask for access first.
        {ACCESS_REQUEST_URL && (
          <>
            {" "}
            <button type="button" className="link-button" onClick={() => openUrl(ACCESS_REQUEST_URL)}>
              Request access on the d-scribe Discord
            </button>
          </>
        )}
      </p>
      <div className="button-row">
        <button type="button" className="primary" onClick={connect}>
          Connect to Discord
        </button>
      </div>

      <h3 className="settings-subsection">Your own Discord app</h3>
      <div className="form-group">
        <label htmlFor="client-id">Client ID (optional)</label>
        <input
          id="client-id"
          type="text"
          value={clientId}
          onChange={(e) => setSetting("client_id", e.target.value)}
          placeholder="Leave empty to use the d-scribe app"
        />
      </div>
      <button type="button" className="link-button" onClick={() => setShowInstructions(!showInstructions)}>
        {showInstructions ? "Hide" : "Show"} how to make your own Discord app
      </button>
      {showInstructions && (
        <div className="instructions">
          <ol>
            <li>
              Go to{" "}
              <button type="button" className="link-button" onClick={() => openUrl("https://discord.com/developers/applications")}>
                Discord Developer Portal
              </button>
            </li>
            <li>Click &quot;New Application&quot; and give it a name, for example &quot;d-scribe&quot;.</li>
            <li>
              Open the &quot;OAuth2&quot; page. Turn on <strong>Public Client</strong> and save.
            </li>
            <li>
              On the same page, add <code>https://localhost</code> under Redirects and save.
            </li>
            <li>
              Copy the <strong>Client ID</strong> from the &quot;OAuth2&quot; page and paste it above.
            </li>
            <li>Click Connect to Discord and approve the popup in Discord.</li>
            <li>
              If Discord says the app is not allowed to use these permissions, open &quot;App Testers&quot; in the
              Developer Portal and add your Discord account.
            </li>
          </ol>
        </div>
      )}
    </>
  );
}
