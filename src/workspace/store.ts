import { load, type Store } from "@tauri-apps/plugin-store";
import type { WorkspaceImperativeHandle, WorkspaceModel, WorkspaceModelInput, WorkspaceNode } from "react-resizable-panels";
import { createStore } from "../store";

/**
 * What is open in the main area: tabs in split panes. The pane library (`Panes.tsx`) owns the
 * layout; this store keeps a copy of it, says what each tab is, and is where the rest of the app
 * opens, closes and focuses tabs. Saved to `workspace.json`.
 */
export type TabRef =
  | { kind: "recording"; path: string } // path of recording.json
  | { kind: "live" } // the recording in progress;
  | { kind: "person"; userId: string }
  | { kind: "search" } // search across every transcript

export type Model = WorkspaceModel<TabRef>;
type Handle = WorkspaceImperativeHandle<TabRef>;

export interface WorkspaceState {
  /** Null until `workspace.json` has been read. */
  layout: Model | null;
  activeTabId: string | null;
  sidebarOpen: boolean;
  panelOpen: boolean;
  panelSection: "speakers" | "stats" | "ai";
  sidebarSection: "recordings" | "people";
  /** Window under 900 px: the sidebar and the panel open over the panes, one at a time. */
  narrow: boolean;
  overlay: "sidebar" | "details" | null;
}

const workspace = createStore<WorkspaceState>({
  layout: null,
  activeTabId: null,
  sidebarOpen: true,
  panelOpen: true,
  panelSection: "stats",
  sidebarSection: "recordings",
  narrow: false,
  overlay: null,
});
export const useWorkspace = workspace.use;
export const getWorkspace = workspace.get;

export const EMPTY_MODEL: WorkspaceModelInput<TabRef> = { version: 1, root: { type: "tabset", tabs: [] } };

let handle: Handle | null = null;
/** Called by `Panes.tsx` with the library's handle (null when it unmounts). */
export function setHandle(h: Handle | null) {
  handle = h;
}

/** The tab id for a ref. One tab per recording (and one live tab, one settings tab). */
export function tabId(ref: TabRef): string {
  if (ref.kind === "recording") return `recording:${ref.path}`;
  if (ref.kind === "person") return `person:${ref.userId}`;
  return ref.kind;
}

/** Every tab in the layout, in order: left to right, top to bottom. */
export function allTabs(model: Model | null): { id: string; ref: TabRef; tabsetId: string }[] {
  if (!model) return [];
  const out: { id: string; ref: TabRef; tabsetId: string }[] = [];
  const walk = (node: WorkspaceNode<TabRef>) => {
    if (node.type === "split") node.children.forEach(walk);
    else for (const t of node.tabs) out.push({ id: t.id, ref: t.data, tabsetId: node.id });
  };
  walk(model.root);
  return out;
}

function tabsets(model: Model | null) {
  const out: { id: string; tabIds: string[]; selectedId?: string }[] = [];
  const walk = (node: WorkspaceNode<TabRef> | undefined) => {
    if (!node) return;
    if (node.type === "split") node.children.forEach(walk);
    else out.push({ id: node.id, tabIds: node.tabs.map((t) => t.id), selectedId: node.selectedId ?? node.tabs[0]?.id });
  };
  walk(model?.root);
  return out;
}

function activeTabset(model: Model | null = workspace.get().layout) {
  const id = handle?.getActiveTabsetId();
  const sets = tabsets(model);
  return sets.find((s) => s.id === id) ?? sets[0];
}

export function activeRef(): TabRef | null {
  const { layout, activeTabId } = workspace.get();
  return allTabs(layout).find((t) => t.id === activeTabId)?.ref ?? null;
}

// ---- changes from the library ----------------------------------------------------------------

type CloseListener = (ref: TabRef) => void;
const closeListeners = new Set<CloseListener>();
/** Runs when a tab is closed, however it was closed. */
export function onTabClosed(fn: CloseListener) {
  closeListeners.add(fn);
  return () => closeListeners.delete(fn);
}

/** Last closed tabs, for Ctrl+Shift+T. */
const closed: TabRef[] = [];

/** `Panes.tsx` passes every model the library reports. */
export function modelChanged(model: Model) {
  const before = allTabs(workspace.get().layout);
  const after = new Set(allTabs(model).map((t) => t.id));
  const activeTabId = activeTabset(model)?.selectedId ?? null;
  workspace.set((s) => ({ ...s, layout: model, activeTabId }));
  for (const t of before) {
    if (after.has(t.id)) continue;
    closed.push(t.ref);
    if (closed.length > 20) closed.shift();
    closeListeners.forEach((fn) => fn(t.ref));
  }
  scheduleSave();
}

// ---- commands ----------------------------------------------------------------------------------

function title(ref: TabRef) {
  if (ref.kind === "recording") return ref.path;
  if (ref.kind === "person") return ref.userId;
  if (ref.kind === "search") return "Search";
  return "Recording";
}

/**
 * Opens `ref` in the active pane, or focuses its tab if it is open. `background` opens it
 * without focusing; `split` opens it in a new pane beside the active one.
 */
export function openTab(ref: TabRef, opts: { background?: boolean; split?: "right" | "down" } = {}) {
  if (!handle) return;
  if (!opts.background) closeOverlay();
  const id = tabId(ref);
  const existing = allTabs(workspace.get().layout).find((t) => t.id === id);
  if (existing && !opts.split) {
    if (!opts.background) handle.selectTab(id);
    return;
  }
  const set = activeTabset();
  if (existing && opts.split) {
    // Move it beside the pane it's in; its content stays mounted.
    const region = opts.split === "right" ? "right" : "bottom";
    handle.moveTab(id, { region, tabsetId: existing.tabsetId });
    return;
  }
  handle.addTab(
    { id, title: title(ref), data: ref },
    {
      select: !opts.background,
      tabsetId: set?.id,
      target: opts.split && set ? { region: opts.split === "right" ? "right" : "bottom", tabsetId: set.id } : undefined,
    },
  );
}

export function closeTab(id: string) {
  handle?.closeTab(id);
}

export function closeRef(ref: TabRef) {
  const id = tabId(ref);
  if (allTabs(workspace.get().layout).some((t) => t.id === id)) handle?.closeTab(id);
}

/** Closes every other tab in the pane that holds this one. */
export function closeOtherTabs(id: string) {
  const tabs = allTabs(workspace.get().layout);
  const set = tabs.find((t) => t.id === id)?.tabsetId;
  for (const t of tabs) if (t.tabsetId === set && t.id !== id) handle?.closeTab(t.id);
}

/** Whether a tab shares its pane with others. */
export function hasSiblings(id: string) {
  const tabs = allTabs(workspace.get().layout);
  const set = tabs.find((t) => t.id === id)?.tabsetId;
  return tabs.some((t) => t.tabsetId === set && t.id !== id);
}

export function focusTab(id: string) {
  handle?.selectTab(id);
}

export function isOpen(ref: TabRef) {
  const id = tabId(ref);
  return allTabs(workspace.get().layout).some((t) => t.id === id);
}

/** Next (1) or previous (-1) tab in the active pane. */
export function nextTab(delta: number) {
  const set = activeTabset();
  if (!set || set.tabIds.length < 2) return;
  const i = set.tabIds.indexOf(set.selectedId ?? "");
  handle?.selectTab(set.tabIds[(i + delta + set.tabIds.length) % set.tabIds.length]);
}

/** Tab by position (0-based) in the active pane. */
export function tabAt(index: number) {
  const id = activeTabset()?.tabIds[index];
  if (id) handle?.selectTab(id);
}

export function closeActiveTab() {
  const id = workspace.get().activeTabId;
  if (id) handle?.closeTab(id);
}

export function canReopenTab() {
  return closed.length > 0;
}

export function reopenClosedTab() {
  const ref = closed.pop();
  if (ref) openTab(ref);
}

/** Moves the active tab into a new pane on the right. */
export function splitActive() {
  const ref = activeRef();
  if (ref) openTab(ref, { split: "right" });
}

/** The live tab becomes the recording it saved, in place. */
export function replaceLiveTab(path: string) {
  if (!handle || !isOpen({ kind: "live" })) return false;
  const set = tabsets(workspace.get().layout).find((s) => s.tabIds.includes("live"));
  const index = set?.tabIds.indexOf("live") ?? 0;
  const wasActive = workspace.get().activeTabId === "live";
  const ref: TabRef = { kind: "recording", path };
  handle.addTab({ id: tabId(ref), title: path, data: ref }, { tabsetId: set?.id, index, select: wasActive });
  handle.closeTab("live");
  if (wasActive) handle.selectTab(tabId(ref));
  return true;
}

export function toggleSidebar() {
  if (workspace.get().narrow) return workspace.set((s) => ({ ...s, overlay: s.overlay === "sidebar" ? null : "sidebar" }));
  workspace.set((s) => ({ ...s, sidebarOpen: !s.sidebarOpen }));
  scheduleSave();
}

export function togglePanel() {
  if (workspace.get().narrow) return workspace.set((s) => ({ ...s, overlay: s.overlay === "details" ? null : "details" }));
  workspace.set((s) => ({ ...s, panelOpen: !s.panelOpen }));
  scheduleSave();
}

export function closeOverlay() {
  if (workspace.get().overlay) workspace.set((s) => ({ ...s, overlay: null }));
}

/** Set by the window when it crosses 900 px. Open state for wide windows is kept apart. */
export function setNarrow(narrow: boolean) {
  if (workspace.get().narrow !== narrow) workspace.set((s) => ({ ...s, narrow, overlay: null }));
}

export function setPanelSection(section: WorkspaceState["panelSection"]) {
  workspace.set((s) => ({ ...s, panelSection: section, panelOpen: true }));
  scheduleSave();
}

export function setSidebarSection(section: WorkspaceState["sidebarSection"]) {
  workspace.set((s) => ({ ...s, sidebarSection: section }));
  scheduleSave();
}

// ---- workspace.json -----------------------------------------------------------------------------

let file: Promise<Store> | null = null;
const storeFile = () => (file ??= load("workspace.json", { defaults: {}, autoSave: false }));

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveWorkspace().catch(() => {}), 500);
}

export async function saveWorkspace() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const s = workspace.get();
  if (!s.layout) return;
  const f = await storeFile();
  await f.set("workspace", {
    layout: s.layout,
    sidebarOpen: s.sidebarOpen,
    panelOpen: s.panelOpen,
    panelSection: s.panelSection,
    sidebarSection: s.sidebarSection,
  });
  await f.save();
}

/**
 * Reads `workspace.json`. Tabs whose recording no longer exists, a live tab with no recording
 * running and anything unreadable are dropped; a broken file never keeps the app from opening.
 */
export async function loadWorkspace(keep: (ref: TabRef) => boolean) {
  let saved: Partial<WorkspaceState> | undefined;
  try {
    saved = (await (await storeFile()).get<Partial<WorkspaceState>>("workspace")) ?? undefined;
  } catch (e) {
    console.error("Could not read workspace.json:", e);
  }
  const layout = saved?.layout ? prune(saved.layout, keep) : null;
  workspace.set((s) => ({
    ...s,
    sidebarOpen: saved?.sidebarOpen ?? true,
    panelOpen: saved?.panelOpen ?? true,
    panelSection: saved?.panelSection === "ai" || saved?.panelSection === "speakers" ? saved.panelSection : "stats",
    sidebarSection: saved?.sidebarSection === "people" ? "people" : "recordings",
    layout: (layout as Model | null) ?? (EMPTY_MODEL as Model),
  }));
}

function prune(model: Model, keep: (ref: TabRef) => boolean): WorkspaceModelInput<TabRef> | null {
  const walk = (node: WorkspaceNode<TabRef>): WorkspaceNode<TabRef> | null => {
    if (node.type === "tabset") {
      const tabs = node.tabs.filter((t) => t?.data && keep(t.data));
      if (tabs.length === 0) return null;
      return { ...node, tabs, selectedId: tabs.some((t) => t.id === node.selectedId) ? node.selectedId : tabs[0].id };
    }
    const children = node.children.map(walk).filter((c): c is WorkspaceNode<TabRef> => c !== null);
    if (children.length === 0) return null;
    return children.length === 1 ? { ...children[0], size: node.size } : { ...node, children };
  };
  try {
    const root = walk(model.root);
    return root ? { version: 1, root } : null;
  } catch {
    return null;
  }
}
