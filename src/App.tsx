import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Group, Panel, Separator, useDefaultLayout } from "react-resizable-panels";
import { TopBar } from "./components/TopBar";
import { Sidebar } from "./components/Sidebar";
import { DetailPanel } from "./components/DetailPanel";
import { PlayerBar } from "./components/PlayerBar";
import { TaskBar } from "./components/TaskBar";
import { DeleteDialog } from "./components/DeleteDialog";
import { ContextMenuHost } from "./components/ContextMenu";
import { useUpdater } from "./components/UpdateNotice";
import { Panes } from "./workspace/Panes";
import { useShortcuts } from "./workspace/shortcuts";
import {
  activeRef,
  closeOverlay,
  isOpen,
  setNarrow,
  loadWorkspace,
  onTabClosed,
  replaceLiveTab,
  saveWorkspace,
  useWorkspace,
} from "./workspace/store";
import { isRecording, onStopped, stopRecording, useRecorderEvents } from "./recorder";
import { closeDoc, flushAll, listenForBackendChanges, setSaveErrorHandler } from "./recordings/docs";
import { refreshRecordings } from "./recordings/list";
import { hostJobs, listenForInstalledChanges } from "./installed";
import { listenForPeople } from "./people";
import { listenForImages } from "./images";
import { setStatus, useStatus } from "./status";
import * as player from "./player";
import "./App.css";

/**
 * The main window: top bar; recordings on the left, tabs in split panes in the middle, details
 * for the active tab on the right; the player, the status line and running tasks at the bottom.
 */
function App() {
  const updater = useUpdater();
  const ws = useWorkspace();
  const [ready, setReady] = useState(false);

  useRecorderEvents();
  useShortcuts();
  useAppEvents();
  useNarrowWindow();

  useEffect(() => {
    (async () => {
      await refreshRecordings();
      const known = new Set(
        (await invoke<{ path: string }[]>("list_projects_with_meta_command").catch(() => [])).map((p) => p.path),
      );
      await loadWorkspace((ref) => ref.kind === "person" || ref.kind === "search" || (ref.kind === "recording" && known.has(ref.path)));
      setReady(true);
    })();
    // Write a pending layout change now, so it can't land after the window is gone (tests render
    // the app again and again against fresh backends).
    return () => {
      saveWorkspace().catch(() => {});
    };
  }, []);

  const showSidebar = ws.sidebarOpen && !ws.narrow;
  const showDetails = ws.panelOpen && !ws.narrow && hasDetails();
  const shell = useDefaultLayout({
    id: "d-scribe-shell",
    panelIds: ["sidebar", "main", "details"].filter((id) => (id !== "sidebar" || showSidebar) && (id !== "details" || showDetails)),
    storage: localStorage,
  });

  return (
    <div className="app">
      <TopBar updater={updater} />
      <Group className="shell" orientation="horizontal" {...shell}>
        {showSidebar && (
          <>
            <Panel id="sidebar" defaultSize="300px" minSize="240px" maxSize="420px" className="shell-sidebar">
              <Sidebar />
            </Panel>
            <Separator className="shell-separator" />
          </>
        )}
        <Panel id="main" minSize="320px" className="shell-main">
          {ready && ws.layout && <Panes />}
        </Panel>
        {showDetails && (
          <>
            <Separator className="shell-separator" />
            <Panel id="details" defaultSize="300px" minSize="260px" maxSize="420px" className="shell-details">
              <DetailPanel />
            </Panel>
          </>
        )}
      </Group>
      {ws.overlay && (
        <div className="overlay-backdrop" onClick={closeOverlay}>
          <div className={`overlay overlay--${ws.overlay}`} onClick={(e) => e.stopPropagation()}>
            {ws.overlay === "sidebar" ? <Sidebar /> : hasDetails() ? <DetailPanel /> : <p className="tab-message">Open a recording to see its stats and AI prompts.</p>}
          </div>
        </div>
      )}
      <BottomBar />
      <DeleteDialog />
      <ContextMenuHost />
    </div>
  );
}

/** Under 900 px of window width the side columns leave the row (see `setNarrow`). */
function useNarrowWindow() {
  useEffect(() => {
    const query = window.matchMedia?.("(max-width: 899px)");
    if (!query) return;
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener("change", update);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeOverlay();
    window.addEventListener("keydown", onKey);
    return () => {
      query.removeEventListener("change", update);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}

/** The right panel has something to show: the active tab is an open recording. */
function hasDetails() {
  const ref = activeRef();
  return ref?.kind === "recording";
}

function BottomBar() {
  const status = useStatus();
  return (
    <footer className="bottom-bar">
      <PlayerBar />
      {status && (
        <p className="status-line" role="status" title={status}>
          {status}
        </p>
      )}
      <TaskBar />
    </footer>
  );
}

/** Backend events and what happens when a recording stops, a tab closes or the app quits. */
function useAppEvents() {
  useEffect(() => {
    const unlisten = [
      listenForBackendChanges(),
      // Quit from the tray while recording: stop and save first, then exit.
      listen("quit-requested", async () => {
        if (isRecording()) await stopRecording();
        await flushAll();
        await saveWorkspace().catch(() => {});
        await invoke("exit_app");
      }),
    ];
    setSaveErrorHandler((e) => setStatus(`Auto-save failed: ${e}`));

    // The live tab becomes the saved recording; with no live tab open, nothing opens.
    const offStopped = onStopped((stopped) => {
      replaceLiveTab(stopped.path);
      setStatus("Recording stopped and saved.");
      refreshRecordings();
    });

    // A closed recording is saved and let go, and stops playing.
    const offClosed = onTabClosed((ref) => {
      if (ref.kind !== "recording" || isOpen(ref)) return;
      player.unload(ref.path);
      closeDoc(ref.path).catch((e) => setStatus(`Auto-save failed: ${e}`));
    });

    // Downloads asked for in the settings window run here, and both windows hear when they end.
    const offJobs = hostJobs();
    const offInstalled = listenForInstalledChanges();
    // A new name changes the recordings list too (its names come from the backend).
    const offPeople = listenForPeople(refreshRecordings);
    const offImages = listenForImages();

    return () => {
      unlisten.forEach((u) => u.then((fn) => fn()));
      offStopped();
      offClosed();
      offJobs();
      offInstalled();
      offPeople();
      offImages();
    };
  }, []);
}

export default App;
