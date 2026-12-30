import { ContextMenuHost } from "../components/ContextMenu";
import { useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { WindowButtons } from "../components/TopBar";
import { openOutside } from "../openOutside";
import { UpdateCheck } from "../components/UpdateNotice";
import { formatSize } from "../components/RecordingsOverview";
import { listenForInstalledChanges, mirrorJobs, refreshInstalledModels } from "../installed";
import { getSetting } from "../settingsStore";
import { setStatus, useStatus } from "../status";
import { useTasks } from "../tasks";
import type { SettingsSection } from "../navigation";
import type { LanguageSlot } from "../types";
import { RecordingSettings } from "./RecordingSettings";
import { AudioSettings } from "./AudioSettings";
import { DiscordSettings } from "./DiscordSettings";
import { ModelSettings } from "./ModelSettings";
import { LanguageSettings } from "./LanguageSettings";
import { AiSettings } from "./AiSettings";
import { ensureModelDefaults, type RegistryModel } from "./models";
import "../App.css";
import "../components/Session.css";
import "./Settings.css";

const SECTIONS: { id: SettingsSection; title: string }[] = [
  { id: "recording", title: "Recording" },
  { id: "audio", title: "Audio" },
  { id: "discord", title: "Discord" },
  { id: "models", title: "Models" },
  { id: "languages", title: "Languages" },
  { id: "ai", title: "AI" },
  { id: "about", title: "About" },
];

const DONATE_URL = "https://ko-fi.com/nickmarcha";

type Usage = { recordingCount: number; recordings: number; unsaved: number; models: number; engines: number };

function sectionFromUrl(): SettingsSection {
  const wanted = new URLSearchParams(window.location.search).get("section");
  return SECTIONS.find((s) => s.id === wanted)?.id ?? "recording";
}

/**
 * The settings window: its own title bar, the list of pages on the left, the page on the right.
 * Every field saves when it changes; the main window hears it through the settings store.
 */
export function SettingsApp() {
  const [section, setSection] = useState<SettingsSection>(sectionFromUrl);
  const status = useStatus();
  const tasks = useTasks();
  const [usage, setUsage] = useState<Usage | null>(null);

  useEffect(() => {
    const offJobs = mirrorJobs();
    const offInstalled = listenForInstalledChanges();
    const offNavigate = listen<string>("settings-navigate", ({ payload }) => {
      const wanted = SECTIONS.find((s) => s.id === payload);
      if (wanted) setSection(wanted.id);
    });
    (async () => {
      await ensureModelDefaults(await getSetting<RegistryModel[]>("model_registry"), await getSetting<LanguageSlot[]>("language_slots"));
    })().catch((e) => setStatus(`Could not set up the model list: ${e}`));
    // Files can change outside the app, so read the list again each time Settings opens.
    refreshInstalledModels().catch((e) => setStatus(`Could not list installed models: ${e}`));
    return () => {
      offJobs();
      offInstalled();
      offNavigate.then((off) => off());
    };
  }, []);

  // Re-measured when a download or transcription finishes.
  useEffect(() => {
    invoke<Usage>("storage_usage_command").then(setUsage).catch(() => setUsage(null));
  }, [tasks.length]);

  const summary: Partial<Record<SettingsSection, string>> = usage
    ? {
        recording:
          `${usage.recordingCount} ${usage.recordingCount === 1 ? "recording" : "recordings"}, ${formatSize(usage.recordings)}` +
          (usage.unsaved > 0 ? ` (${formatSize(usage.unsaved)} unsaved)` : ""),
        models: `Models ${formatSize(usage.models)}, engines ${formatSize(usage.engines)}`,
      }
    : {};
  const current = SECTIONS.find((s) => s.id === section)!;

  return (
    <div className="app settings-window">
      <header className="app-toolbar" data-tauri-drag-region>
        <span className="app-name" data-tauri-drag-region>
          Settings
        </span>
        <div className="toolbar-right" data-tauri-drag-region>
          <WindowButtons maximize={false} closeTitle="Close" />
        </div>
      </header>
      <div className="settings-body">
        <nav className="settings-nav" aria-label="Settings pages">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              className={s.id === section ? "active" : ""}
              aria-current={s.id === section ? "page" : undefined}
              onClick={() => setSection(s.id)}
            >
              {s.title}
            </button>
          ))}
        </nav>
        <main className="settings-page" aria-label={current.title}>
          <div className="settings-page-inner">
            <div className="settings-page-head">
              <h2>{current.title}</h2>
              {summary[section] && <span className="field-hint">{summary[section]}</span>}
            </div>
            <Page section={section} />
          </div>
        </main>
      </div>
      <ContextMenuHost />
      {status && (
        <footer className="settings-footer">
          <p className="status-line" role="status" title={status}>
            {status}
          </p>
        </footer>
      )}
    </div>
  );
}

function Page({ section }: { section: SettingsSection }): ReactNode {
  switch (section) {
    case "recording":
      return <RecordingSettings />;
    case "audio":
      return (
        <>
          <p className="field-hint">
            d-scribe records two tracks: your microphone, and everyone else in the call mixed together. Changes apply to
            the next recording.
          </p>
          <AudioSettings />
        </>
      );
    case "discord":
      return <DiscordSettings />;
    case "models":
      return <ModelSettings />;
    case "languages":
      return <LanguageSettings />;
    case "ai":
      return <AiSettings />;
    case "about":
      return <About />;
  }
}

function About() {
  const [info, setInfo] = useState<{ dir: string; log: string; version: string } | null>(null);
  useEffect(() => {
    (async () => {
      setInfo({
        dir: await invoke<string>("get_app_data_dir"),
        log: await invoke<string>("get_log_file_path"),
        version: await getVersion(),
      });
    })().catch((e) => setStatus(`Could not read the app folders: ${e}`));
  }, []);
  if (!info) return null;
  return (
    <div className="about">
      <p>
        Version {info.version} <UpdateCheck />
      </p>
      <p>
        Data folder: <code>{info.dir}</code>
      </p>
      <p>
        Log file: <code>{info.log}</code>
      </p>
      <p>
        d-scribe is free. If you'd like to support it, you can{" "}
        <button type="button" className="link-button" onClick={() => openOutside(DONATE_URL)}>
          donate on Ko-fi
        </button>
        .
      </p>
    </div>
  );
}
