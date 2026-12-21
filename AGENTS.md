# d-scribe – Agent Instructions

## Pre-release

App is not released yet. Do not prioritize backwards compatibility or repair logic for existing projects. Prefer simplicity over migration/repair code. Do not add fallbacks that hide broken behavior (e.g. creating fake segments when Discord RPC fails); fix the root cause instead.

**No migration until 1.0.0:** Do not implement migration logic for settings or projects (e.g. converting `remote_base_url` to `remote_sources`, or old registry formats). Add migrations only when preparing a first major release.

## Overview

Tauri 2 app: React/TypeScript frontend, Rust backend. Records Discord voice (WASAPI loopback + mic), tracks speakers via Discord RPC, transcribes with whisper.cpp CLI. Each recording is a folder under `recordings/` (auto-saved, unsaved until you click Save) and listed by day in `RecordingsOverview.tsx`; playback supports remote/local/both with transcript auto-scroll. Discord auth is persisted via refresh token. Auto-updates via tauri-plugin-updater (checked on startup, `src/components/UpdateNotice.tsx`).

## Website

`site/` is a static page (index, privacy, `download.js` picks the latest `-setup.exe` from the GitHub API and shows the SmartScreen note on click). `.github/workflows/pages.yml` deploys it to https://nickmarcha.github.io/d-scribe/ on pushes to `release` (the only branch) that touch `site/`. Test access: the d-scribe Discord server (https://discord.gg/WPvhz8x7SF; people ask in a private thread in #request-access, where members can't post directly; owner sends a friend request, since the Developer Portal only adds friends as testers, then adds them by hand and gives the Tester role), linked from the site and the app (`ACCESS_REQUEST_URL`). Screenshots in `site/img/` are taken from `npx vite` with a temporary `src/devMock.ts` (mockIPC from `@tauri-apps/api/mocks` returning sample recordings, imported first in `main.tsx`) and Playwright at 2x scale; delete the mock afterwards, never commit it. Keep the tone friendly: meeting notes, not legal warnings.

## Releases and #updates

`publish.yml` builds a draft release on pushes to `release`, but only when `app-v<version>` isn't published yet (so bump the version in `package.json`, `tauri.conf.json` and `Cargo.toml` to release), and sets its notes from the PRs merged since the last published release (GitHub's generated notes; label a PR `skip-changelog` to leave it out, see `.github/release.yml`). PR titles are the changelog, so write them for users. Publishing the release (`gh release edit app-vX.Y.Z --draft=false --latest`) runs `discord-updates.yml`, which posts the list to #updates in the d-scribe Discord through the `DISCORD_UPDATES_WEBHOOK` repo secret (`.github/scripts/discord_update.py`, `--dry-run` to preview). #announcements is for bigger news.

## Transcription engines

whisper.cpp doesn't publish a Windows Vulkan build, so `.github/workflows/engine.yml` builds one for `RELEASE` and uploads it to the `engine-<RELEASE>` pre-release in this repo (pre-release, so the updater, the site and #updates ignore it). It builds once per `RELEASE` (delete that release to rebuild), smoke-tests every engine with `.github/scripts/engine_check.py` (tiny model on whisper.cpp's `jfk.wav`, checks the `/inference` fields we read) and runs on pushes that touch `engine.rs`. CI has no GPU, so Vulkan is only tested on its CPU fallback; ask a tester with AMD or Intel graphics before releasing a bump. `whisper-update-check.yml` opens an issue weekly when whisper.cpp has a numbered release newer than `RELEASE`. To bump: change `RELEASE`, push, copy the SHA256 values the `engine` run prints into `asset` in `engine.rs` (`engine_check.py` reads the URLs and hashes from there), push again.

## Secrets

`secrets/` (gitignored for now, local only) holds `age`-encrypted credentials, such as the d-scribe Discord bot token used through `secrets/discord_api.py`. Read `secrets/README.md` before using or adding one, and never print decrypted values.

## License

PolyForm Noncommercial 1.0.0 (`LICENSE.md`).

## Build & Run

- Dev: `npm run tauri dev` (runs Vite + cargo with `transcription-whisper-cli` feature)
- Build: `npm run tauri build`
- No bundled Whisper binary: the app downloads whisper.cpp into `%APPDATA%/d-scribe/engines/` (see `transcription/engine.rs`)

## Tests

`npm test` runs vitest: `src/__tests__/` renders the real `<App />` against a fake backend (`fakeBackend.ts`: in-memory `settings.json`, recordings, installed models; long commands like downloads, transcription and AI runs are held until the test settles them). Tests drive the UI by role and visible text only, so they survive refactors. `baseline.test.tsx` checks the happy paths; if it fails, the harness is broken, not the app. Rust: `cargo test --features transcription-whisper-cli` in `src-tauri`. The backend tests run the shared code against fakes: recording against a fake audio backend (`audio/mod.rs`), the Discord connection against a fake Discord on an in-memory stream (`discord_rpc/client.rs`), engine unpacking and choice on temp folders (`engine.rs`). `.github/workflows/test.yml` runs everything on every PR, the backend on Windows and Linux.

Hardware isn't covered (WASAPI, real Discord, GPUs). Before merging a change to a backend, check by hand on that system: record a call with the default sources and with a chosen mic and output device (both tracks, right length, speakers in the right place), Discord closing and reopening mid-recording, the Test buttons, auto-record, connect and auto-reconnect to Discord, transcribe with an installed engine and the first-time CPU download.

## Platforms

Windows has every backend; Linux records, connects to Discord and transcribes with an installed whisper.cpp, but has no engine download yet. Everything tied to a system sits behind a small seam, so another system only adds its own file:
- **Audio** (`audio/`): shared code in `mod.rs` (two recording threads, start handshake, WAV writing in `wav.rs`, the level test); each system's backend has `list_devices` and `capture(source, stop, track)`, selected with `#[path]` in `mod.rs`. `windows.rs` is WASAPI; `linux.rs` is PipeWire through its command-line tools (`pw-dump` for devices, keyed by `node.name`; `pw-record` to stdout; Discord's playback streams are linked to an unlinked stereo recorder with `pw-link` every `LINK_CHECK`, then averaged to mono); `unsupported.rs` returns errors. A backend calls `Track::opened` once its source is open (an error before that fails the start), then `audio(Some(samples) | None)`, and `discord_missing` while Discord isn't running.
- **Discord IPC** (`discord_rpc/ipc/`): framing and handshake are shared; a backend only has `connect` (Windows: named pipes `discord-ipc-N`; Linux and macOS: Unix sockets of that name in `XDG_RUNTIME_DIR`, `TMPDIR` or `/run/user/<uid>`, with the Flatpak and Snap subfolders) and `discord_running`.
- **Engine** (`transcription/engine.rs`): `EngineKind::System` is the `whisper-server` on PATH (not looked for on Windows; first in Automatic; Arch: `whisper-cpp`, GPUs through `ggml-vulkan` / `ggml-cuda`, and Arch's CUDA 13 doesn't run on Pascal cards like the GTX 10 series, so those use Vulkan). Its version isn't pinned, so `inference` errors when the `/inference` fields we read are missing instead of reading them as zero. `asset(kind)` lists the downloadable builds per system (none outside Windows yet; `EngineKind::available` and the `available` field of `engine_status_command` follow it, and Settings only offers those), `gpu_drivers` checks for the CUDA and Vulkan drivers, `server_exe` and `is_engine_file` use the system's executable and library suffixes.
- **Small things** use `#[cfg]` in place: `ai.rs` runs the AI command through `cmd /C` or `sh -c`, `hidden_command` hides console windows on Windows. Paths come from Tauri and `dirs` (`%APPDATA%\d-scribe`, `~/.local/share/d-scribe`).

## Fake Discord

`tools/fake-discord` stands in for the Discord desktop app (see its README): the IPC protocol d-scribe uses, the token and guilds HTTP endpoints, and scenario files with people joining, talking (WAV clips or `--tones`) and leaving. Run it, then start d-scribe with `DSCRIBE_DISCORD_IPC` and `DSCRIBE_DISCORD_API` set (it prints both; `discord_rpc/fake.rs` reads them). With either set, the login is kept in `discord_tokens.fake.json`. The Rust tests use it as a library: `client.rs` signs in against it over an in-memory stream with the token exchange on its HTTP server, `ipc/mod.rs` connects to it on a real named pipe. Its framing is written separately from d-scribe's on purpose. When real Discord behaves differently, fix the fake and add a test in `tools/fake-discord/tests/protocol.rs`.

## Shared state

Screens unmount (tabs close, Manage models collapses, the right panel follows the active tab) while their jobs keep running, so nothing a job finishes into may live in a component:
- `src/workspace/store.ts`: open tabs in split panes (`TabRef`: a recording by path, or the live recording), the active tab, sidebar and panel state, saved to `workspace.json` 500 ms after a change. `openTab`, `closeTab`, `replaceLiveTab` (Stop turns the live tab into the saved recording), `onTabClosed`. `Panes.tsx` is the only file that imports the pane library (`react-resizable-panels` `Workspace`, pinned); it reports every model change back. One tab per recording.
- `src/automation.ts`: the Auto-record and Auto-transcribe switches (top bar and Settings write the same settings). `src/language.ts`: the chosen language.
- `src/settingsStore.ts`: `setSetting` / `useSetting`, one key per write. Every setting goes through it; it listens to the store's change event, so the main window and the settings window see each other's changes (its own writes are passed on at once and their events skipped).
- Two windows, one bundle: `main.tsx` renders `App` or `settings/SettingsApp` by window label (`windowLabel.ts`). `open_settings_window(section)` (`tray.rs`, also in the tray menu) makes or focuses the settings window; `navigation.ts` `openSettings(section)` calls it. Both windows have no system title bar: their top bar is the drag region, with `WindowButtons`.
- `src/installed.ts`: installed models, engine status, and `downloadModel` / `downloadEngine` (one per id at a time; the lists refresh when a download ends; failures stay in `useDownloadErrors` until retried or dismissed). Downloads always run in the main window (`hostJobs`): the settings window asks with `run-download` and mirrors `jobs-state` (tasks and errors); `installed-changed` makes both windows read the lists again.
- `src/people.ts`: the People list (`people.json`, owned by the backend's `people.rs`, refreshed on `people-changed`; your own account is kept too, marked `you`, for its name and picture, and left out of the list) and names: `resolveName` / `useNames` / `nameOf` in one order (name given in this recording (`speaker_aliases`), the name you gave them (`alias`), nickname in that call, display name, username, stored label, id). `people.rs` `display_name` follows the same order; both are tested against `tests/people_cases.json`. Recordings store `participants` as Discord named them then, and `events` (join, leave, mute changes from the `VOICE_STATE_*` subscriptions, on the recording's clock), shown as lines in the reader (`callNotes.ts`). Never show `speaker_name` or `user_labels` directly. Pictures: `images.rs` caches profile pictures (`cache/avatars/{id}/{hash}.png`, so old recordings keep theirs) and server icons (`cache/guilds/{id}.png`) and emits `images-changed`; `images.ts` and `components/Avatar.tsx` show them, or initials on the person's colour (`--speaker-1` to `--speaker-8`).
- `src/tasks.ts`: progress for the task bar.
- `src/recordings/docs.ts`: open recordings by path (state, undo, autosave 800 ms after a change). `change(path, fn)` changes an open recording or loads, changes and saves a closed one (AI outputs, title). `list.ts`: the recordings list, purge (never an open one), save, delete. `ai.ts`: AI runs by path.
- `src/recorder.ts`: the recording in progress (start, stop, the Transcribe while recording switch `setLive`, turns and texts as they arrive, and in `useRecorderEvents` the recordings auto-record starts and stops in the backend). `onStopped` listeners run before the state changes. Stop finishes the turns transcription hadn't reached (`untranscribed`) as a normal job.
- `src/blockers.ts`, `src/components/Blocked.tsx`: why something can't run (`transcription_blocker` in the backend: no model, model not downloaded, remote source without an address, no engine; plus Discord and start errors), shown as a notice with Download or Open Settings.
- `src/player.ts`: the one player (two `Audio` objects made in code); loading another recording stops the one playing.
- `src/transcribe.ts`: one whisper run at a time. The backend's `transcribe_recording` reads the recording from disk (flush first), writes the texts into `recording.json` itself (`project::place_texts`, matched to segments by start and end time, so edits made meanwhile are kept) and emits `recording-changed`; `docs.ts` applies it to an open recording as an undo step. So a job lands on the recording it started on, open or not.
- `src/status.ts`: the status line.
- Backend: `download::lock_path` makes downloads and engine installs of the same path wait for each other.

## Logging

Logs go to the terminal (WASAPI trace filtered out) and to a file. Log file: `%APPDATA%/d-scribe/logs/d-scribe.log` (Windows Roaming, next to `recordings/`). Path shown in Settings.

## Architecture

- **Frontend** (`src/`): React, Vite. Calls Tauri commands for recording, transcription, export, project CRUD, playback.
- **Backend** (`src-tauri/src/`):
  - `lib.rs`: Tauri commands, transcription orchestration (`resolve_model` reads the model registry and remote sources from settings; one `WhisperServer` per model per job, English-turn routing). `stop_recording` waits for both WAV files (up to 10 s) and saves `recording.json`, returning `{ path, state, untranscribed }`. A 500 ms tick emits `recording-segment` for each finished turn
  - `live.rs`: transcription while recording, switched on and off with `set_live_transcription` at any time. It reads the WAV files as they are written (`WavRecorder` flushes every 100 ms and publishes the flushed sample count), works through turns oldest first, emits `transcript-segment` (empty text for a turn too short or quiet to transcribe, or one that failed) and `live-transcription-state`, and hands its texts to `stop_recording`, which stores the model in `live_model`. The live tab and a recording with `live_model` say the live model makes more mistakes and offer Transcribe again; a full transcription clears it
  - `audio/`: capture per system (see Platforms; Windows: WASAPI, Linux: PipeWire), 16 kHz mono 16-bit WAV, gaps padded with silence. Others: Discord process loopback by default (`others_device_id` empty), or loopback of a chosen output device. Mic: system default or `mic_device_id`; written as silence while you're muted in Discord (`silence_mic_when_muted`, default on, `discord_rpc::self_silenced`). `start_recording` reads these settings itself. If Discord isn't running or exits mid-recording, records silence and reattaches when a Discord process appears (checked every `PROCESS_CHECK`). Chosen devices that can't be opened fail `start_recording`. `measure_level` backs the Test buttons
  - `discord_rpc/`: Discord RPC client, OAuth, token persistence (refresh token), speaking events
  - `session/`: Segment tracking, merge buffer (configurable ms), session state
  - `project.rs`: one folder per recording, `recordings/<YYYY-MM-DD HH.MM place>/` with `recording.json` (the `SessionState` plus a `saved` flag; audio paths stored relative to the folder, resolved on load), `others.wav`, `you.wav`. `create_recording_dir` + `place_name` name the folder at record start ("Call with Name" for DMs, "Server - channel"). Every write goes through `patch_project` (one lock per file, temp file then rename). `set_project_saved` flips the flag, `save_project` keeps it, `place_texts` puts transcribed texts on segments by time, `delete_project` removes the whole folder (only inside `recordings/`), `purge_old_recent`, `list_projects_with_meta`
  - `paths.rs`: `recordings_dir`
  - `tray.rs`: tray icon and menu (status, Open, Settings, Quit). Closing the main window hides it (`on_window_event` prevents close). Quit while recording emits `quit-requested`; `App.tsx` stops, saves, writes `workspace.json` and calls `exit_app`. The window (1280 x 800, size and position kept by tauri-plugin-window-state, not its visibility) is `visible: false` in `tauri.conf.json` and shown in setup unless started with `--minimized` (passed by tauri-plugin-autostart, "Start at login" in Settings > Recording). tauri-plugin-single-instance focuses the running copy on a second launch
  - `transcription/`: `extract_segment` (WAV time-range), `engine` (whisper.cpp download + `whisper-server` process), `remote_api` (OpenAI-compatible API)

## Conventions

- **Audio**: 16 kHz mono 16-bit PCM. Segment extraction uses `start_sample = start_ms * 16` (16 samples/ms at 16 kHz).
- **Transcription**: whisper.cpp release `RELEASE` in `engine.rs`, downloaded on demand: CPU build (auto, on first transcribe), CUDA 12.4 build (NVIDIA) or Vulkan build (AMD, Intel, any GPU with a Vulkan driver) from Settings. The `engine` setting picks one (`auto` = an installed `whisper-server` on PATH outside Windows, then the fastest downloaded: CUDA, Vulkan, CPU); a chosen engine that isn't installed is an error, not a silent switch. With a GPU engine, `gpu_device_<engine>` holds the chosen graphics card by id (its name, with " #2" etc. when cards share a name; empty = the engine's first GPU); `gpu_devices` reads the list from what `whisper-server --help` prints and `device_index` turns the id into `-dev N` (a missing card is an error). Every zip is checked against the SHA256 in `asset`. Engine folders are named `<kind>-<RELEASE>`; folders from older builds are deleted on startup (`remove_old_engines`). A `whisper-server` is started per model for a transcription job (and once while transcribing a recording in progress) and segments are POSTed to `/inference`; never spawn one process per segment (each reloads the model). Segments under `MIN_SEGMENT_MS`, past the end of the WAV, or quieter than `SILENCE_RMS` are left empty without calling whisper (it invents "Thank you." / "(c) transcript Emily Beynon" on silence; measured: junk segments sit under ~100 RMS, real short words above ~500). `speech_text` in `engine.rs` drops whisper segments with no_speech_prob > 0.6 and avg_logprob < -1 and strips `<|...|>` tokens (NB-Whisper emits `<|nocaptions|>`) and whisper.cpp's all-caps markers like `[BLANK_AUDIO]`.
- **English turns**: a language slot can set `englishModel`. Each segment is first transcribed by that model with language `auto`; if `language_probabilities.en >= ENGLISH_THRESHOLD` its text is kept, otherwise the slot's regular model runs with the slot language. Needed because NB-Whisper writes English speech as Norwegian, and stock large-v3 on Norwegian drifts into Swedish/German. Transcribing while recording doesn't route.
- **Remote transcription**: Uses `remote_sources` (array of sources with `host`, `transcriptionPath`, `modelsPath`, `apiKey`). Each source can have optional path overrides; transcription URL = `host + (transcriptionPath || "/v1/audio/transcriptions")`. Compatible with open-asr-server, vLLM (Voxtral), LocalAI, and OpenAI.
- **Model registry**: `model_registry` lists integrated (Whisper) and remote (API) models. Remote models use `sourceId:modelName` as id; `list_remote_models_command` fetches models from a source via `GET /v1/models` (optional override).
- **Discord RPC voice**: Works with server voice channels, group DM calls, and 1:1 DM calls. Connect in Settings; joining a voice channel before or after connecting both work (the selected channel is polled). Only one connection is active: a new connect aborts the previous one. Auto-reconnect saves the rotated refresh token before connecting.
- **Discord setup**: The Client ID field is optional; empty means `SHARED_CLIENT_ID` in `settings/DiscordSettings.tsx` (the maintainer's app, testers only; `ACCESS_REQUEST_URL` links to the d-scribe Discord server, where people ask in #request-access). Users can paste their own Client ID instead. Discord refuses the `rpc` scope (`invalid_scope`, RPC error 5000, after a popup that looks approved) for any account not on the app's App Testers list, the app's owner included; add the owner as a tester too. The log names the account Discord reports in READY, since Discord answers as whichever account is active when you switch between them. The Discord app must have "Public Client" on and `https://localhost` under OAuth2 Redirects (`OAUTH_REDIRECT_URI`). Auth is OAuth2 PKCE (no client secret). Transport is IPC named pipes only (no WebSocket, no RPC Origin).
- **Discord scopes**: `OAUTH_SCOPES` in `src-tauri/src/discord_rpc/client.rs` (`rpc`, `identify`). The narrower `identify`, `rpc.voice.read`, `guilds` was tried and Discord rejects it with an empty OAuth2 error after approval. Channel changes are detected by polling `GET_SELECTED_VOICE_CHANNEL` every 2 s, and at once on `VOICE_CHANNEL_SELECT`. The log names Discord's microphone and speakers (`GET_VOICE_SETTINGS`, `VOICE_SETTINGS_UPDATE`), warns at recording start when Discord's microphone isn't the one d-scribe records, and follows `VOICE_CONNECTION_STATUS` (state changes, ping at most once a minute). Guild names come from RPC `GET_GUILD`.
- **Paths**: App data under `%APPDATA%/d-scribe/` (recordings, models, engines, transcribe_temp). whisper-server logs next to the app log.
- **Session IDs**: `session_id` is the recording's folder name. There is no name template; the backend picks the folder in `start_recording`.
- **Auto-record**: `auto_record` setting, also a switch in the top bar. It runs in the backend (`auto_record.rs`), so a hidden window can't slow it down: every second it looks at the channel info (kept current by the voice-state events) and starts a recording when 2 or more people are in the channel (you included) and the call passes `auto_record_rules`. It stops only recordings it started: when you leave or switch channel, or after `ALONE_GRACE` (60 s) alone. After a manual Stop it waits until you leave that channel. The decisions are `AutoRecord::step`, tested without Discord. With `transcribe_while_recording` on and the call passing `auto_transcribe_rules`, it switches transcription on too (`live_model_choice` reads the chosen language). It emits `recording-started` and `recording-stopped`; `recorder.ts` follows them, and on load asks `recording_in_progress` for a recording that started before the window listened. It opens no tab; the sidebar card shows it.
- **Playback**: Default "both" (remote + local mixed); persisted in settings. Volume sliders apply in real time.

## Settings

Rules (`src/rules.ts`, `RuleEditor.tsx`, `RuleShortcut.tsx`): `auto_record_rules` and `auto_transcribe_rules`, each `{ mode: "except" | "only", items: [{ kind: "server" | "channel" | "person", id, name }] }`; a person means your 1:1 calls with them. Matched in the backend (`auto_record::rule_matches`) when a recording starts; who joins later never changes it. The transcription list applies to every start, manual too; the recording's own switch overrides it.

Settings stored in `settings.json` (tauri-plugin-store). Edited in the settings window, one page each: **Recording** (auto-record (turning it on asks for confirmation with a short note about recording rules), transcribe while recording, don't record my microphone while I'm muted, start at login via the autostart plugin, unsaved retention days and size limit, recordings folder, segment merge buffer), **Audio** (`AudioSettings.tsx`: mic device, source for others, Test buttons), **Discord** (connect, optional Client ID), **Models** (engines, model registry, add Whisper/remote model, remote sources), **Languages** (per language: a model, an optional smaller one while recording (empty = the same), English turns), **AI**, **About** (version, update check, folders). Every setting saves when it changes; there is no Save button.

## Gotchas

1. **Whisper engine**: the CUDA 11.8 build silently falls back to CPU on current drivers; use the 12.4 build. Engine DLLs must sit next to `whisper-server.exe` (the zip's `Release/` folder is flattened on unpack).
2. **Segment extraction**: Sample math is `ms * 16` for 16 kHz. Do not divide by 1000.
3. **wasapi `get_device(id)`**: can pass Windows a freed string and fail at random (0x80070002). Look devices up by walking `get_device_collection` and comparing `get_id()` (`open_device`).
4. **Loopback timing**: loopback streams deliver nothing while the source is silent. `WavRecorder::pad_to_now` (`audio/wav.rs`) pads with silence to the recording's shared clock (one `Instant` for the session and both WAVs, also padded on create) so segment timestamps still index the WAV.
5. **Segment merge buffer**: Short pauses (< buffer ms) are merged; configurable in Settings.
6. **Unsaved vs saved**: the `saved` flag in `recording.json`; nothing moves. `purge_recent_command` runs when listing; deletes unsaved recording folders older than `recent_retention_days`, then the oldest until they fit in `recent_max_gb` (0 = no limit). The open recording is never purged.
7. **No migration**: Do not add migration logic for old settings keys or registry formats before 1.0.0.

## UI and writing

- UI follows Uncodixify: plain toolbar + underline tabs, 6px radius, 1px borders, no gradients/glows/pills, shadows max `0 2px 8px rgba(0,0,0,0.1)`. Colors come from the CSS variables in `src/App.css` (stone/zinc neutrals, muted teal accent); don't add new hex colors in components. Font: IBM Plex Sans/Mono (bundled via fontsource).
- Right-click: `components/ContextMenu.tsx` replaces the browser menu everywhere but text fields (they keep the system one for paste and spelling); selected text gets Copy. `openContextMenu(e, close => items)` takes the same items as a `Menu` panel. Menus on recording rows, tabs, transcript lines (and the reader for the whole transcript), speaker names and people.
- User-facing text follows Unslop: sentence case, plain words, no em dashes, say what a thing does.

## Planned (roadmap)

- Debate/discussion analysis (arguments, positions, rebuttals); possible today as a custom AI prompt
- Privacy: mute-aware recording – Discord mute events disable local audio stream for muted participants

## Key Files

| File | Purpose |
|------|---------|
| `src-tauri/src/lib.rs` | Tauri commands: start/stop recording, transcribe_recording, delete, purge, list_remote_models, etc. |
| `src-tauri/src/project.rs` | Recording folders: `create_recording_dir`, `place_name`, `auto_save_project`, `set_project_saved`, `delete_project`, `purge_old_recent`, `list_projects_with_meta` (duration, speakers, others, size) |
| `src/App.tsx` | The window: `TopBar`, `Sidebar` (`RecorderCard`, recordings list), `Panes` (tabs: `RecordingTab`, `LiveRecordingTab`), `DetailPanel` (Stats, AI for the active tab), bottom bar (`PlayerBar`, status line, `TaskBar`), `DeleteDialog`. Under 900 px the sidebar and panel open as overlays. Shortcuts in `workspace/shortcuts.ts` |
| `src/components/RecordingsOverview.tsx` | Recordings list in the sidebar, grouped by day, with search, a Filters disclosure (server, channel, person, saved only) and a menu per row (open in new tab, open to the side, save, delete). Ctrl+click or middle click opens in the background |
| `src-tauri/src/paths.rs` | `recordings_dir`, `models_dir`, `engines_dir` |
| `src-tauri/src/transcription/wav_extract.rs` | `extract_segment` |
| `src-tauri/src/transcription/remote_api.rs` | `transcribe_via_api`, `list_models` (OpenAI-compatible API) |
| `src-tauri/src/session/recorder.rs` | Segments, merge buffer, speaking events |
| `src/components/RecordingTab.tsx` | One open recording: header (title (click to rename; stored as `title`), language, Transcribe, Save, More: rename, move to the side, show in folder, export, delete) and the transcript. The player follows the tab you look at unless something is playing; clicking a line plays it. `LiveRecordingTab.tsx` is the recording in progress: Stop, the Transcribe while recording switch and each turn (`LiveTurns.tsx`) |
| `src/components/Menu.tsx` | Small dropdown (More, Audio) |
| `src/components/Transcript.tsx` | Tabs: Read, Edit. Reader: a gutter with speaker and time beside a 70 character column (folds above the text in panes under 560 px, a container query), two views chosen in the toolbar (`reader_layout`: Each turn, a time per turn and the name once per run; Grouped, paragraphs with a new one after `PARAGRAPH_GAP_MS`), hides empty segments once anything has text; search with match count and Previous/Next (Enter, Shift+Enter), current match outlined; click to seek. Editor (speaker, split, merge, delete, re-transcribe one segment). Edit ops live in `transcriptOps.ts`; undo history and auto-save in `recordings/docs.ts` |
| `src/components/AiPanel.tsx`, `aiConfig.ts`, `src-tauri/src/ai.rs` | AI prompts: runs the user's CLI command (default `claude -p --tools ""`) with prompt + transcript on stdin; results saved in `ai_outputs` on the project. No provider-specific code |
| `src/settings/SettingsApp.tsx` | The settings window: pages Recording, Audio, Discord, Models (`ModelSettings`: engines, model list, remote sources), Languages (slots), AI, About, one file each; `models.ts` holds the model list types and `useModels` |
| `src-tauri/src/transcription/engine.rs` | whisper.cpp engine download (`download_engine`) and `WhisperServer` |
| `src/tasks.ts`, `src/components/TaskBar.tsx` | Long jobs (transcribe, model/engine downloads) go through `runTask`, which maps backend progress events to the bar in the bottom bar. State lives outside React so it survives tab switches. The bar shows the time left from the average rate since the total became known; the transcribe label names the model(s) |
| `src/settings/EngineSettings.tsx` | Engine choice and CPU/NVIDIA/Vulkan engine downloads in Settings > Models |
