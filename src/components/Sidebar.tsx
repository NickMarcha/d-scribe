import { openSearch } from "../search/store";
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { RecorderCard } from "./RecorderCard";
import { RecordingsOverview } from "./RecordingsOverview";
import { PeopleList } from "./PeopleList";
import { requestDelete } from "./DeleteDialog";
import { Menu } from "./Menu";
import { refreshRecordings, retention, setSaved, useRecordings } from "../recordings/list";
import { openTab, setSidebarSection, useWorkspace, allTabs } from "../workspace/store";
import { setStatus } from "../status";

/** Left column: the recorder, then the recordings list or the people in them. */
export function Sidebar() {
  const projects = useRecordings();
  const ws = useWorkspace();
  const [retentionShown, setRetentionShown] = useState({ days: 10, maxGb: 20, textDays: 0 });
  const activeRef = allTabs(ws.layout).find((t) => t.id === ws.activeTabId)?.ref;

  useEffect(() => {
    retention().then(setRetentionShown);
    refreshRecordings();
  }, []);

  async function openFile() {
    try {
      const path = await open({ multiple: false, filters: [{ name: "Discord Scribe", extensions: ["json"] }] });
      if (path && typeof path === "string") openTab({ kind: "recording", path });
    } catch (e) {
      setStatus(`Could not open the file: ${e}`);
    }
  }

  async function saveOrUnsave(path: string, saved: boolean) {
    try {
      await setSaved(path, saved);
    } catch (e) {
      setStatus(`Could not ${saved ? "save" : "unsave"}: ${e}`);
    }
  }

  return (
    <aside className="sidebar" aria-label="Recordings">
      <RecorderCard />
      <div className="sidebar-section-head">
        <div className="sidebar-tabs">
          <button type="button" aria-pressed={ws.sidebarSection === "recordings"} className={ws.sidebarSection === "recordings" ? "active" : ""} onClick={() => setSidebarSection("recordings")}>
            Recordings
          </button>
          <button type="button" aria-pressed={ws.sidebarSection === "people"} className={ws.sidebarSection === "people" ? "active" : ""} onClick={() => setSidebarSection("people")}>
            People
          </button>
        </div>
        <div className="sidebar-section-actions">
          <button type="button" onClick={() => openSearch()} title="Search every transcript (Ctrl+Shift+F)">
            Search
          </button>
          {ws.sidebarSection === "recordings" && (
            <Menu label="..." ariaLabel="Recordings options" title="More">
              {(close) => (
                <button type="button" onClick={() => { close(); openFile(); }}>
                  Open file
                </button>
              )}
            </Menu>
          )}
        </div>
      </div>
      <div className="sidebar-scroll">
        {ws.sidebarSection === "people" ? <PeopleList /> : <RecordingsOverview
          projects={projects}
          retentionDays={retentionShown.days}
          maxGb={retentionShown.maxGb}
          textDays={retentionShown.textDays}
          activePath={activeRef?.kind === "recording" ? activeRef.path : null}
          onOpen={(path, how) => openTab({ kind: "recording", path }, { background: how?.background, split: how?.side ? "right" : undefined })}
          onSetSaved={saveOrUnsave}
          onDelete={requestDelete}
        />}
      </div>
    </aside>
  );
}
