import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openOutside } from "../openOutside";
import { setSetting, useSetting } from "../settingsStore";
import { setStatus } from "../status";
import "../components/Session.css";

/** The d-scribe Discord app. Used when the Client ID field is empty. Only its App Testers can connect. */
const SHARED_CLIENT_ID = "1477100857064689897";
/** The d-scribe Discord server, where people ask to be added as App Testers (#request-access). Hidden while empty. */
const ACCESS_REQUEST_URL = "https://discord.gg/WPvhz8x7SF";

/** A Discord account d-scribe has a login for. */
interface SavedAccount {
  id: string;
  username: string;
  connected: boolean;
}

/** The accounts d-scribe can connect as. It follows whichever one is active in Discord. */
function Accounts() {
  const [accounts, setAccounts] = useState<SavedAccount[]>([]);
  const [waiting, setWaiting] = useState<string | null>(null);

  async function read() {
    try {
      setAccounts((await invoke<SavedAccount[] | null>("discord_accounts")) ?? []);
      setWaiting((await invoke<{ account_without_login: string | null }>("discord_rpc_connection_state")).account_without_login ?? null);
    } catch (e) {
      console.error("Could not read the Discord accounts:", e);
    }
  }
  useEffect(() => {
    read();
    const id = setInterval(read, 2000);
    return () => clearInterval(id);
  }, []);

  async function forget(account: SavedAccount) {
    try {
      await invoke("forget_discord_account", { id: account.id });
    } catch (e) {
      setStatus(`Could not remove ${account.username}: ${e}`);
    }
    read();
  }

  return (
    <>
      {waiting && (
        <div className="notice" role="note">
          Discord is signed in as {waiting}, which isn&apos;t connected yet. Connect it with the button above.
        </div>
      )}
      {accounts.length > 0 && (
        <>
          <h3 className="settings-subsection">Your accounts</h3>
          <span className="field-hint">
            If you switch between accounts in Discord, connect each of them once. d-scribe then follows the one you
            switch to.
          </span>
          <ul className="account-list">
            {accounts.map((a) => (
              <li key={a.id}>
                <span>{a.username || a.id}</span>
                {a.connected && <span className="field-hint">Connected</span>}
                <button type="button" onClick={() => forget(a)} aria-label={`Remove ${a.username || a.id}`}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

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
            <button type="button" className="link-button" onClick={() => openOutside(ACCESS_REQUEST_URL)}>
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
      <Accounts />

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
              <button type="button" className="link-button" onClick={() => openOutside("https://discord.com/developers/applications")}>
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
