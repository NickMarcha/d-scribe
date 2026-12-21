import { useCallback, useEffect, type HTMLAttributes } from "react";
import { Workspace, Separator, useWorkspaceRef, type TabNode } from "react-resizable-panels";
import { RecordingTab, recordingTitle } from "../components/RecordingTab";
import { LiveRecordingTab } from "../components/LiveRecordingTab";
import { PersonTab } from "../components/PersonTab";
import { SearchTab } from "../components/SearchTab";
import { personName, usePeople } from "../people";
import { useDoc } from "../recordings/docs";
import { useRecordings } from "../recordings/list";
import { placeLabel } from "../components/RecordingsOverview";
import { openContextMenu } from "../components/ContextMenu";
import {
  canReopenTab,
  closeOtherTabs,
  closeTab,
  hasSiblings,
  modelChanged,
  openTab,
  reopenClosedTab,
  setHandle,
  useWorkspace,
  type Model,
  type TabRef,
} from "./store";
import "./Panes.css";

/**
 * The main area: tabs in split panes. The only file that imports the pane library, so it can be
 * swapped by changing this file and the model conversion in `store.ts`.
 */
export function Panes() {
  const ref = useWorkspaceRef<TabRef>();
  const layout = useWorkspace().layout;

  useEffect(() => {
    setHandle(ref.current);
    if (ref.current) modelChanged(ref.current.getModel());
    return () => setHandle(null);
  }, []);

  const renderTabContent = useCallback(
    (tab: TabNode<TabRef>) => {
      const r = tab.data;
      if (r.kind === "live") return <LiveRecordingTab />;
      if (r.kind === "person") return <PersonTab userId={r.userId} />;
      if (r.kind === "search") return <SearchTab />;
      return <RecordingTab path={r.path} />;
    },
    [],
  );

  const renderTab = useCallback(
    (tab: TabNode<TabRef>, props: HTMLAttributes<HTMLElement>) => <TabButton tab={tab} tabProps={props} />,
    [],
  );

  if (!layout) return null;
  return (
    <Workspace<TabRef>
      className="panes"
      workspaceRef={ref}
      defaultModel={layout}
      hiddenTabBehavior="keep-mounted"
      lazyTabContent
      tabRemovalSelectionBehavior="recent"
      tabsetMinWidth="280px"
      onModelChanged={(model) => modelChanged(model as Model)}
      renderTab={renderTab}
      renderTabContent={renderTabContent}
      renderSeparator={() => <Separator className="pane-separator" />}
      renderEmptyTabset={() => (
        <div className="panes-empty">
          <p>Open a recording from the list, or start recording.</p>
        </div>
      )}
    />
  );
}

function TabButton({ tab, tabProps }: { tab: TabNode<TabRef>; tabProps: HTMLAttributes<HTMLElement> }) {
  const label = useTabLabel(tab.data);
  return (
    <div
      {...tabProps}
      className={`pane-tab ${tabProps.className ?? ""}`}
      title={label}
      aria-label={label}
      onAuxClick={(e) => {
        if (e.button === 1) closeTab(tab.id);
      }}
      onContextMenu={(e) =>
        openContextMenu(e, (close) => (
          <>
            <button type="button" onClick={() => { close(); closeTab(tab.id); }}>
              Close
            </button>
            <button type="button" disabled={!hasSiblings(tab.id)} onClick={() => { close(); closeOtherTabs(tab.id); }}>
              Close other tabs
            </button>
            <button type="button" disabled={!canReopenTab()} onClick={() => { close(); reopenClosedTab(); }}>
              Reopen closed tab
            </button>
            <div className="menu-separator" />
            <button type="button" disabled={!hasSiblings(tab.id)} onClick={() => { close(); openTab(tab.data, { split: "right" }); }}>
              Move to the side
            </button>
          </>
        ))
      }
    >
      {tab.data.kind === "live" && (
        <span className="recording-indicator" aria-hidden="true">
          ●{" "}
        </span>
      )}
      <span className="pane-tab-label">{label}</span>
      <button
        type="button"
        className="pane-tab-close"
        aria-label={`Close ${label}`}
        title="Close (Ctrl+W)"
        onClick={() => closeTab(tab.id)}
        tabIndex={-1}
      >
        ×
      </button>
    </div>
  );
}

/** What a tab is called: the recording's title or place, or "Recording". */
function useTabLabel(ref: TabRef) {
  const path = ref.kind === "recording" ? ref.path : null;
  const doc = useDoc(path);
  const recordings = useRecordings();
  const meta = recordings.find((p) => p.path === path);
  usePeople();
  if (ref.kind === "live") return "Recording";
  if (ref.kind === "person") return personName(ref.userId, recordings);
  if (ref.kind === "search") return "Search";
  if (doc) return recordingTitle(doc.state);
  if (meta) return meta.title || placeLabel(meta);
  return "Recording";
}
