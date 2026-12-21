import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { UpdateNotice, type Updater } from "./UpdateNotice";
import { setAutoRecord, setAutoTranscribe, useAutoRecord, useAutoTranscribe } from "../automation";
import { openTab, toggleSidebar, togglePanel, useWorkspace } from "../workspace/store";

type DiscordState = "InVoice" | "Idle" | "Disconnected";
type ChannelInfo = { guild_name?: string; channel_name?: string; self_username?: string };

/** App name, panel buttons, Discord status, the Auto-record and Auto-transcribe switches, Settings. */
export function TopBar({ updater }: { updater: Updater }) {
  const ws = useWorkspace();
  const autoRecord = useAutoRecord();
  const autoTranscribe = useAutoTranscribe();
  // In a narrow window the columns open as overlays, so "on" means the overlay is open.
  const sidebarShown = ws.narrow ? ws.overlay === "sidebar" : ws.sidebarOpen;
  const panelShown = ws.narrow ? ws.overlay === "details" : ws.panelOpen;
  return (
    <header className="app-toolbar">
      <button
        type="button"
        className={`toolbar-toggle${sidebarShown ? " active" : ""}`}
        onClick={toggleSidebar}
        aria-pressed={sidebarShown}
        title="Show or hide the recordings list (Ctrl+B)"
      >
        Recordings
      </button>
      <span className="app-name">d-scribe</span>
      <div className="toolbar-right">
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
        <button type="button" onClick={() => openTab({ kind: "settings" })} title="Settings (Ctrl+,)">
          Settings
        </button>
        <button
          type="button"
          className={`toolbar-toggle${panelShown ? " active" : ""}`}
          onClick={togglePanel}
          aria-pressed={panelShown}
          title="Show or hide stats and AI (Ctrl+Alt+B)"
        >
          Details
        </button>
      </div>
    </header>
  );
}

function DiscordStatus() {
  const [state, setState] = useState<DiscordState | null>(null);
  const [running, setRunning] = useState(false);
  const [channel, setChannel] = useState<ChannelInfo | null>(null);

  useEffect(() => {
    async function check() {
      try {
        const result = await invoke<{ state: DiscordState; discord_running: boolean }>("discord_rpc_connection_state");
        setState(result.state);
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

  const statusClass = state === "InVoice" ? "in-voice" : state === "Idle" ? "idle" : "disconnected";
  return (
    <div
      className={`discord-status discord-status--${statusClass}`}
      title={
        state === "InVoice"
          ? undefined
          : state === "Idle"
            ? "Connected to Discord, not in a voice channel"
            : running
              ? "Not connected. Connect in Settings."
              : "Start Discord to connect."
      }
    >
      Discord: {state === "InVoice" ? "in voice" : state === "Idle" ? "idle" : running ? "disconnected" : "not running"}
      {state === "InVoice" && channel && (
        <div className="discord-status-details">
          {channel.self_username && (
            <div className="discord-status-row">
              <span className="discord-status-key">User</span>
              <span>{channel.self_username}</span>
            </div>
          )}
          {channel.guild_name && (
            <div className="discord-status-row">
              <span className="discord-status-key">Server</span>
              <span>{channel.guild_name}</span>
            </div>
          )}
          {channel.channel_name && (
            <div className="discord-status-row">
              <span className="discord-status-key">Channel</span>
              <span>{channel.channel_name}</span>
            </div>
          )}
          {!channel.guild_name && channel.channel_name && <div className="discord-status-hint">DM or group call</div>}
        </div>
      )}
    </div>
  );
}
