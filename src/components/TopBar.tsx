import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { UpdateNotice, type Updater } from "./UpdateNotice";
import { setAutoRecord, setAutoTranscribe, useAutoRecord, useAutoTranscribe } from "../automation";
import { toggleSidebar, togglePanel, useWorkspace } from "../workspace/store";
import { openSettings } from "../navigation";
import logo from "../assets/logo.png";
import { resolveName, usePeople } from "../people";
import type { Participant } from "../types";

type DiscordState = "InVoice" | "Idle" | "Disconnected";
type ChannelInfo = {
  guild_name?: string | null;
  channel_name?: string | null;
  self_user_id?: string | null;
  participants?: Record<string, Participant>;
};

/**
 * The window's title bar (the system one is off): app name, panel buttons, Discord status, the
 * Auto-record and Auto-transcribe switches, Settings, and the window buttons. Drag its empty parts
 * to move the window; double-click to maximize.
 */
export function TopBar({ updater }: { updater: Updater }) {
  const ws = useWorkspace();
  const autoRecord = useAutoRecord();
  const autoTranscribe = useAutoTranscribe();
  // In a narrow window the columns open as overlays, so "on" means the overlay is open.
  const sidebarShown = ws.narrow ? ws.overlay === "sidebar" : ws.sidebarOpen;
  const panelShown = ws.narrow ? ws.overlay === "details" : ws.panelOpen;
  return (
    <header className="app-toolbar" data-tauri-drag-region>
      <button
        type="button"
        className={`icon-button${sidebarShown ? " active" : ""}`}
        onClick={toggleSidebar}
        aria-pressed={sidebarShown}
        aria-label="Sidebar"
        title={`${sidebarShown ? "Hide" : "Show"} the sidebar (Ctrl+B)`}
      >
        <PanelIcon side="left" />
      </button>
      <span className="app-name" data-tauri-drag-region>
        <img className="app-logo" src={logo} alt="" width={20} height={20} draggable={false} data-tauri-drag-region />
        d-scribe
      </span>
      <div className="toolbar-right" data-tauri-drag-region>
        <label className="switch" title="Record every call you join with someone else">
          <input type="checkbox" role="switch" checked={autoRecord} onChange={(e) => setAutoRecord(e.target.checked)} />
          Auto-record
        </label>
        <label className="switch" title="Transcribe recordings while they record, also automatic ones">
          <input type="checkbox" role="switch" checked={autoTranscribe} onChange={(e) => setAutoTranscribe(e.target.checked)} />
          Auto-transcribe
        </label>
        <UpdateNotice updater={updater} />
        <DiscordStatus />
        <button type="button" onClick={() => openSettings()} title="Settings (Ctrl+,)">
          Settings
        </button>
        <button
          type="button"
          className={`icon-button${panelShown ? " active" : ""}`}
          onClick={togglePanel}
          aria-pressed={panelShown}
          aria-label="Details"
          title={`${panelShown ? "Hide" : "Show"} speakers, stats and AI (Ctrl+Alt+B)`}
        >
          <PanelIcon side="right" />
        </button>
        <WindowButtons />
      </div>
    </header>
  );
}

/**
 * Minimize, maximize and close, for a window without the system title bar. Close on the main
 * window hides it to the tray; on the settings window it closes it.
 */
export function WindowButtons({ maximize = true, closeTitle = "Close to the tray" }: { maximize?: boolean; closeTitle?: string }) {
  return (
    <div className="window-buttons">
      <button type="button" aria-label="Minimize" title="Minimize" onClick={() => getCurrentWindow().minimize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 5.5h8" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
      {maximize && (
        <button type="button" aria-label="Maximize" title="Maximize" onClick={() => getCurrentWindow().toggleMaximize()}>
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="1.5" y="1.5" width="7" height="7" fill="none" stroke="currentColor" strokeWidth="1.2" />
          </svg>
        </button>
      )}
      <button type="button" className="window-close" aria-label="Close" title={closeTitle} onClick={() => getCurrentWindow().close()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.2" />
        </svg>
      </button>
    </div>
  );
}

function DiscordStatus() {
  const [state, setState] = useState<DiscordState | null>(null);
  const [running, setRunning] = useState(false);
  /** Discord is signed in as this account, which hasn't been connected yet. */
  const [newAccount, setNewAccount] = useState<string | null>(null);
  const [channel, setChannel] = useState<ChannelInfo | null>(null);

  useEffect(() => {
    async function check() {
      try {
        const result = await invoke<{ state: DiscordState; discord_running: boolean; account_without_login: string | null }>(
          "discord_rpc_connection_state",
        );
        setState(result.state);
        setNewAccount(result.account_without_login ?? null);
        setRunning(result.discord_running);
        setChannel(result.state === "InVoice" ? ((await invoke<ChannelInfo | null>("get_channel_info_command")) ?? null) : null);
      } catch {
        setState("Disconnected");
        setRunning(false);
        setChannel(null);
      }
    }
    check();
    const id = setInterval(check, 3000);
    return () => clearInterval(id);
  }, []);

  const all = usePeople();
  const nameOf = (id: string) => resolveName(id, { participants: channel?.participants }, all);
  const others = Object.keys(channel?.participants ?? {})
    .filter((id) => id !== channel?.self_user_id)
    .map(nameOf);
  const rows: [string, string][] = [];
  if (channel?.self_user_id) rows.push(["You", nameOf(channel.self_user_id)]);
  if (channel?.guild_name) rows.push(["Server", channel.guild_name]);
  if (channel?.channel_name) rows.push(["Channel", channel.channel_name]);
  else if (others.length > 0) rows.push(["Call with", others.join(", ")]);

  const statusClass = state === "InVoice" ? "in-voice" : state === "Idle" ? "idle" : "disconnected";
  return (
    <div
      className={`discord-status discord-status--${statusClass}`}
      title={
        state === "InVoice"
          ? undefined
          : state === "Idle"
            ? "Connected to Discord, not in a voice channel"
            : newAccount
              ? `Discord is signed in as ${newAccount}, which isn't connected to d-scribe yet. Click to connect it in Settings. You only do this once per account.`
              : running
              ? "Not connected. Click to connect in Settings."
              : "Discord isn't running. d-scribe connects when you start it. Click for the Discord settings."
      }
    >
      {state === "InVoice" ? (
        "Discord: in voice"
      ) : state === "Idle" ? (
        "Discord: idle"
      ) : (
        <button type="button" className="link-button" onClick={() => openSettings("discord")}>
          Discord: {newAccount ? `connect ${newAccount}` : running ? "disconnected" : "not running"}
        </button>
      )}
      {state === "InVoice" && rows.length > 0 && (
        <div className="discord-status-details">
          {rows.map(([key, value]) => (
            <div key={key} className="discord-status-row">
              <span className="discord-status-key">{key}</span>
              <span>{value}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** A window outline with one column filled: the sidebar (left) or the details panel (right). */
function PanelIcon({ side }: { side: "left" | "right" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.25">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
      <path d={side === "left" ? "M6 2.5v11" : "M10 2.5v11"} />
      <rect x={side === "left" ? 1.5 : 10} y="2.5" width="4.5" height="11" fill="currentColor" fillOpacity="0.25" stroke="none" />
    </svg>
  );
}
