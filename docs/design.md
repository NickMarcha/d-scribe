# d-scribe: next architecture

Status: proposal, 21 December 2026. Nothing here is built yet. The app is pre-release, so this plan has no migrations and no compatibility code.

## Summary

d-scribe becomes a workspace app. A sidebar on the left lists recordings and people. The main area holds split panes with tabs, one tab per open recording, and the recording in progress is a tab like any other. A panel on the right shows speakers, stats and AI outputs for the active tab. Settings moves to its own window.

Under that, three things change in how the app is built:

1. **State moves out of components.** `Session.tsx` holds one open recording, the recorder, the player, the list and every long job in a single 1300-line component. With tabs, any number of recordings are open and any of them can unmount at any time. So recordings, the recorder, the player and the workspace each get a store outside React, like `tasks.ts` and `installed.ts` today.
2. **The backend owns recording files and long jobs.** Today the frontend passes model paths into `transcribe_session_command`, gets the whole state back and saves it. A background queue, a second window and a live transcriber that can be switched on mid-call all need the backend to resolve models from settings, write `recording.json` itself and report progress to every window.
3. **One transcriber for live and after the call.** "Live recording" stops being a kind of recording. The same backend job that transcribes a finished recording can follow a recording that is still growing. Backfill, "how far behind" and the after-call queue fall out of that.

Phases, in build order (reasons in "Phases"):

1. Groundwork: stores, `Session.tsx` split, backend-owned saving and tasks. No visible change.
2. Transcribe while recording: the switch, backfill, the "why it can't run" pattern, simpler model slots.
3. Workspace: larger window, sidebar, split panes with tabs, right panel, one player.
4. Settings window.
5. People: aliases, pictures, join and leave, mute.
6. Auto-transcribe queue and search across recordings.

## User stories

Recording

- [ ] I click one Start button. There is no "Start live recording".
- [ ] While recording I flip "Transcribe while recording" on. Text for what was already said appears, then it keeps up. I can see how far behind it is.
- [ ] I flip it off. The whisper process stops and the text so far stays.
- [ ] I set "Transcribe while recording" in Settings and it applies to Start and to auto-record.
- [ ] If transcription can't run, the switch still responds. It tells me why and has one button that takes me to the fix.
- [ ] The recording in progress is pinned at the top of the sidebar and opens as a tab. I can read other recordings next to it.
- [ ] I see who joined and left, and when.
- [ ] While I'm muted in Discord, my microphone track isn't transcribed.

Reading

- [ ] The window opens at a useful size and comes back where I left it.
- [ ] Ctrl+click or middle-click opens a recording in a new tab. Ctrl+W closes it. Ctrl+Tab switches.
- [ ] I drag a tab to the side of a pane to split, and read two recordings side by side.
- [ ] Starting playback in one tab pauses the other. There is one player.
- [ ] Transcript lines stay about 70 characters wide, with speaker and time in a gutter.
- [ ] Speakers, stats and AI outputs sit in a panel on the right, not in tabs inside the transcript.
- [ ] After a restart my tabs, splits and sizes are back.
- [ ] In a narrow window the sidebar and right panel fold away.

People

- [ ] A People list shows everyone I've recorded: picture, Discord name, alias, how many recordings we share.
- [ ] I give someone an alias in the People list, or by clicking their name in any transcript. It applies everywhere.
- [ ] I can override the name for one recording only.
- [ ] The alias shows in the transcript, search, filters, exports and AI prompts.
- [ ] From a person I can open the recordings we share.
- [ ] Old recordings keep the picture people had then.

After the call

- [ ] With "Transcribe after every recording" on, every recording gets transcribed in the background, unsaved ones too.
- [ ] The queue runs one job at a time, shows in the task bar, can be cancelled, survives tab switches and continues after a restart.
- [ ] I search for a phrase in the sidebar and get matches from all recordings. Clicking one opens the recording at that line.
- [ ] Settings opens in its own window. A download I start there shows in the main window's task bar.

## Pane and tab library

### What we need

- Split panes, each with a tab strip. Drag a tab onto another strip to move it, onto a pane edge to split.
- Move, split and close from code, so keyboard commands and tests don't need drag and drop.
- Layout as JSON, for restoring on restart.
- We render the tab element and its content. Uncodixify rules out a library's default look, and the recording tab needs a red dot.
- Real `tablist`, `tab` and `tabpanel` roles, because the vitest suite finds things by role.
- Runs in jsdom with the `ResizeObserver` stub we already have.
- MIT, Apache, BSD or ISC. The app is PolyForm Noncommercial and bundles its dependencies, so GPL and AGPL are out.

### Comparison

Checked on 21 December 2026 against the npm registry, GitHub and each project's README. Sizes are bundlephobia minified and gzipped where it answered.

| Library | Latest | Releases, 12 months | License | React | Size | Tabs and splits | Notes |
|---|---|---|---|---|---|---|---|
| react-resizable-panels | 4.27.6, 20 Dec 2026 | 92 | MIT | 18, 19 | not measured (ESM 74 kB gzipped before minifying) | Yes, since 4.16 (`Workspace`) | No dependencies. Unstyled. You render the tab. |
| flexlayout-react | 0.11.2, 16 Nov 2026 | 17 | MIT | 18, 19 | 53 kB | Yes | No dependencies. 5 open issues. Documented roles and keymap. Themes through `--flexlayout-*` variables. |
| dockview-react | 8.11.1, 3 Dec 2026 | 45 | MIT | 16.8 to 19 | 98 kB | Yes | DOM owned by a framework-agnostic core. A paid `dockview-enterprise` now holds some features, keyboard docking among them. |
| react-mosaic-component | 7.3.0, 16 Dec 2026 | 6 | Apache-2.0 | 16 to 19 | not measured | Yes, since v7 | Ten dependencies, react-dnd with HTML5 drag. |
| rc-dock | 5.2.0, 12 Dec 2026 | 7 | Apache-2.0 | 18+ | 70 kB | Yes | Built on rc-component tabs, pulls in lodash. |
| allotment | 1.20.6, 12 Oct 2026 | 1 | MIT | 17 to 19 | 9.7 kB | Splitters only | 60 open issues. |
| golden-layout | 2.6.0, 26 Sep 2022 | 0 | MIT | no binding | not measured | Yes | Unmaintained. |

One line on each:

- **golden-layout** has had no release in four years and has no React binding. Out.
- **allotment** only resizes. `react-resizable-panels` does the same job, is far more active and we'd want it for the sidebar anyway. Out.
- **react-mosaic** got tabs in v7, but HTML5 drag through react-dnd doesn't run in jsdom and it brings ten dependencies. Out.
- **rc-dock** works, with a smaller community than FlexLayout and nothing it does better for us.
- **dockview** is the most complete and the heaviest. Its core builds the DOM itself, so the plain look means fighting its stylesheet, and its docs now mark keyboard navigation as an Enterprise feature. I don't want the keyboard story of the main window to depend on where that line moves next.
- **flexlayout-react** is ten years old, has no dependencies, documents its ARIA roles and has a clean `Actions` API. It is still 0.x and carries features we won't use (popouts, borders, tab groups). Its own tests run in Playwright, so jsdom is unproven.
- **react-resizable-panels** grew a `Workspace` component in 4.16 (autumn 2026): tabsets, drag to split, a serialisable model (`defaultModel`, `onModelChanged`), an imperative handle (`addTab`, `moveTab`, `closeTab`, `selectTab`, `setModel`, `resizeSplit`), `renderTab` and `renderTabContent`, and `hiddenTabBehavior` of `keep-mounted` or `unmount`. It is unstyled. The same package gives us the sidebar and right panel splitters. The catch is age. `Workspace` is about two months old and the package ships a release every few days.

### Recommendation

Use **`react-resizable-panels` `Workspace`**, pinned to an exact version, behind one adapter file. Fall back to **flexlayout-react** if the spike below fails. Don't build our own pane tree.

Reasons:

- It is the only candidate that is unstyled by design. We write the tab as our own `<button role="tab">` with our CSS variables, which is exactly what Uncodixify and the role-based tests want.
- One package covers the three resizable things in the window: sidebar, panes, right panel.
- Everything can be driven from code, so Ctrl+W, "Split right" in a tab's menu and the tests all call the same functions.
- No dependencies, MIT, React 18 and 19.
- Building our own is cheap for the tree and the tab strip, and expensive for drag to split with drop zones and focus handling. Two maintained libraries already do that part.

The risk is churn in a young component. Three things contain it. The version is pinned exactly and bumped on purpose. Only `src/workspace/Panes.tsx` imports the library. Our own workspace store holds the open tabs, so swapping the renderer for FlexLayout later touches one file and one JSON converter.

**Spike before committing, half a day, part of phase 1.** In vitest with jsdom:

1. Render a `Workspace` with two tabs. `getByRole("tab", { name })` and `getByRole("tabpanel")` find them.
2. `moveTab` to the right edge makes a second tabset. `closeTab` on its only tab removes it.
3. `getModel()` then `setModel()` round-trips.
4. Content of a hidden tab unmounts with `hiddenTabBehavior="unmount"` and mounts again on select.
5. Ctrl+Tab and Ctrl+W, wired by us, work through `userEvent.keyboard`.

If any of 1 to 3 fails, run the same five checks on flexlayout-react and use that.

Not verified by me: the exact role names `Workspace` puts on the strip and panel (the README says the tab props carry "role and ARIA attributes"), and how it behaves in jsdom. The spike answers both.

### Ideas taken from other apps

- **VS Code** keeps "what is open" (`EditorInput`) apart from "the UI showing it" (`EditorPane`), and two editors of one file share one model. We do the same. A tab holds a reference, the recording store holds the document, two tabs on one recording share it.
- **VS Code preview tabs** (a single click reuses one temporary tab) were considered and left out: the app isn't aimed at developers, and the rule is surprising when a tab you were reading gets replaced. Opening works like a browser instead. See "Opening recordings".
- **Obsidian** saves the workspace as a tree of splits, tab groups and leaves, each leaf with a view type and state, in `workspace.json`. Since 1.7.2 it also defers building a view until its tab is first shown. We store the same shape and load a recording only when its tab is first selected.
- **Zettlr** has the plainest version of the model: branches with a direction and sizes, leaves with open files and the active one, both with `toJSON` and `fromJSON`. That is the size our own model should be.
- **Joplin** has no tabs or splits, but rearranges its panels with buttons as well as dragging. We get the same from the tab menu ("Split right", "Split down", "Move to other pane").
- **Logseq** uses the right sidebar as a second place to read. Our right panel stays a detail panel. Reading two things side by side is what splits are for.

## Frontend architecture

### Window layout

```
+--------------------------------------------------------------------------+
| d-scribe   [search recordings        ]        Discord: in voice  Settings |
+------------+---------------------------------------------+---------------+
| ● Recording| [Call with Alex x][● Recording x] | [Stand-up x]  | Speakers  |
|   12:04    |-----------------------------------+---------------| Stats     |
|------------| title, language, Transcribe, Save |  ...          | AI        |
| Recordings | --------------------------------  |               |           |
|  filters   |  Alex   Did you get the build     |               |           |
|  Today     |  0:12   working on Linux?         |               |           |
|   ...      |  You    Yes, last night.          |               |           |
|  Yesterday |  0:19                             |               |           |
| People     |                                   |               |           |
+------------+---------------------------------------------+---------------+
| > ||  0:12 / 41:07  Call with Alex   volume, tracks      | task bar      |
+--------------------------------------------------------------------------+
```

- **Top bar.** App name, a button that collapses the sidebar, Discord status (as today), the Auto-record and Auto-transcribe switches (see Rules for automatic recording and transcription), update notice, a Settings button that opens the settings window, and a button that collapses the right panel.
- **Sidebar.** Collapsible, resizable, 240 to 420 px, default 300. From the top: the recording in progress if there is one, or the Start button if not. Then two sections with plain underline tabs, Recordings and People. Recordings is today's `RecordingsOverview` reshaped for a narrow column: search box, a Filters disclosure (server, channel, person, saved only), then rows grouped by day.
- **Main area.** The pane library. Empty state when nothing is open: one sentence and the Start button.
- **Right panel.** Collapsible, resizable, 260 to 420 px, default 300. Follows the active tab. Three sections with underline tabs: Speakers, Stats, AI. Hidden when the active tab has nothing to show.
- **Bottom bar.** The player on the left, the task bar on the right. Both are fixed, so nothing in a pane needs to stick to the window.

### Component tree

```
main.tsx                      picks MainApp or SettingsApp by window label
MainApp
  TopBar                      DiscordStatus, UpdateNotice, SettingsButton
  Shell                       three resizable columns
    Sidebar
      RecorderCard            Start button, or the recording in progress
      SidebarTabs
        RecordingsList        search, filters, day groups, SearchResults
        PeopleList
    Panes                     the only file that imports the pane library
      TabLabel                our tab button
      RecordingTab            one open recording
        RecordingHeader       title, language, Transcribe, Save, More
        Transcript            Read and Edit only
      LiveRecordingTab        the recording in progress
        LiveHeader            Stop, the Transcribe while recording switch
        Transcript            read only, follows the end
      PersonTab               one person: names, alias, shared recordings
    DetailPanel               SpeakersPanel, StatsPanel, AiPanel
  BottomBar
    PlayerBar                 today's PlaybackBar plus what is playing
    TaskBar
  DeleteDialog, Blocked       shared pieces
SettingsApp                   today's Settings, split into one file per section
```

### Stores

Everything a job finishes into, and everything two tabs can show at once, lives in a module outside React and is read with `useSyncExternalStore`. This is the rule AGENTS.md already states, applied to what `Session.tsx` still keeps in `useState`.

| Module | Holds | Replaces in `Session.tsx` |
|---|---|---|
| `src/workspace/store.ts` | Pane layout, open tabs, active tab, per-tab view state, sidebar and panel sizes | `view` prop, `session`, `currentProjectPath` |
| `src/recordings/docs.ts` | Open recordings by path: state, dirty flag, undo history, save timer | `session`, `history`, `dirty`, autosave effect, `updateRecording` |
| `src/recordings/list.ts` | `ProjectMeta[]`, refresh, purge, set saved, delete | `projects`, `loadProjects`, `setSaved`, `confirmDelete` |
| `src/recorder.ts` | Whether a recording runs, its segments and texts so far, live transcription state. Start and stop. | `recording`, `liveMode`, `liveSegments`, `liveTexts`, the `transcript-segment` listener |
| `src/player.ts` | The two `Audio` objects, what is loaded, position, playing, mode, volumes | all `audio*Ref`, `playAudio`, `seekTo`, `handleTimeUpdate` and friends |
| `src/transcribe.ts` | Readiness per language, start and cancel, queue state | `runTranscription`, `transcribeSession`, `retranscribeSegment`, `missingModel` |
| `src/people.ts` | The People list and name resolution | `speakers`, `liveSpeakers` |
| `src/settingsStore.ts` | As today, plus changes from other windows | the direct `load("settings.json")` calls |
| `src/installed.ts` | As today, refreshed by a backend event | unchanged callers |
| `src/tasks.ts` | A mirror of the backend's task list | `runTask` callers |

#### Workspace store

```ts
type TabRef =
  | { kind: "recording"; path: string }   // path of recording.json
  | { kind: "live" }                      // the recording in progress
  | { kind: "person"; userId: string };

interface Tab {
  id: string;            // stable, random
  ref: TabRef;
  view: {                // survives unmounts and restarts
    mode: "read" | "edit";
    scrollTop: number;
    query: string;       // search within the transcript
  };
}

interface Workspace {
  layout: unknown;                 // the pane library's own model JSON, tab ids only
  tabs: Record<string, Tab>;
  activeTabId: string | null;
  sidebar: { open: boolean; width: number; section: "recordings" | "people" };
  panel: { open: boolean; width: number; section: "speakers" | "stats" | "ai" };
}
```

The library's model stays opaque. It holds the tree, sizes and which tab id sits where. Our `tabs` map says what each id is. `Panes.tsx` passes `layout` as `defaultModel`, writes it back from `onModelChanged`, and exposes the commands the rest of the app uses:

```ts
openTab(ref, { newTab?: boolean; split?: "right" | "down" })
closeTab(id)        focusTab(id)        nextTab(delta)
moveTab(id, { pane, edge? })
replaceRef(id, ref)                     // live tab becomes a recording tab
```

Rules:

- One tab per recording per pane. Opening a recording that already has a tab in the active pane focuses it. Opening it in another pane is allowed, both tabs share the document.
- Tab content unmounts when hidden (`hiddenTabBehavior="unmount"`). State is in stores, so this is safe, and a long transcript only costs memory while visible. The tab restores `view.scrollTop` when it mounts.
- A recording loads when its tab is first shown, not when the workspace is restored.
- Closing a tab flushes its document's pending save first. The document is dropped from `docs.ts` when its last tab closes and no job targets it.

#### Opening recordings

- The same rules for everything that opens as a tab: recordings, the recording in progress, people.
- Click a row in the sidebar: if it is already open in a tab, focus that tab. Otherwise open a new tab in the active pane and focus it. There are no preview tabs.
- Ctrl+click or middle-click: a new tab in the active pane, without focusing it.
- Row menu: Open in new tab, Open to the side, Save, Show in folder, Delete.
- "Open file" moves to the Recordings section's menu.

#### Recording documents

`docs.ts` is `Session.tsx`'s `session` state, undo history, dirty flag and autosave, keyed by path so it works for any number of open recordings.

```ts
interface Doc {
  path: string;
  state: SessionState;
  history: { past: TranscriptData[]; future: TranscriptData[]; lastKey?: string };
  dirty: boolean;
}
useDoc(path): Doc | "loading" | { error: string }
edit(path, next: TranscriptData, coalesceKey?)     // with undo
change(path, fn: (s: SessionState) => SessionState) // title, AI outputs, aliases
undo(path); redo(path); flush(path)
```

`updateRecording(target, change)` keeps its meaning and moves here. The part that changes is who writes the file when the recording isn't open. Today the frontend loads, changes and saves. From phase 1 the backend does that under a lock (see "Who writes recording.json") and tells every window with a `recording-changed` event. `docs.ts` listens. If the document is open, it applies the same change to the state in memory, pushes an undo step and marks it dirty. If not, there is nothing to do.

#### The recording in progress as a tab

The live tab has `ref: { kind: "live" }`. There is at most one. It reads from `recorder.ts`, which holds the segments and texts of the recording in progress and is fed by backend events, so the tab can close, move or unmount without losing anything.

- **Start.** Manual Start opens the live tab in the active pane and focuses it. Auto-record doesn't open a tab. The sidebar card appears either way, and clicking it opens or focuses the live tab.
- **While recording.** The tab title is "Recording" with a red dot. Its header has Stop and the Transcribe while recording switch. The transcript is read only and follows the end unless you scroll up.
- **Stop.** The backend saves `recording.json` and returns its path. If a live tab is open, `replaceRef(tabId, { kind: "recording", path })` turns it into a normal tab in place. If not, nothing opens, and the new recording shows at the top of the sidebar list. This replaces today's "open it only if you were on its tab or had nothing open" rule with something simpler: the tab you had becomes the recording.
- **Closing the live tab** doesn't stop the recording. The sidebar card still has Stop.

#### One player

`player.ts` owns two `Audio` objects created in code (others and you), not `<audio>` elements inside a component.

```ts
interface PlayerState {
  path: string | null;     // recording loaded
  playing: boolean;
  time: number; duration: number;
  activeSegment: number | null;
  mode: "remote" | "local" | "both";
  volumes: { remote: number; local: number };
}
play(path, atMs?)   pause()   seek(seconds)   setMode()   setVolume()
```

- `play(path)` for a different recording loads its files and starts. What was playing stops, because there is only one pair of `Audio` objects. That is the whole "starting playback in one tab pauses another" rule.
- The player bar at the bottom shows the title of what is loaded. Clicking the title focuses that recording's tab, or opens one.
- Clicking a line in any tab calls `play(thatTab.path, startMs)`.
- A tab highlights the active segment only when `player.path` is its recording. Auto-scroll happens only in the focused tab.
- Closing the last tab of the playing recording pauses and unloads.
- `mode` and volumes stay in `settings.json` as today.

### How Session.tsx splits

| Today in `Session.tsx` | Goes to |
|---|---|
| Recordings list, retention, purge | `recordings/list.ts`, `RecordingsList.tsx` |
| Open recording, edits, undo, autosave | `recordings/docs.ts` |
| Start, stop, live events | `recorder.ts`, `RecorderCard.tsx`, `LiveRecordingTab.tsx` |
| Auto-record tick | `recorder.ts` in phase 1, the backend in phase 5 |
| `quit-requested` | `recorder.ts` (stop), `docs.ts` (flush all), then `exit_app` |
| Playback | `player.ts`, `PlayerBar.tsx` |
| Model and remote source lookup, `runTranscription` | the backend, behind `transcribe.ts` |
| Transcribe, re-transcribe, AI runs | `transcribe.ts`, `ai.ts`, finishing through `docs.ts` |
| Session header | `RecordingHeader.tsx` |
| Delete dialog | `DeleteDialog.tsx` |
| `--session-head-h` measuring | gone. Each pane scrolls, so the header is a plain `position: sticky; top: 0` inside it |
| Status line | per-tab notices plus `Blocked` |

`Transcript.tsx` loses `extraViews`. It keeps Read and Edit. `StatsPanel` and `AiPanel` render in `DetailPanel` for the active tab.

One behaviour change comes with panes. Today the transcript scrolls with the page. With splits each pane scrolls on its own, so the pane body is the scroll container.

### Transcript layout

- The pane body centres a column of at most `70ch` of text plus a gutter of `9rem` on its left.
- Gutter, per block: a 24 px round picture or initials, the name, and the time in IBM Plex Mono below it. Text is in the column on the right.
- Under 560 px of pane width the gutter folds into one line above the text (picture, name, time), which is today's layout.
- This uses a container query on the pane, not a media query on the window, because a split pane can be narrow in a wide window.
- Join, leave and mute lines are small, muted, centred rows between blocks.
- Two views in Read, chosen in the transcript toolbar and remembered (`reader_layout`):
  - **Grouped**: a speaker's turns joined into paragraphs, one time per block, a new block after a 20 s pause. Today's reader.
  - **Each turn**: every turn on its own line with its own time in the gutter; the name and picture once per run of one speaker's turns. Wanted because a call with one or two speakers otherwise shows minutes under a single time.
- A recording in progress always uses Each turn (today `LiveTurns.tsx`), so text appears where the turn already is.

### Window size

- `tauri.conf.json`: `width: 1280`, `height: 800`, `minWidth: 640`, `minHeight: 480`. Still `visible: false`.
- Add `tauri-plugin-window-state` with `StateFlags::all() & !StateFlags::VISIBLE`. With the default flags the plugin shows a window on restore when it was visible last time, which would undo `--minimized`, and would keep the window hidden after a quit from the tray. Position is only restored when it lands on a connected monitor.
- Remove `max-width: 960px` from `.tab-content`. Width is handled by the columns.
- Under 900 px of window width the sidebar and the right panel leave the row and open as overlays over the panes, from their buttons in the top bar. Escape or a click outside closes them. Their open state for wide windows is remembered apart from this.

### Keyboard

| Keys | Does |
|---|---|
| Ctrl+Tab, Ctrl+Shift+Tab | Next, previous tab in the active pane |
| Ctrl+W | Close the active tab |
| Ctrl+Shift+T | Reopen the last closed tab |
| Ctrl+1 to Ctrl+9 | Tab by position in the active pane |
| Ctrl+\ | Split the active tab to the right |
| Ctrl+Alt+Left, Ctrl+Alt+Right | Focus the pane on that side |
| Ctrl+B | Show or hide the sidebar |
| Ctrl+Alt+B | Show or hide the right panel |
| Ctrl+F | Search in this transcript |
| Ctrl+Shift+F | Search all recordings |
| Ctrl+, | Open Settings |
| Space | Play or pause, when focus isn't in a text field |
| Ctrl+Z, Ctrl+Shift+Z | Undo, redo in the active recording |
| Arrow keys, Delete on a focused tab | The library's own: move between tabs, close |

One `keydown` listener on `window` in `src/workspace/shortcuts.ts` maps keys to store commands. No shortcut exists only as a shortcut. Each has a button or menu item too.

### Persistence

- `workspace.json` through tauri-plugin-store, separate from `settings.json`. It changes on every tab switch, and Settings has no reason to see it.
- Written 500 ms after the last change, and on `quit-requested`.
- On start: read it, drop tabs whose recording no longer exists, drop a live tab unless a recording is running, hand the layout to the library. If it fails to parse or the library rejects it, start with one empty pane and log it. That isn't a migration, a broken layout file should never keep the app from opening.
- Scroll positions are saved per tab. Player position is not.

## Settings window

### The window

- Label `settings`, about 900 x 720, resizable, remembered by the window-state plugin.
- Created on demand by a Rust command, `open_settings_window(section: Option<String>)`. If the window exists it is shown, unminimised and focused, and gets a `settings-navigate` event with the section. That makes it single-instance. If it doesn't exist it is built with `WebviewWindowBuilder` and the URL `index.html?section=<id>`.
- Closing it destroys it. `on_window_event` keeps its special case for `main` only. The tray's Quit and `app.exit` close it with the app.
- Same bundle. `main.tsx` reads the window label and renders `MainApp` or `SettingsApp`. Both components are exported so tests can render either.
- Capabilities: add `settings` to `windows` in `default.json` and `desktop.json`. Add the window-state permission.
- `SettingsApp` is today's `Settings` plus the version, data folder and log path block from `App.tsx`. Its 950 lines split by section into `settings/Recording.tsx`, `Discord.tsx`, `Models.tsx`, `Languages.tsx` next to the existing `AudioSettings`, `EngineSettings`, `AiSettings`. Sections stay collapsible. `section` in the URL or event opens and scrolls to one, which is what the "go fix it" buttons use.

### Keeping two windows in sync

Two webviews are two JS contexts. Module state isn't shared, so each kind of shared state needs a source both can hear.

**Settings.** tauri-plugin-store already solves it. Both windows calling `load("settings.json")` get the same store on the Rust side, and every `set` emits `store://change` to all webviews (read in the plugin's `store.rs`: `emit_change_event` uses `app.emit`). So:

- `settingsStore.ts` subscribes once with `store.onChange((key, value) => ...)` and passes the value to that key's `useSetting` subscribers. `setSetting` no longer notifies subscribers itself. The event does, in both windows, through one path.
- Every read and write goes through `settingsStore.ts`. Today `Session.tsx`, `aiConfig.ts` and `Settings.tsx` also call `load` directly.
- `Settings.tsx` stops keeping a copy of every setting in `useState` and writing eight keys back together every 400 ms. With two windows that pattern writes stale values over a key the other window just changed. Each field becomes `useSetting(key)` plus `setSetting(key, value)` on change. The store's own `autoSave` debounces the write to disk, so `useDebouncedSave` is only needed where a field wants validation before saving.
- The backend reads settings from the same store (`setting_str` already does), so it sees changes too.

**Installed models and engines.** The backend emits `installed-changed` with `{ what: "models" | "engines" }` when a download or removal finishes. `installed.ts` in each window listens and calls its existing refresh functions. The `.finally(refresh)` in `download()` goes away.

**Tasks.** Today `runTask` keeps the task list in the window that started the job, so a download started in Settings would never reach the main window's bar. The list moves to the backend:

- `src-tauri/src/tasks.rs` keeps `Vec<Task>` with `{ id, label, done, total, unit, cancellable }`. Jobs update it through a small handle. It emits `tasks-changed` with the whole list, at most four times a second, and right away when a task starts or ends.
- Commands: `list_tasks`, `cancel_task(id)`.
- `tasks.ts` becomes a mirror: `list_tasks` once, then the event. `useTasks()` and `timeLeftMs` stay. `runTask` and its listener maps go.
- The backend writes the labels, since it knows the model names. They follow the same writing rules as the rest of the UI.
- `TaskBar` in the main window shows everything. The settings window shows progress inline next to the thing being downloaded, from the same list.
- Download commands become joinable: a second `download_model_command` for a name already downloading waits for the first and returns its result. `download::lock_path` already serialises by path. This adds a map from task id to a shared result so two windows can't start two bars.
- Download errors stay with the caller, in that window's `installed.ts`, as today.

**What doesn't need syncing.** The recorder, the player, the workspace and open documents exist only in the main window. The settings window never opens a recording. Discord connection state is polled from the backend by whichever window shows it.

**Closing with unsaved input.** Fields save on change, so there is nothing to flush. The one exception is a field with validation, which saves on blur. The window's `onCloseRequested` blurs the focused field first.

## Backend

### Who writes recording.json

Today: `stop_recording` returns the state, the frontend calls `auto_save_project_command`, and the frontend is the only writer after that. Tomorrow three things write: the user's edits, the after-call queue and the live transcriber.

- `project.rs` gets `patch_project(path, f: FnOnce(&mut ProjectFile))`: lock by path, read, change, write to a temp file, rename. A `Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>`, the same idea as `download::lock_path`. `save_project`, `set_project_saved` and every backend writer go through it.
- After a write that didn't come from a window's own save, the backend emits `recording-changed` with `{ path, change }`. `change` is small and specific: `{ kind: "texts", items: [{ start_ms, end_ms, user_id, text }] }`, `{ kind: "transcription", value }`, `{ kind: "saved", value }`. Texts are matched to segments by start, end and user, the rule `placeTexts` uses today, so edits made meanwhile are kept.
- `docs.ts` applies the change to an open document and marks it dirty. Its next save then contains both the user's edits and the backend's texts. A save already on its way with the older state is overwritten by that next one.
- `stop_recording` saves the file itself and returns `{ path, state }`. `auto_save_project_command` goes away. This matters for auto-record and for the queue. A recording should exist on disk even if the webview is busy or hidden.
- `stop_recording` also waits for both capture threads to finish their WAV. Today `stop_audio_capture` only sets a flag and returns, so a transcription started right after Stop can read a file whose header isn't final yet.

### One transcriber

`src-tauri/src/transcription/job.rs` holds what `transcribe_session_command` and the live task in `start_recording` each do today.

```rust
pub struct Plan {            // resolved from settings.json for one language
    pub language: String,    // "en", "auto", ...
    pub main: ModelRef,      // Local(path) or Remote(config)
    pub english: Option<PathBuf>,
}
pub enum Blocker { NoModelChosen, ModelNotInstalled(String), EngineNotInstalled(EngineKind),
                   NoEngineForSystem, RemoteSourceMissing(String), GpuMissing(String) }

pub fn plan(app, language_id: &str, purpose: Purpose) -> Result<Plan, Blocker>;
pub struct Transcriber { /* servers started lazily, one per model */ }
impl Transcriber {
    pub async fn segment(&mut self, audio: &SegmentAudio) -> Result<Option<String>, String>;
}
```

- `plan` reads `languages`, `model_registry`, `remote_sources` and `engine` from the store. The frontend no longer resolves model paths or remote URLs. `Purpose` is `Live` or `Full`, which picks `liveModel` or `model`.
- `segment` does the checks both paths share: `MIN_SEGMENT_MS`, `SILENCE_RMS`, English-turn routing (not for `Live`), `speech_text` filtering.
- Audio is read as raw PCM from the track's file: 44-byte header, then `start_ms * 16` samples in. It doesn't go through `hound::WavReader`, because a file still being written has no final length in its header. Reads stop at the track's flushed length.

Three callers:

1. `transcribe_recording(path, language_id, only: Option<Vec<SegmentKey>>)`. The Transcribe button and re-transcribing one segment. Writes through `patch_project` every 20 segments and at the end. Returns when done. Cancellable through its task.
2. The queue (phase 6), which calls the same function.
3. The live follower, below.

### Transcribe while recording

What the live path does today, and what's wrong with it for a switch:

- It only exists if the recording was started with `live_realtime`. The server, the `AudioBuffer`s and the segment channel are all set up in `start_recording`.
- Segments reach it through `SEGMENT_FLUSH_TX`, which only `flush_pending` sends to. A segment finalised in `record_speaking_event` (the "gap exceeded" branch) or at stop never arrives.
- Results go into `LIVE_TRANSCRIPT_TEXTS` by arrival order. A segment skipped for silence pushes nothing, so every later text sits one index early against `segments`. Text ends up on the wrong line.
- Audio comes from a ring buffer of five minutes. Anything older can't be transcribed, so there is nothing to backfill from.
- The 500 ms tick that calls `flush_pending_if_elapsed` only runs in live mode. Without it a lone speaker's turn stays pending until someone else speaks.
- The session clock starts in `start_session`, each track's clock starts when its device opens. The 300 ms sleep papers over the offset.

New design:

**Recorder.** `session/recorder.rs` keeps the segment list as it does, and gains `finished_segments(from: usize) -> Vec<SessionSegment>` and a `tokio::sync::Notify` that fires when a segment is finalised, wherever that happens. `SEGMENT_FLUSH_TX`, `set_live_segment_tx` and `clear_live_segment_tx` go. The flush tick runs for every recording. Each finalised segment is also emitted to the frontend as `recording-segment`, so the live tab shows who spoke even with transcription off. Today it shows nothing in that case.

**One clock.** `start_recording` takes one `Instant` and gives it to the session and to both `WavRecorder`s. A track that opens late pads from that instant, so sample `ms * 16` in either file is the same moment as `start_ms` in a segment. The 300 ms sleep goes.

**Audio.** `WavRecorder` flushes its `BufWriter` after each write and publishes how many samples are on disk in an `AtomicU64`, shared with the recording's state. The follower reads segment audio from the file up to that count. That covers backfill and keeping up with one mechanism, for a call of any length. `audio/buffer.rs` and the `buffer` parameters through `start_audio_capture`, `FileTrack` and `WavRecorder` are deleted. Rust opens files on Windows with read sharing, so a second handle can read while the recorder writes. A Rust test proves it on both systems.

**Follower.** `transcription/live.rs`:

```rust
pub struct LiveState { on: bool, behind_ms: u64, waiting: usize, blocker: Option<Blocker>, error: Option<String> }

set_live_transcription(on: bool) -> Result<LiveState, Blocker>   // command
```

- On: `plan(language, Live)`. A blocker is returned to the caller and nothing starts. Otherwise spawn the follower task and return.
- The task keeps a cursor into the recorder's segment list. Loop: take the next finished segment, wait until the track has flushed past its end, call `Transcriber::segment`, store the text in `texts: HashMap<SegmentKey, String>` on the active recording, emit `transcript-segment` with `{ start_ms, end_ms, user_id, text }`. When there is nothing left, wait on the `Notify`.
- Backfill is the same loop. The cursor starts at 0, so switching on at minute 20 works through everything already said, oldest first, then keeps up. Texts are keyed by segment, never by arrival order.
- `behind_ms` is the time from the end of the last transcribed segment to now, `waiting` is the count of finished segments not yet done. Both go out in `live-transcription-state` after each segment. The header shows "Up to date", or "3 min behind, 14 turns waiting".
- Off: stop the task and drop the `Transcriber`, which kills the whisper-server. Texts stay. Switching on again starts a new server and continues with the segments that have no entry.
- The server starts once per switch-on, never per segment.
- While you are self-muted in Discord (phase 5), segments from your own track in that stretch are skipped.

**Stop.** `stop_recording` stops the follower, places the texts it has onto the segments by key, and saves. If the follower was behind, the recording is saved with `transcription: { state: "pending", resume_from_ms, model, language_id }` and the rest is finished as a normal job. In phase 2 that job runs right after stop. From phase 6 it is a queue entry.

**The setting.** `transcribe_while_recording` (default off) is read by `start_recording` in the backend, so manual Start and auto-record behave the same. The switch on the recording changes only that recording. The header says so: "On for this recording. Change the default in Settings."

**Frontend.** `recorder.ts` holds `LiveState` and the texts by key. The switch is a checkbox with `role="switch"`, labelled "Transcribe while recording".

### Why it can't run, and the way to fix it

One pattern for the whole app: a control that can't do its job stays clickable. Clicking it shows the reason and one button that goes to the fix.

```ts
interface Blocker {
  code: string;                       // "model-not-installed", "discord-not-connected", ...
  message: string;                    // "The medium.en model isn't downloaded."
  fix?: { label: string; run: () => void };   // "Download medium.en (1.5 GB)"
}
```

- `<Blocked blocker={...} />` is an inline notice under the control: the sentence, the fix button, a dismiss button. It isn't a tooltip, because a tooltip can't hold a button or be reached by keyboard. `role="status"`.
- A control with a blocker isn't `disabled`. It stays focusable and its click shows the notice. `disabled` stays for "busy right now", like Transcribe while a transcription runs.
- If the fix can run in place, it does: "Download medium.en" starts the download and the notice turns into its progress. If it needs a choice, it opens the settings window at the right section through `open_settings_window(section)`.
- Blockers for transcription come from the backend's `plan`, through `transcription_readiness(language_id, purpose)`, so the button, the switch and the queue can't disagree. `transcribe.ts` caches the answer and asks again on `store://change` and `installed-changed`.

Where it applies:

| Control | Blocker | Fix |
|---|---|---|
| Start recording | Discord isn't running | none, the message says to start Discord |
| Start recording | Not connected to Discord | Connect, or open Settings at Discord |
| Start recording | Not in a voice channel | none, "Join a voice channel first" |
| Transcribe, the switch, re-transcribe | No model chosen for this language | Open Settings at Languages |
| same | Model not downloaded | Download it |
| same | Chosen engine not installed | Download it, or open Settings at Engine |
| same | No engine for this system | Shows the install hint |
| same | Remote source has no address | Open Settings at Remote sources |
| same | Chosen graphics card is gone | Open Settings at Engine |
| Run an AI prompt | No transcript yet | Transcribe |
| Run an AI prompt | The command isn't installed | Open Settings at AI |
| Play | The audio file is missing | Show in folder |
| Auto-record in Settings | Discord not connected | Connect |

Today's examples of the old way: "Start live recording" is `disabled` with a `title`, Transcribe is `disabled` when a remote source is missing, and `startRecording` writes a sentence into the status line.

### Model slots

Today a language has `liveModel`, `regularModel` and optional `englishModel`, so the two default languages show four pickers.

New shape in `settings.json`:

```ts
interface Language {
  id: string;
  label: string;
  languageCode: string;      // "en", "auto", "no", ...
  model: string;             // was regularModel
  liveModel?: string;        // optional smaller model while recording; empty = model
  englishModel?: string;     // unchanged, non-English languages only
}
languages: Language[]        // was language_slots
default_language_id: string  // was selected_language_id
```

- Settings shows one picker per language, so two for the defaults. Under it a closed disclosure, "Use a smaller model while recording", holds the optional `liveModel`. Empty is the default and means the same model does both.
- The live model is per language, not one global setting. `base.en` is a good live model for English and wrong for Norwegian.
- A recording remembers its language (`language_id` in `recording.json`), set from `default_language_id` at start and changeable in its header. The queue needs it, since it runs without anyone choosing.
- Defaults: English `medium.en`, Multilingual `large-v3`, no live models.

### Queue (phase 6)

- `auto_transcribe`: `"off"` (default) or `"all"`. The UI is a checkbox, "Transcribe after every recording". The value is a string so "saved only" can be added without a rename.
- The queue has no file of its own. A recording's `transcription.state` is the queue:
  - absent: never asked for.
  - `pending`: waiting or running. `resume_from_ms` says how far it got.
  - `done`, with `model` and `language_id`.
  - `failed`, with `error`.
  - `cancelled`: the user stopped it. Auto-transcribe doesn't pick it up again.
- `stop_recording` writes `pending` when `auto_transcribe` is `"all"`. The Transcribe button writes `pending` too and returns at once. So there is one path, and Transcribe on a second recording waits its turn instead of being greyed out.
- `transcription/queue.rs` has one worker task, started in `setup`. It takes the oldest `pending` recording, calls `transcribe_recording` from `resume_from_ms`, writes texts every 20 segments with a new `resume_from_ms`, then `done`. One job at a time. Whisper uses the whole GPU or all cores, so two jobs would only slow each other.
- On start the worker scans for `pending`. That is the "continues after a restart" behaviour, and it resumes mid-recording.
- While a recording is running with the live follower on, the queue waits. One whisper-server at a time.
- If the live text was made with the same model the full pass would use, the job only does the segments still missing. If a smaller live model was used, the job redoes all of them with the full model.
- Each job is a task: "Transcribing Call with Alex with large-v3, 2 more waiting". Cancel sets `cancelled` and keeps the text so far. "Cancel all" clears every `pending`.
- If the job hits a blocker (model removed, engine missing), the recording is `failed` with the blocker, the queue pauses, and the task bar shows the reason with its fix button. It resumes on `installed-changed` or a settings change.
- Commands: `enqueue_transcription(path, language_id?)`, `cancel_transcription(path)`, `queue_state()`. Event: `queue-changed`.

Built, with these differences: the job is stored as `transcription` in `recording.json` with the models it was queued with, so changing the language's model later doesn't change what is waiting; the queue is first in, first out (audio waiting for transcription isn't purged, so nothing has to go first); a failed job doesn't pause the queue, it waits with its error and Try again; the setting is `transcribe_after_recording`; commands are `enqueue_transcription`, `retry_transcription`, `cancel_transcription` and `transcription_queue`, and the event is `transcription-queue`. The queue also waits while a call is being transcribed live.

**Retention.** `purge_old_recent` deletes unsaved recordings by age and size. Three rules keep it from fighting the queue:

1. Purge never deletes a recording that is `pending`, running, the one being recorded, or open in a tab. `purge_recent_command` takes `keep_paths: Vec<String>` instead of one `keep_path`, and the backend adds its own.
2. The queue takes the newest recordings first when it is catching up after being off, so it doesn't spend an hour on something about to expire.
3. Audio and text of unsaved recordings expire separately (decided). The existing `recent_retention_days` and `recent_max_gb` apply to the audio: when they hit, `others.wav` and `you.wav` are deleted and `recording.json` stays, marked `audio_removed: true`. It stays searchable and takes a few hundred kilobytes. Its tab shows the transcript with Play blocked: "The audio was deleted after 10 days." A new setting, `recent_text_retention_days` (0 = keep forever, the default), deletes the whole folder once the text is that old. A recording without any text is deleted with its audio, as today. This is what makes "transcribe everything so I can search it later" worth the electricity for unsaved recordings.

### Search across recordings (phase 6)

Scan an in-memory index. No database.

Built: `search.rs` checks file modified times on each search instead of being told about every write; a match is the whole segment text (segments are short) rather than a snippet with offsets; results open in a Search tab rather than under the sidebar list, and the sidebar box links to it.

- `src-tauri/src/search.rs` keeps, per recording: path, file modified time, title, place, participant ids, and for each segment with text its start, user id and the text lowercased.
- Built on a blocking thread at startup by reading every `recording.json`. Refreshed one recording at a time after every `patch_project` and delete.
- `search_recordings(query, limit) -> Vec<Hit>`, with `Hit { path, title, created_at, matches: [{ start_ms, user_id, snippet, match_start, match_len }] , total }`. Plain case-insensitive substring match, all words must appear in the segment. At most three snippets per recording, newest recording first.
- A query also matches people. Names and aliases that match add their user ids, and segments by those users are not returned for that alone, but recordings they took part in rank with a "with Alex" line. That keeps "alex" from returning every line Alex ever said.
- Size check: an hour of talk is about 60 kB of text. A thousand recordings is 60 MB in memory and a linear scan of that takes tens of milliseconds. That is fine up to a few thousand recordings. Beyond that, SQLite with FTS5 is the next step, and the command's shape wouldn't change.
- Frontend: the sidebar search box filters the list by title, place and people as today, at once. After 250 ms it also calls `search_recordings` and shows "In transcripts" under the list: recording title, then snippets with the match marked. Clicking a snippet opens the recording (or focuses its tab), sets that tab's `view.query` to the search text and scrolls to the segment at `start_ms`. Enter in the box moves focus to the first result.

### People (phase 5)

**Storage.** `people.json` in the app data folder, owned by the backend, not `settings.json`. It grows with every call, and the backend writes it while recording.

```json
{
  "201": {
    "username": "alice_k",
    "global_name": "Alice",
    "nicks": { "<guild id>": "Alice (ops)" },
    "avatar": "a1b2c3",
    "alias": "Alice Kvam",
    "first_seen": 1766300000,
    "last_seen": 1766310000
  }
}
```

- Keyed by Discord user id. The backend updates names, nick and avatar hash whenever a voice state for that user arrives during a recording. It never touches `alias`.
- Commands: `list_people`, `set_alias(user_id, alias)`. Event: `people-changed`. `people.ts` mirrors it.
- "Recordings in common" isn't stored. `ProjectMeta` gains `participant_ids` and `speaker_ids`, and the People list counts from the recordings list it already has.

**Per recording.** `recording.json` gains `participants` (the names and avatar hash as they were in that call) and `speaker_aliases` (`{ user_id: name }`, the override for this recording only).

**Resolving a name.** One order, used everywhere:

1. `speaker_aliases[id]` on the recording
2. `alias` in `people.json`
3. the server nick from that recording
4. `global_name`
5. `username`
6. `user_labels[id]` or the segment's `speaker_name` (what recordings have today)
7. the id

Aliases are global by default, with the per-recording override on top. That is decided.

Two small resolvers implement it, because both sides need names:

- `src/people.ts`: `nameOf(userId, recording?)` and `useName`. Used by the transcript, the editor's speaker picker, the sidebar rows and filters, the Speakers panel, stats, and `transcriptAsText` for AI prompts.
- `src-tauri/src/people.rs`: `display_name`. Used by search, by `ProjectMeta.speakers` and `others`, and by SRT and VTT export. `export_transcript` takes the recording's path and resolves names itself, instead of trusting the `speaker_name` the frontend sends.
- Both are tested against the same fixture, `tests/people_cases.json`, so they can't drift.

Folder names don't change when an alias is set. The folder is the `session_id`, and the title in the UI comes from the resolved names.

**Where you set an alias.**

- People list: click a person to open their tab. Fields: alias, then read-only Discord names. Below, the recordings you share, each opening in a tab.
- Any transcript: click a speaker's name in the gutter, or in the Speakers panel. A small popover has the alias field, "Only in this recording" as a checkbox, and "Open person".

**Pictures.**

- Discord sends `user.avatar`, a hash, in every voice state. d-scribe ignores it today. The backend stores it in `participants` and `people.json`.
- When a hash is first seen, a background task downloads `https://cdn.discordapp.com/avatars/{id}/{hash}.png?size=64` to `cache/avatars/{id}/{hash}.png` in the app data folder. Once per hash, quietly, with no retry storm: a failure is retried the next time that user is seen.
- A recording points at the hash that was current then, and the file stays in the cache, so an old recording keeps the old picture after the person changes theirs.
- No hash, no file or no network: initials on the person's colour.
- Colour: eight CSS variables, `--speaker-1` to `--speaker-8`, defined in `App.css` for light and dark, picked by a hash of the user id. The same person has the same colour in every recording. The transcript gutter and the stats chart use the same variable. The palette needs a contrast check in both themes before it ships.
- Pictures are plain 24 px circles in the gutter and 32 px in the People list. No ring, no status dot.
- The frontend loads them through `convertFileSrc`. The asset scope already allows it.
- Server icons work the same way: `GET_GUILD` returns `icon_url`, cached as `cache/guilds/{guild_id}.png`, shown at 16 px in sidebar rows and the server filter. Refreshed when the URL changes.

### More from Discord (phase 5)

All of this uses the `rpc` scope d-scribe already asks for. No new scopes, ever, without a decision. Checked against Discord's RPC documentation on 21 December 2026. The page states no scope for any of these events and commands and uses `["rpc", "identify"]` in its examples. That is a check of the docs, not of the real client, so each item is tried against real Discord before it merges, and the fake is fixed to match what real Discord does.

| What | RPC | Documented data |
|---|---|---|
| Join and leave | `SUBSCRIBE` `VOICE_STATE_CREATE`, `VOICE_STATE_DELETE` with `channel_id` | a voice state: `user` (id, username, avatar), `nick`, `voice_state` |
| Mute and deafen | `SUBSCRIBE` `VOICE_STATE_UPDATE` with `channel_id` | `voice_state` with `mute`, `deaf`, `self_mute`, `self_deaf`, `suppress` |
| Names | the same voice states | `username`, `nick`. `global_name` isn't in the documented example but real Discord sends it, and the fake already does |
| Server icon | `GET_GUILD` | `icon_url` |
| Channel switch | `SUBSCRIBE` `VOICE_CHANNEL_SELECT`, no arguments | `channel_id`, `guild_id` |
| Devices (log only) | `GET_VOICE_SETTINGS` | `input` and `output` with `device_id` and `available_devices` of `{ id, name }` |
| Connection (log only) | `SUBSCRIBE` `VOICE_CONNECTION_STATUS`, no arguments | `state`, `hostname`, `pings`, `average_ping`, `last_ping` |

**Join and leave.** The three voice-state subscriptions follow the channel exactly like the speaking ones do in `set_speaking_subscription`. While recording, each event becomes an entry in `events` in `recording.json`, timed on the recording's clock:

```json
{ "at_ms": 724000, "kind": "join", "user_id": "202" }
{ "at_ms": 912000, "kind": "leave", "user_id": "202" }
{ "at_ms": 1010000, "kind": "voice", "user_id": "201", "self_mute": true, "self_deaf": false, "mute": false, "deaf": false, "suppress": false }
```

The transcript shows join and leave as lines between blocks: "Alex joined, 12:04". Someone who joins mid-call is added to `participants`. Today `user_labels` is a snapshot from the start.

**Mute.** `voice` events mark stretches. In the transcript a muted stretch of a minute or more gets a line, "Alex muted, 12:10 to 12:31", and shorter ones are left out. While you are self-muted, segments on your own track are not transcribed, live or after. The microphone file also holds silence for that stretch (decided, the roadmap's "mute-aware recording"): `silence_mic_when_muted`, on by default, a toggle in Settings > Recording. The mic capture keeps running and its samples are replaced with zeros while muted, so timing stays right.

**Auto-record from events.** The member list in the backend is kept current by these events, not only by the 2 s poll. With that, the auto-record state machine moves from `Session.tsx` to Rust (`auto_record.rs`): start at two members, stop on leaving the channel or after `AUTO_STOP_GRACE_MS` alone, skip a channel after a manual Stop. Reasons: webviews throttle timers in hidden windows and d-scribe spends its life in the tray, the logic gets tests against the fake Discord, and the 3 s `get_channel_info_command` poll in `Session.tsx` goes away. It emits `recording-started` and `recording-stopped`, and `recorder.ts` reacts to those the same way for manual and automatic recordings.

### Rules for automatic recording and transcription (phase 5)

Asked for by the user: easy global switches, and a say in which calls they apply to.

**Switches in the top bar.** Two switches, Auto-record and Auto-transcribe, always visible. They are the same settings as in the settings window (`auto_record`, `transcribe_while_recording`; from phase 6 Auto-transcribe also covers transcribing after Stop, `auto_transcribe`). Turning Auto-record on still asks once for confirmation, as today. The top bar switches come with the shell in phase 3; the rules below come in phase 5.

**Rules.** Each of the two has its own list and a mode:

- **Everyone except these** (the default; an empty list means every call).
- **Only these.**

A list holds servers, channels and people. A person stands for your 1:1 calls with them, not for every call they are in: a server or group call matches by its channel or server only, a 1:1 call matches when the other person is on the list. "Only these" runs when the call matches; "Everyone except these" runs when it doesn't. So "Only these: Alex, the Gaming server" records calls with Alex and calls on that server, and "Everyone except these: Sam" records everything but your calls with Sam.

**When rules are checked.** When auto-record would start a recording, and when auto-transcribe would switch on for one. Who is in the call never changes whether it matches (a 1:1 call is always with the same person), so a recording never stops or pauses because someone joined.

**Manual always wins.** Start and the recording's own switch ignore the rules. Rules only decide what happens automatically.

**Where to edit.** The settings window (Recording section, one list per switch, items picked from servers, channels and people you have been in calls with). Shortcuts where the thing is: a person's popover and tab ("Never auto-record calls with Alex"), the recording in progress's menu ("Never auto-record in this channel"), and the menu next to each top bar switch, which shows the mode and the list and links to the settings window.

**Stored** in `settings.json`:

```
auto_record_rules:     { mode: "except" | "only", items: RuleItem[] }
auto_transcribe_rules: { mode: "except" | "only", items: RuleItem[] }
RuleItem = { kind: "server" | "channel" | "person", id: string, name: string }   // name for display only; a person matches 1:1 calls only
```

**Where the logic lives.** `auto_record.rs` (phase 5) already owns the member list and the start and stop decisions, so the matching is one pure function there, `rule_matches(rules, call) -> bool`, with unit tests, used for both lists.

**Channel switches.** Subscribe to `VOICE_CHANNEL_SELECT` and, once it is seen working against real Discord, slow the `GET_SELECTED_VOICE_CHANNEL` poll from 2 s to 15 s as a safety net. Until then the poll stays as it is.

**Logging only, no UI.** On connect and on `VOICE_SETTINGS_UPDATE`, log Discord's selected input and output device by name. Compare the input device's name with d-scribe's microphone (`mic_device_id`, or the system default) and log a warning when they differ. Subscribe to `VOICE_CONNECTION_STATUS` and log state changes and the average ping, at most one line a minute. This is for reading bug reports. It touches only `client.rs`, so it can ship with any phase.

**Out of scope, decided.** Text chat from the call, notifications, friends and activities. None of them are read or stored.

**The fake.** `tools/fake-discord` sends `avatar: null`, all mute flags false and `icon_url: null` today, and has no voice-state events. It needs: avatar hashes and a server icon in scenarios, `VOICE_STATE_CREATE`, `UPDATE` and `DELETE` when scenario members join, mute and leave, `VOICE_CHANNEL_SELECT`, `GET_VOICE_SETTINGS`, `VOICE_CONNECTION_STATUS`, and a small HTTP route that serves avatar and icon images so the download and cache are tested. The CDN base URL becomes overridable like `DSCRIBE_DISCORD_API`. Each addition gets a case in `tools/fake-discord/tests/protocol.rs`.

### Commands

New

| Command | Phase | Does |
|---|---|---|
| `list_tasks`, `cancel_task(id)` | 1 | Task list for every window |
| `transcribe_recording(path, language_id, only?)` | 1 | Replaces `transcribe_session_command`. Resolves models itself, writes the file |
| `transcription_readiness(language_id, purpose)` | 2 | `null` or a blocker |
| `set_live_transcription(on)` | 2 | The switch |
| `recording_state()` | 2 | Whether a recording runs, its segments, texts and live state. For a window that reloads |
| `open_settings_window(section?)` | 4 | Creates or focuses the settings window |
| `list_people`, `set_alias(user_id, alias)` | 5 | People list |
| `enqueue_transcription(path, language_id?)`, `cancel_transcription(path)`, `queue_state()` | 6 | Queue |
| `search_recordings(query, limit)` | 6 | Search |

Changed

| Command | Change |
|---|---|
| `start_recording` | Loses every `live_*` argument. Takes `audio_sources` only, reads the rest from settings. Returns the recording's id |
| `stop_recording` | Waits for the WAV files, saves `recording.json`, returns `{ path, state }` |
| `purge_recent_command` | `keep_paths: Vec<String>` |
| `export_transcript` | Takes `path` and `format`, resolves names in the backend |
| `download_model_command`, `download_engine_command` | Joinable, report through the task list |
| `list_projects_with_meta_command` | `ProjectMeta` gains `participant_ids`, `speaker_ids`, `guild_id`, `transcription`, `audio_removed` |

Removed: `transcribe_session_command`, `auto_save_project_command`, `resolve_model_path_command` (no caller left once the backend resolves models).

Events

| Event | Payload | From phase |
|---|---|---|
| `tasks-changed` | the task list | 1 |
| `recording-changed` | `{ path, change }` | 1 |
| `installed-changed` | `{ what }` | 1 |
| `recording-segment` | a finalised segment | 2 |
| `transcript-segment` | `{ start_ms, end_ms, user_id, text }` (was index-based) | 2 |
| `live-transcription-state` | `LiveState` | 2 |
| `settings-navigate` | `{ section }` | 4 |
| `people-changed` | none | 5 |
| `recording-started`, `recording-stopped` | `{ id }`, `{ path }` | 5 |
| `recording-event` | a join, leave or voice event | 5 |
| `queue-changed` | queue state | 6 |

## Data model

### recording.json

```jsonc
{
  "session_id": "2026-12-21 14.32 Call with Alex",
  "created_at": 1766327520,
  "title": null,
  "saved": false,
  "guild_name": null, "guild_id": null,
  "channel_name": null, "channel_id": "…", "channel_type": 1,
  "self_user_id": "100",
  "user_labels": { "100": "You", "201": "Alex" },
  "segments": [{ "start_ms": 0, "end_ms": 4200, "user_id": "201", "speaker_name": "Alex" }],
  "transcript_texts": ["…"],
  "audio_paths": { "loopback": "others.wav", "microphone": "you.wav" },
  "ai_outputs": [],

  // new
  "language_id": "en",                                   // phase 2
  "transcription": {                                     // phase 2, queue states in 6
    "state": "pending",                                  // pending | done | failed | cancelled
    "model": "medium.en", "language_id": "en",
    "resume_from_ms": 724000, "error": null
  },
  "participants": {                                      // phase 5
    "201": { "username": "alex_b", "global_name": "Alex", "nick": null, "avatar": "a1b2c3" }
  },
  "speaker_aliases": { "201": "Alex B." },               // phase 5
  "events": [{ "at_ms": 724000, "kind": "join", "user_id": "202" }],   // phase 5
  "audio_removed": false                                 // phase 6
}
```

Removed: `live_mode_enabled` and `live_transcript_texts`. Live text is the recording's text until a full pass replaces it, and nothing in the UI reads the separate copy today. `transcriptOps.ts` drops its `liveTexts` handling with it.

Kept as they are: `user_labels` and `speaker_name`. They are the last step of name resolution, which is what lets today's test recordings keep showing names without a migration.

### settings.json

| Key | Change |
|---|---|
| `language_slots` | becomes `languages`, with `model`, optional `liveModel`, optional `englishModel` |
| `selected_language_id` | becomes `default_language_id` |
| `transcribe_while_recording` | new, boolean, default false |
| `transcribe_after_recording` | new, boolean, default false: queue each recording when it stops |
| `recent_text_retention_days` | new, days to keep an unsaved recording's text after its audio is gone, 0 = forever (default) |
| `silence_mic_when_muted` | new, default `true`: write silence to `you.wav` while you are self-muted in Discord |
| `auto_record_rules`, `auto_transcribe_rules` | new (phase 5), `{ mode, items }`, default `{ mode: "except", items: [] }` |
| `reader_layout` | new (phase 3), `"grouped"` or `"turns"` |
| everything else | unchanged |

No conversion from the old keys. The old ones are ignored and the defaults apply.

### New files in the app data folder

| File | Holds |
|---|---|
| `workspace.json` | Tabs, splits, sizes, per-tab view state |
| `people.json` | People by Discord user id |
| `cache/avatars/{user_id}/{hash}.png` | Profile pictures |
| `cache/guilds/{guild_id}.png` | Server icons |
| `.window-state.json` | Written by the window-state plugin |

## Testing

### Frontend

The rules stay. Tests render the real app, find things by role and visible text, and talk to `fakeBackend.ts`.

Harness changes:

- `renderApp()` waits for `getByRole("heading", { name: "Recordings" })` today. It will wait for the sidebar's Recordings tab. `openRecording`, `backToList`, `goToTab` and `showTranscriptTab` in `ui.tsx` are rewritten once for the new layout, and the tests that use them keep their meaning. New helpers: `openInNewTab(place)`, `closeTab(name)`, `tabs()`, `splitRight(name)` through the tab's menu, `panel(section)`.
- No drag and drop in tests. Splits and moves go through the tab menu and keyboard, which call the same store commands as a drop.
- `renderSettings()` renders `SettingsApp`. `renderBoth()` renders `MainApp`, then calls `vi.resetModules()` and imports `SettingsApp` again, so the two trees have separate copies of every store, like two webviews, and one `FakeBackend`. That is how cross-window sync is tested for real: change a setting in one tree and see it in the other, start a download in the settings tree and see the bar in the main tree.

`fakeBackend.ts` needs:

- `plugin:store|set` emits `store://change` with `{ path, resourceId, key, value, exists }`, as the plugin does.
- A task list: `backend.task(id, patch)` updates it and emits `tasks-changed`. `list_tasks`, `cancel_task`.
- `installed-changed` after a controlled download settles.
- `transcribe_recording` as a controlled command that, when the test settles it, writes texts into `backend.projects` and emits `recording-changed`.
- `stop_recording` stores `nextRecording` and returns `{ path, state }`.
- Recorder helpers: `backend.speak(userId, startMs, endMs)` emits `recording-segment`, `backend.liveText(key, text)` emits `transcript-segment`, `backend.liveState(patch)`.
- `transcription_readiness` computed from `settings`, `installedModels` and `engine`, so blocker tests set up state, not answers.
- `open_settings_window` recorded in `calls` with its section.
- People: `backend.people`, `list_people`, `set_alias`, `people-changed`.
- Queue and search: `queue_state`, `enqueue_transcription`, and `search_recordings` implemented over `backend.projects` with the same substring rule.
- Window plugin calls the shell makes (`plugin:window|*` for the label) answered or mocked with `mockWindows`.

Tests to add, by phase:

1. Groundwork: none new. The existing suite passing unchanged is the proof. One addition: a transcription that finishes while its recording is closed ends up in the file, through the new event path.
2. Switch: on during a recording backfills earlier turns in order. A silent turn doesn't shift later text. Off keeps text. The behind line shows. Each blocker shows its sentence and its fix does what it says. The setting applies to auto-record. One Start button.
3. Workspace: clicking an open recording focuses its tab instead of opening a second one. Ctrl+click opens a tab in the background. Ctrl+W closes. Ctrl+Tab cycles. Split right shows two transcripts. Play in one tab stops the other and the player bar names the new one. The live tab becomes the recording on Stop. An unmounted tab's running transcription still lands. Restart restores tabs, with a deleted recording's tab dropped. Narrow window folds the columns (set `window.innerWidth` and the container size).
4. Settings window: the Settings button calls `open_settings_window`. Sync both ways with `renderBoth()`. A fix button opens the right section.
5. People: alias from the list shows in an open transcript, the sidebar, the filter, the AI prompt input and the export call. The per-recording override wins in that recording only. Initials when there is no picture. Join and leave lines.
6. Queue and search: Stop with auto-transcribe on queues a job. Two recordings run one after the other. Cancel keeps text. A pending recording on start is picked up. Search shows snippets and a click lands on the line.

`baseline.test.tsx` keeps its role: if it fails, the harness is broken.

### Rust

- `project.rs`: `patch_project` under two threads writing the same file. Texts placed by segment key survive a concurrent edit. Purge keeps pending, open and running recordings. Expired audio removes the WAV files only; expired text removes the folder.
- `audio/wav.rs`: a second handle reads samples from a file while the recorder writes. The flushed count never runs ahead of the file. Two recorders given one start instant line up.
- `session/recorder.rs`: every way a segment is finalised wakes the follower, including the "gap exceeded" branch and stop.
- `transcription/job.rs`: `plan` for each blocker, on temp folders. Short and silent segments return no text without calling the server.
- `transcription/live.rs`: against a fake `Transcriber`, switching on late backfills in order, off and on again continues, a skipped segment doesn't shift keys, `behind_ms` falls to zero.
- `transcription/queue.rs`: one at a time, resume from `resume_from_ms`, cancel, pause on a blocker.
- `search.rs`: build, refresh one recording, match rules.
- `people.rs`: the shared name cases. Avatar download against the fake's HTTP server, cache hit on the second call, fallback when it is down.
- `discord_rpc/client.rs` against the fake: join, leave and mute events arrive and are timed. Subscriptions follow a channel switch. Auto-record starts, stops after the grace period, and skips after a manual stop.
- `tasks.rs`: updates are throttled, start and end are not.
- `engine_check.py` in CI is unaffected.

### By hand

The AGENTS.md checklist still applies to any change under `audio/`, `discord_rpc/` or `engine.rs`. Add for phase 2: switch on at minute 10 of a real call on a GPU engine and on CPU, watch it catch up, switch off, stop. For phase 5: every Discord item against real Discord, with a second account joining, muting and leaving.

## Phases

The order differs from the first suggestion (switch, window, people, queue, workspace). The reason is rework. Four of the five features change what `Session.tsx` does: the switch changes recording, people change how every name is drawn, the queue changes how transcription finishes, and the workspace takes the component apart. Built in the suggested order, three features would be written into a 1300-line component and then moved. People and search would also be built twice on screen, once in today's page and once in the sidebar.

So the order is: take `Session.tsx` apart first, with no visible change. Then the switch, which is mostly backend and whose one piece of UI moves unchanged into the workspace later. Then the workspace, so that People and search are built once, in the sidebar and right panel where they belong. People comes before search because search matches names and shows them.

Each phase ships on its own and leaves the app working.

### 1. Groundwork

No visible change beyond bug fixes.

Built so far: the stores (`recordings/docs.ts`, `recordings/list.ts`, `recordings/ai.ts`, `recorder.ts`, `player.ts`, `transcribe.ts`, `status.ts`) with `Session.tsx` reading them, `patch_project` with `place_texts` and `recording-changed`, `stop_recording` that waits for the WAV files and saves, and `transcribe_recording` with model lookup in the backend (`resolve_model`). The language slot is still resolved in the frontend and passed as model ids, since phase 2 replaces the slots anyway.

Moved out of this phase, to where they are first needed: the backend task list (`tasks.rs`), `installed-changed`, `settingsStore.ts` listening to `store.onChange` and per-key Settings fields go to phase 4 (they only matter with a second window). The pane library spike opens phase 3.

- Stores: `recordings/docs.ts`, `recordings/list.ts`, `recorder.ts`, `player.ts`, `transcribe.ts`. `Session.tsx` becomes a thin component that reads them, with the same UI.
- Backend: `patch_project` and `recording-changed`. `stop_recording` saves and waits for the WAV files. `transcribe_recording` with `plan` in the backend. `tasks.rs` and the mirrored `tasks.ts`. `installed-changed`.
- `settingsStore.ts` listens to `store.onChange`. Remove direct `load("settings.json")` calls. `Settings.tsx` fields read and write per key.
- The library spike.
- Touches: `Session.tsx`, `Settings.tsx`, `aiConfig.ts`, `tasks.ts`, `installed.ts`, `settingsStore.ts`, `lib.rs`, `project.rs`, new `transcription/job.rs`, `tasks.rs`, `fakeBackend.ts`.
- Done when the existing tests pass with only harness changes for the renamed commands.

### 2. Transcribe while recording

Built so far: one clock shared by the session and both WAV files; `WavRecorder` flushes every 100 ms and publishes how many samples are on disk, so the follower reads the WAV itself (`buffer.rs` is gone). `live.rs` is the follower: a switch with backfill, oldest turn first, texts keyed by start and end. `recording-segment` comes from a 500 ms tick in `lib.rs`. `stop_recording` places the follower's texts and returns the turns it hadn't reached as `untranscribed`, which `recorder.ts` finishes as a normal `transcribe_recording` job with `only`. `transcription_blocker` backs the notices (`Blocked.tsx`) on Start, Transcribe, the switch and re-transcribe. Language slots keep the `language_slots` key and the names `regularModel` / optional `liveModel` (the rename to `languages` and `language_id` on recordings waits for phase 6, where the queue needs them). AI and Play blockers come with the workspace in phase 3.

- Recorder: `finished_segments`, `Notify`, flush tick always on, `recording-segment`. One clock.
- Audio: flush and flushed count, raw PCM reads, delete `buffer.rs`.
- `transcription/live.rs`, `set_live_transcription`, `live-transcription-state`.
- One Start button. The switch in the recording header. The `transcribe_while_recording` setting.
- `Blocked` and `transcription_readiness`, applied to Start, Transcribe, the switch, re-transcribe, AI and Play.
- `languages` with one model each and the optional live model. `language_id` on recordings.
- Remove `live_mode_enabled`, `live_transcript_texts`, the Live badge.
- Touches: `lib.rs`, `session/recorder.rs`, `audio/mod.rs`, `audio/wav.rs`, `transcription/`, `recorder.ts`, `transcribe.ts`, the recording view, the Languages section of Settings, `transcriptOps.ts`.
- Needs the hand check on Windows and Linux.

### 3. Workspace

Built so far: the spike passed all five checks (`src/__tests__/paneLibrary.test.tsx`), so `react-resizable-panels` 4.27.6 is pinned. The window is 1280 x 800 with the window-state plugin. Top bar with the Auto-record and Auto-transcribe switches, sidebar (recorder card, recordings list), tabs in split panes (`workspace/store.ts`, `workspace/Panes.tsx`, `workspace.json`), right panel with Stats and AI, bottom bar with the player, status line and tasks. Overlays under 900 px. The reader's gutter, the 70 character column and the Grouped and Each turn views. `Session.tsx` is gone. Shortcuts: Ctrl+W, Ctrl+Tab, Ctrl+Shift+T, Ctrl+1 to 9, Ctrl+\, Ctrl+B, Ctrl+Alt+B, Ctrl+, and Space.

Different from the plan above, on purpose:

- One tab per recording in the whole window, not per pane. Tab ids come from the ref, so opening a recording that is open anywhere focuses it. "Move to the side" moves the tab rather than copying it.
- Hidden tabs stay mounted (`keep-mounted`, with `lazyTabContent`), so scroll position, Read or Edit and the search box survive a tab switch without saving view state. Scroll positions are not saved across a restart.
- The empty pane has the sentence but no Start button: Start lives in the sidebar card, and two would be confusing.
- The sidebar card's button is "Stop"; the live tab's is "Stop recording".
- No system title bar: the top bar moves the window and has minimize, maximize and close (close hides to the tray). Dropdowns draw their own arrow, since WebKitGTK draws GTK-themed selects.
- The reader: one left-aligned column, the speaker's name above a run of turns and each turn's time to its left (Each turn), or the time beside the name (Grouped). The gutter beside the column read as too much empty space.
- Not yet: Ctrl+F, Ctrl+Shift+F, Ctrl+Alt+Left and Right, the Speakers section (phase 5), People in the sidebar (phase 5).

- Window: 1280 x 800, minimum size, window-state plugin, remove the 960 px cap.
- Top bar switches for Auto-record and Auto-transcribe.
- Shell: top bar, sidebar with `RecorderCard` and `RecordingsList`, `Panes` with the library, `DetailPanel`, bottom bar with `PlayerBar` and `TaskBar`.
- `workspace/store.ts`, `workspace.json`, shortcuts, tab menu.
- `RecordingTab`, `LiveRecordingTab`. `Transcript` loses `extraViews`. Gutter layout with the 70 character column. The Grouped and Each turn views.
- Narrow window behaviour.
- Settings stays a tab-like page for this phase: a "Settings" tab kind in the panes, so nothing is lost before phase 4.
- Touches: `App.tsx`, `App.css`, `Session.tsx` (deleted at the end), `Transcript.tsx` and its CSS, `RecordingsOverview.tsx` (becomes `RecordingsList`), `PlaybackBar.tsx`, `tauri.conf.json`, `Cargo.toml`, capabilities, `ui.tsx`.
- This is the largest phase. It can merge in two steps behind no flag: first the shell with one pane and no tab strip, then tabs and splits. The store has panes from the first step, so the second adds rendering, not a new model.

### 4. Settings window

Built so far: `open_settings_window(section)` in `tray.rs` makes or focuses the `settings` window (900 x 720, no system title bar, like the main window), with a Settings item in the tray menu. `main.tsx` renders `SettingsApp` or `App` by window label. Pages on the left instead of collapsible sections: Recording, Audio, Discord, Models, Languages, AI, About, one file each in `src/settings/`. `?section=` and `settings-navigate` pick the page; Open Settings on a notice goes to the page that fixes it (`sectionForBlocker`). Every field reads and writes its own key; `settingsStore.ts` listens to the store's change event and skips the events for its own writes. The Settings tab is gone.

Different from the plan above, on purpose:

- No backend task list. Downloads run in the main window, which is always there (hidden in the tray): the settings window sends `run-download`, the main window sends its tasks and download errors as `jobs-state` and the result as `download-finished`, and `installed-changed` makes both windows read the lists again. A download keeps going when Settings closes, and the main window's task bar shows it. `tasks.rs` and joinable download commands aren't needed.
- Pages rather than collapsible sections: the window has room for a list of pages, and "go fix it" can show one page instead of opening a section in a long column.
- Tests render the settings window next to the app (`openSettingsWindow` in `ui.tsx`), or alone with `mockWindows("settings")` to test what goes between the windows (`settingsWindow.test.tsx`).

- `open_settings_window`, the `settings` window, capabilities, `main.tsx` choosing the root.
- `SettingsApp`, sections split into files, `settings-navigate`, fix buttons pointing at sections.
- Remove the interim Settings tab.
- `renderBoth()` and the sync tests.
- Touches: `lib.rs`, `tray.rs` (a Settings item in the tray menu is cheap here), `main.tsx`, `Settings.tsx`, capabilities.
- Small, and independent of phase 3 apart from the button. It could go before phase 3 if the workspace slips.

### 5. People

Built so far (step 1, names): `people.rs` keeps `people.json` (names, nicknames by server, avatar hash, alias, first and last seen) and resolves names with `display_name`; `people.ts` mirrors it with `resolveName`, `useNames` and `nameOf`. Both follow `tests/people_cases.json`. Recordings store `participants` (from the channel's voice states, including people who join mid-call, picked up by the 500 ms tick) and `speaker_aliases`. `ProjectMeta` gains `speaker_ids`, `people` (id to resolved name, you left out) and `guild_id`. `export_transcript` takes the recording's path and resolves names itself. The sidebar has Recordings and People; a person opens as a tab (name field, Discord names, recordings together); a speaker's name in the reader and in the new Speakers section of the right panel opens a small panel to rename them, everywhere or only in this recording, or to open the person.

Step 2, pictures: `images.rs` downloads a profile picture once per hash to `cache/avatars/{id}/{hash}.png` and a server icon to `cache/guilds/{id}.png` (its URL in `{id}.url`; a new URL replaces the file; Discord's `.webp` URL is asked for as a 64 px PNG), in the background when a recording starts and when someone joins, and emits `images-changed`. Ids and hashes that aren't letters, digits or `_` are refused. The CDN is `DSCRIBE_DISCORD_API` when set, so the fake serves pictures too. `images.ts` builds the file URLs from the app data folder; `Avatar` shows the picture or initials on `--speaker-1` to `--speaker-8` (white initials pass 4.5:1 on each), `GuildIcon` shows nothing until the icon is there. Pictures sit beside names in the reader, the Speakers section, the People list and the person tab; icons in the recordings list.

Step 3, events (first part): the client subscribes to `VOICE_STATE_CREATE`, `UPDATE` and `DELETE` with the speaking events (a failed voice-state subscription is logged, not fatal) and applies them to the channel it publishes, so `ChannelInfo` has who is there and their mute flags (`voice`) within one event, not one poll. The 500 ms tick compares that with the recording's last view (`observe_voice`) and appends `events` (`join`, `leave`, `voice` with the flags) to `recording.json`; whoever is muted at the start gets a `voice` event at 0. The reader shows "Dan joined, 0:20", "Dan left, 0:32" and mutes of a minute or more ("Bob muted, 0:10 to 1:20") as lines between turns, splitting a run of turns where a line falls inside it (`callNotes.ts`). The recording in progress doesn't show them yet. The fake sends the three events and has a `voice` step and `mute`/`unmute` commands.

Step 3, your mute: `discord_rpc` keeps `self_silenced()` (you are muted, deafened, server-muted or suppressed) current from the same voice states. With `silence_mic_when_muted` on (the default; "Don't record my microphone while I'm muted" in Settings > Recording), the mic track writes each block as zeros while it says yes, so the file keeps its length. Your own turns while muted aren't filtered separately: Discord sends no speaking events for a muted user, and silent audio is skipped by the `SILENCE_RMS` check anyway. `start_recording` now reads its settings (devices, merge buffer, this one) from `settings.json` itself, so auto-record in the backend can call it.

Step 3, auto-record in the backend: `auto_record.rs` as planned, ticking every second (the events keep the member list current, so a 1 s tick is enough without waiting on Discord). `rule_matches` is there too, and the loop reads `auto_record_rules` and `auto_transcribe_rules`. The window learns about automatic recordings from `recording-started` (channel name, and why transcription didn't start if it couldn't) and `recording-stopped` (the saved recording), and asks `recording_in_progress` on load. The 3 s poll in `recorder.ts` is gone.

Step 3, rules: `rules.ts` holds the lists; Settings > Recording has an editor under each switch (mode, the list with Remove, and an Add picker of the servers, channels and people from your recordings and `people.json`). Shortcuts, worded for what they do ("Don't auto-record calls with Bob", "Auto-record calls in general"): two on a person's tab (their 1:1 calls), and the recording in progress's More menu for its channel and server, or the person in a 1:1 call (`recording_in_progress` carries the session's `place`). Two changes from the plan: the transcription list also applies to recordings you start yourself (the backend switches transcription on in `begin_recording` for both, so "don't transcribe calls with Sam" holds either way; the recording's own switch still overrides), and the menu next to each top bar switch isn't built yet.

Step 3, Discord logging and channel switches: after AUTHENTICATE the client subscribes to `VOICE_CHANNEL_SELECT`, `VOICE_SETTINGS_UPDATE` and `VOICE_CONNECTION_STATUS` (failures logged, not fatal) and reads `GET_VOICE_SETTINGS`. A channel select reads the selected channel at once; the 2 s poll stays until this is seen working against real Discord. Discord's microphone and speakers are logged by name, and a recording start logs a warning when Discord's microphone isn't the one d-scribe records (`warn_if_mic_differs`, names compared loosely, "Default" read as the system default). Connection state changes are logged, the average ping at most once a minute.

Different from the plan above, on purpose:
- The server filter has no icons: a `select` can't show pictures.
- The People list also shows people who are only in older recordings (from `ProjectMeta.people`), so it isn't empty until the next call.
- You are left out of `people.json` and the People list.
- Stats and AI prompts get the resolved names by mapping the segments' `speaker_name` before they read them, so neither needed its own resolver.


- `people.json`, `people.rs`, `people.ts`, name resolution on both sides, the shared fixture.
- `participants`, `speaker_aliases`, `events` in `recording.json`.
- People list in the sidebar, person tab, alias popover, Speakers panel.
- Pictures, colours, server icons, the cache.
- Voice-state subscriptions, join, leave and mute lines, skipping self-muted stretches.
- Auto-record in the backend. `VOICE_CHANNEL_SELECT`.
- Rules for auto-record and auto-transcribe: `rule_matches`, the two lists in settings, the shortcuts in the person popover and the recording menu.
- Discord device and connection logging.
- Fake Discord additions.
- Touches: `discord_rpc/client.rs`, `session/recorder.rs`, `project.rs`, `export/`, `aiConfig.ts`, `Transcript.tsx`, `StatsPanel.tsx`, `RecordingsList.tsx`, `tools/fake-discord`.
- Can merge in three steps: names and aliases, then pictures and icons, then events and auto-record.

### 6. Queue and search

Search across every transcript opens as its own tab (asked for by the user), not only as results under the sidebar list: a search box, the matches grouped by recording, and filters like the recordings list has. The sidebar box keeps filtering the list.


- `transcription/queue.rs`, `auto_transcribe`, the `transcription` states, task bar entries with cancel.
- Transcribe button goes through the queue.
- Purge rules, `recent_text_retention_days`, `audio_removed`.
- `search.rs`, `search_recordings`, sidebar results, jump to match.
- Touches: `lib.rs`, `project.rs`, `transcribe.ts`, `RecordingsList.tsx`, `TaskBar.tsx`, Settings (Recording section).

## Decisions

Answered by the user:

1. **Expiry.** Audio and text of unsaved recordings expire separately: the existing retention settings remove the audio, `recent_text_retention_days` (default keep forever) removes the text.
2. **Mute.** `you.wav` holds silence while you are self-muted. A setting, on by default.
3. **Two passes.** A smaller live model plus auto-transcribe transcribes twice. Accepted.
4. **Live text.** A full pass replaces live text for good. With the audio there, people can transcribe again.
5. **No preview tabs.** A click opens a tab, or focuses the one already open, the same for recordings and people. Not aimed at developers, so no VS Code-style temporary tab.
6. **Auto-record.** Doesn't open a tab; the sidebar card shows it.
7. **Person.** Opens as a tab.
8. **Tray.** Settings goes in the tray menu in phase 4.
9. **Reader views.** Grouped and Each turn, a toolbar choice (phase 3).
10. **Global switches.** Auto-record and Auto-transcribe in the top bar (phase 3), with per-call rules: "Everyone except these" or "Only these", over servers, channels and people, where a person means your 1:1 calls with them (phase 5).

Out of scope, decided: text chat from the call, Discord notifications, friends, activities.

## Risks

- **A young pane component.** `Workspace` in react-resizable-panels is about two months old and changes weekly. The spike, the exact pin and the single adapter file are the answer. If it fails the spike, flexlayout-react costs more CSS work and has no proven jsdom story either, so the spike runs there too.
- **Reading a WAV while it is written.** Works by default file sharing in Rust on Windows and Linux. PipeWire and WASAPI capture threads write in bursts, so the follower must wait on the flushed count, never on the clock. A test covers the mechanism, the hand check covers the real devices.
- **Two writers on one file.** Backend patches plus frontend saves of the whole state can lose a text if the event is missed. The rule that an applied change marks the document dirty covers the ordinary race. If it turns out fragile, the stricter fix is for the frontend to send edits as patches too, so the backend is the only writer.
- **Long transcripts in several panes.** The reader renders every block. Two panes with three-hour calls may be slow to mount. Unmounting hidden tabs keeps it bounded. If mounting is slow, virtualise the reader in phase 3.
- **Discord docs versus Discord.** The RPC docs are thin on scopes and fields. `global_name` is missing from the documented example, and the narrower scopes were already found to fail in practice. Each new subscription is tried against the real client before the fake is trusted.
- **Search memory.** The index holds all transcript text in memory. Fine for thousands of recordings, wrong for tens of thousands. FTS5 is the planned exit.
- **Hidden webview throttling.** Until auto-record moves to Rust in phase 5, it still depends on a `setInterval` in a window that is usually hidden. That is today's behaviour, not a regression, but it is a reason not to let phase 5 slip far.
- **Phase 3 size.** It replaces the app's whole layout and rewrites the test helpers. The two-step merge keeps each change reviewable.
