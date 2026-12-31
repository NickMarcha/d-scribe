// In-memory stand-in for the Rust backend, wired up through mockIPC.
//
// - settings.json lives in `backend.settings` (plugin:store|* commands).
// - Recordings live in `backend.projects`, keyed by path. load/save/stop_recording read and write it.
// - Long jobs (downloads, transcription, AI) are "controlled": each call returns a promise the
//   test settles through `backend.nextCall(cmd)` / `backend.pendingCalls(cmd)`.
// - Transcriptions queue like in the backend (queue.rs): the one at the front shows up as a call to
//   `transcribe_recording`, which isn't a command, and the next starts when it's settled.
// - Every invoke is recorded in `backend.calls`.
// - `backend.emit(event, payload)` delivers a backend event to `listen` handlers.

import { mockConvertFileSrc, mockIPC } from "@tauri-apps/api/mocks";
import { resolveName, type People } from "../people";

export interface Segment {
  start_ms: number;
  end_ms: number;
  user_id: string;
  speaker_name: string | null;
  unsure?: boolean;
}

export interface SessionState {
  session_id: string;
  created_at: number;
  title?: string | null;
  guild_name: string | null;
  guild_id: string | null;
  channel_name: string | null;
  channel_id: string | null;
  channel_type?: number;
  live_mode_enabled?: boolean;
  self_user_id: string | null;
  user_labels?: Record<string, string>;
  participants?: Record<string, { username?: string | null; global_name?: string | null; nick?: string | null; avatar?: string | null }>;
  speaker_aliases?: Record<string, string>;
  segments: Segment[];
  transcript_texts: string[];
  live_transcript_texts?: string[];
  audio_paths: { loopback: string | null; microphone: string | null };
  ai_outputs?: { prompt_name: string; output: string; created_at: number }[];
  live_model?: string | null;
  audio_removed?: boolean;
  events?: { at_ms: number; user_id: string; kind: "join" | "leave" | "voice"; self_mute?: boolean }[];
}

export interface SegmentText {
  start_ms: number;
  end_ms: number;
  text: string;
  unsure?: boolean;
}

export interface EngineStatus {
  system: boolean;
  systemSupported: boolean;
  systemDir: string | null;
  cpu: boolean;
  cuda: boolean;
  vulkan: boolean;
  nvidia: boolean;
  vulkanDriver: boolean;
  active: "system" | "cuda" | "vulkan" | "cpu" | null;
  available: ("cuda" | "vulkan" | "cpu")[];
  outdated: ("cuda" | "vulkan" | "cpu")[];
}

export type Args = Record<string, any>;

export interface Call {
  cmd: string;
  args: Args;
}

export interface PendingCall<T = unknown> extends Call {
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
  settled: boolean;
}

/** Commands that return a promise the test settles. */
export const DEFAULT_CONTROLLED = [
  "download_model_command",
  "transcribe_segment",
  "run_ai_command",
  "download_engine_command",
];

const clone = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const LIVE_OFF = { on: false, starting: false, waiting: 0, behindMs: 0, error: null };

export const RECORDINGS_DIR = "C:\\fake\\d-scribe\\recordings";
export const MODELS_DIR = "C:\\fake\\d-scribe\\models";

export function recordingPath(name: string) {
  return `${RECORDINGS_DIR}\\${name}`;
}

export function modelPath(name: string) {
  return `${MODELS_DIR}\\ggml-${name}.bin`;
}

export interface FakeBackendOptions {
  settings?: Record<string, unknown>;
  /** path -> state. Use `recordingPath(name)` for paths. */
  projects?: Record<string, SessionState>;
  /** path -> saved flag. */
  saved?: Record<string, boolean>;
  installedModels?: string[];
  engine?: Partial<EngineStatus>;
  /** Extra commands to control (e.g. "list_installed_model_names_command"). */
  control?: string[];
  /** `people.json`. */
  people?: People;
}

export class FakeBackend {
  settings: Record<string, unknown>;
  projects = new Map<string, SessionState>();
  saved = new Map<string, boolean>();
  /** `people.json`, by user id. */
  people: People = {};
  installedModels: string[];
  engine: EngineStatus;
  calls: Call[] = [];
  controlled: Set<string>;
  /** Returned by `stop_recording`. */
  nextRecording: SessionState | null = null;
  /** Discord accounts d-scribe has a login for (`discord_accounts`). */
  discordAccounts: { id: string; username: string; connected: boolean }[] = [];
  /** Name of the account open in Discord, when d-scribe has no login for it. */
  accountWithoutLogin: string | null = null;
  /** The call in progress is being transcribed, so the queue waits. */
  queuePaused = false;
  /** Why transcription can't start with a recording (the backend checks the model), or null. */
  startTranscribeError: string | null = null;
  /** Discord is open, though d-scribe isn't connected to it. */
  discordRunning = false;
  /** The recording in progress, as `recording_in_progress` reports it. */
  inProgress: { startedBy: "you" | "auto"; elapsedMs: number; segments: Segment[]; live: object; place?: object | null; micSilenced?: boolean } | null = null;
  /** Path `stop_recording` saves the recording under. */
  autoSavePath: (state: SessionState) => string = (state) => recordingPath(state.session_id);
  /** Per-command overrides; take precedence over the built-in handlers. */
  handlers: Record<string, (args: Args) => unknown> = {};

  private waiting: Args[] = [];
  private running: Args | null = null;
  private failed: { args: Args; error: string }[] = [];
  private pending: PendingCall<any>[] = [];
  private waiters: { cmd: string; fn: () => boolean }[] = [];
  private listeners = new Map<number, { event: string; handler: number }>();
  private nextEventId = 1;

  constructor(opts: FakeBackendOptions = {}) {
    this.settings = clone(opts.settings ?? {});
    for (const [path, state] of Object.entries(opts.projects ?? {})) {
      this.projects.set(path, clone(state));
      this.saved.set(path, opts.saved?.[path] ?? false);
    }
    this.installedModels = [...(opts.installedModels ?? [])];
    this.people = clone(opts.people ?? {});
    this.engine = { system: false, systemSupported: false, systemDir: null, cpu: true, cuda: false, vulkan: false, nvidia: false, vulkanDriver: true, active: "cpu", available: ["cuda", "vulkan", "cpu"], outdated: [], ...opts.engine };
    this.controlled = new Set([...DEFAULT_CONTROLLED, ...(opts.control ?? [])]);
  }

  /** Installs this backend as the Tauri IPC. Call before rendering. */
  install() {
    mockIPC((cmd, args) => this.invoke(cmd, (args ?? {}) as Args));
    mockConvertFileSrc("windows");
    return this;
  }

  // ---- inspection -------------------------------------------------------------------------

  callsTo(cmd: string): Call[] {
    return this.calls.filter((c) => c.cmd === cmd);
  }

  /** Current state on disk for a recording. */
  project(path: string): SessionState | undefined {
    return clone(this.projects.get(path));
  }

  /** Every state written to `path` by save_project_command, in order. */
  savesTo(path: string): SessionState[] {
    return this.callsTo("save_project_command")
      .filter((c) => c.args.path === path)
      .map((c) => c.args.state as SessionState);
  }

  pendingCalls<T = unknown>(cmd: string): PendingCall<T>[] {
    return this.pending.filter((p) => p.cmd === cmd && !p.settled);
  }

  /** Resolves with the first unsettled call to `cmd`, waiting for one if needed. */
  nextCall<T = unknown>(cmd: string, timeoutMs = 4000): Promise<PendingCall<T>> {
    const find = () => this.pendingCalls<T>(cmd)[0];
    const found = find();
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No call to ${cmd} within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push({
        cmd,
        fn: () => {
          const p = find();
          if (p) {
            clearTimeout(timer);
            resolve(p);
            return true;
          }
          return false;
        },
      });
    });
  }

  /**
   * Finishes a `transcribe_recording` or `transcribe_segment` call the way the backend does:
   * writes the texts into the recording on disk (matched to segments by time) and announces it
   * with `recording-changed`.
   */
  completeTranscription(call: PendingCall<unknown>, texts: SegmentText[]) {
    const path = call.args.path as string;
    const state = this.projects.get(path);
    const placed: SegmentText[] = [];
    if (state) {
      while (state.transcript_texts.length < state.segments.length) state.transcript_texts.push("");
      for (const t of texts) {
        const i = state.segments.findIndex((s) => s.start_ms === t.start_ms && s.end_ms === t.end_ms);
        if (i >= 0) {
          state.transcript_texts[i] = t.text;
          state.segments[i].unsure = t.unsure || undefined;
          placed.push(t);
        }
      }
      this.emit("recording-changed", { path, texts: placed });
      if (call.cmd === "transcribe_recording") {
        state.live_model = null;
        this.emit("recording-changed", { path, texts: [], full: true });
      }
    }
    call.resolve(null);
  }

  resolveAll(cmd: string, value: unknown) {
    for (const p of this.pendingCalls(cmd)) p.resolve(clone(value));
  }

  // ---- transcription queue ------------------------------------------------------------------

  queueView() {
    return {
      running: this.running && { path: this.running.path, model: this.running.modelId },
      waiting: this.waiting.map((a) => a.path),
      failed: this.failed.map((f) => ({ path: f.args.path, error: f.error })),
      paused: !this.running && this.waiting.length > 0 && this.queuePaused,
    };
  }

  private enqueue(args: Args) {
    if (this.running?.path === args.path) throw "This recording is already being transcribed.";
    this.failed = this.failed.filter((f) => f.args.path !== args.path);
    this.waiting = [...this.waiting.filter((a) => a.path !== args.path), clone(args)];
    this.workQueue();
    return null;
  }

  private workQueue() {
    const args = this.running || this.queuePaused ? undefined : this.waiting.shift();
    if (args) {
      this.running = args;
      this.calls.push({ cmd: "transcribe_recording", args: clone(args) });
      const done = (error?: unknown) => {
        const cancelled = this.running !== args;
        if (!cancelled) this.running = null;
        if (!cancelled && error !== undefined) this.failed.push({ args, error: String(error) });
        this.workQueue();
        if (!cancelled && error === undefined) this.emit("transcription-finished", { path: args.path });
      };
      this.defer("transcribe_recording", args).then(() => done(), (e) => done(e));
    }
    this.emit("transcription-queue", this.queueView());
  }

  private cancel(path: string) {
    this.waiting = this.waiting.filter((a) => a.path !== path);
    this.failed = this.failed.filter((f) => f.args.path !== path);
    if (this.running?.path === path) {
      this.running = null;
      for (const p of this.pendingCalls("transcribe_recording")) p.resolve(null);
    }
    this.workQueue();
    return null;
  }

  // ---- events -------------------------------------------------------------------------------

  /** Sends a backend event to every `listen` handler for it. */
  emit(event: string, payload: unknown) {
    const internals = (window as any).__TAURI_INTERNALS__;
    for (const [id, l] of this.listeners) {
      if (l.event === event) internals.runCallback(l.handler, { event, id, payload });
    }
  }

  /** Why auto-record leaves out the call you're in (`auto_record::Skipped`). */
  skipped: { item: { kind: string; id: string; name: string } | null } | null = null;

  setSkipped(skipped: FakeBackend["skipped"]) {
    this.skipped = skipped;
    this.emit("auto-record-skipped", clone(skipped));
  }

  /** Auto-record starts a recording (the backend does this on its own). */
  autoStart(channelName = "general", transcribeError: string | null = null) {
    this.inProgress = { startedBy: "auto", elapsedMs: 0, segments: [], live: LIVE_OFF };
    this.emit("recording-started", { channelName, transcribeError });
  }

  /** Auto-record stops the recording: saved like Stop, then `recording-stopped`. */
  autoStop() {
    const stopped = this.stop();
    if (stopped) this.emit("recording-stopped", stopped);
  }

  private stop() {
    this.inProgress = null;
    if (!this.nextRecording) return null;
    const state = clone(this.nextRecording);
    const path = this.autoSavePath(state);
    this.projects.set(path, clone(state));
    if (!this.saved.has(path)) this.saved.set(path, false);
    return { path, state };
  }

  /** A setting changed in the other window: saved, and the store's change event sent. */
  setFromOtherWindow(key: string, value: unknown) {
    this.settings[key] = clone(value);
    this.emit("store://change", { resourceId: 1, key, value: clone(value), exists: true });
  }

  listenerCount(event: string) {
    return [...this.listeners.values()].filter((l) => l.event === event).length;
  }

  // ---- IPC ----------------------------------------------------------------------------------

  invoke(cmd: string, args: Args): unknown {
    this.calls.push({ cmd, args: clone(args) });
    if (this.handlers[cmd]) return this.handlers[cmd](args);
    if (this.controlled.has(cmd)) return this.defer(cmd, args);
    return this.builtin(cmd, args);
  }

  private defer(cmd: string, args: Args) {
    return new Promise((resolve, reject) => {
      const entry: PendingCall<any> = {
        cmd,
        args: clone(args),
        settled: false,
        resolve: (v) => {
          entry.settled = true;
          resolve(v);
        },
        reject: (e) => {
          entry.settled = true;
          reject(e);
        },
      };
      this.pending.push(entry);
      this.waiters = this.waiters.filter((w) => w.cmd !== cmd || !w.fn());
    });
  }

  private meta(path: string, s: SessionState) {
    const name = (id: string) => resolveName(id, s, this.people);
    const talk = new Map<string, number>();
    for (const seg of s.segments) talk.set(seg.user_id, (talk.get(seg.user_id) ?? 0) + seg.end_ms - seg.start_ms);
    const speakerIds = [...talk].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const othersIds = [...new Set([...Object.keys(s.participants ?? {}), ...Object.keys(s.user_labels ?? {}), ...speakerIds])]
      .filter((id) => id !== s.self_user_id)
      .sort();
    const duration = s.segments.reduce((m, seg) => Math.max(m, seg.end_ms), 0);
    return {
      name: s.session_id,
      path,
      title: s.title ?? null,
      guild_name: s.guild_name,
      channel_name: s.channel_name,
      channel_type: s.channel_type ?? null,
      created_at: s.created_at,
      saved: this.saved.get(path) ?? false,
      duration_ms: duration,
      speakers: speakerIds.map(name),
      speaker_ids: speakerIds,
      others: othersIds.map(name).sort(),
      people: Object.fromEntries(othersIds.map((id) => [id, name(id)])),
      guild_id: s.guild_id,
      channel_id: s.channel_id,
      transcribed: s.transcript_texts.some((t) => t?.trim()),
      audio_removed: s.audio_removed ?? false,
      size_bytes: 1024 * 1024,
    };
  }

  private builtin(cmd: string, args: Args): unknown {
    if (cmd.startsWith("plugin:store|")) return this.store(cmd.slice("plugin:store|".length), args);
    switch (cmd) {
      // events
      case "plugin:event|listen": {
        const id = this.nextEventId++;
        this.listeners.set(id, { event: args.event, handler: args.handler });
        return id;
      }
      case "plugin:event|unlisten":
        this.listeners.delete(args.eventId);
        return null;
      case "plugin:event|emit":
      case "plugin:event|emit_to":
        this.emit(args.event, args.payload);
        return null;

      // plugins
      case "plugin:app|version":
        return "0.1.21";
      case "plugin:updater|check":
        return null;
      case "plugin:autostart|is_enabled":
        return false;
      case "plugin:autostart|enable":
      case "plugin:autostart|disable":
        return null;
      case "plugin:resources|close":
        return null;

      // app
      case "discord_rpc_connection_state":
        return { state: "Disconnected", discord_running: this.discordRunning, account_without_login: this.accountWithoutLogin };
      case "discord_accounts":
        return clone(this.discordAccounts);
      case "forget_discord_account":
        this.discordAccounts = this.discordAccounts.filter((a) => a.id !== args.id);
        return null;
      case "get_channel_info_command":
        return null;
      case "auto_record_skipped":
        return clone(this.skipped);
      case "get_app_data_dir":
        return "C:\\fake\\d-scribe";
      case "get_log_file_path":
        return "C:\\fake\\d-scribe\\logs\\d-scribe.log";
      case "get_recordings_dir":
        return RECORDINGS_DIR;
      case "get_models_dir":
        return MODELS_DIR;
      case "get_engines_dir":
        return "C:\\fake\\d-scribe\\engines";
      case "storage_usage_command":
        return { recordingCount: this.projects.size, recordings: 0, unsaved: 0, models: 0, engines: 0 };

      // transcription
      case "enqueue_transcription":
        return this.enqueue(args);
      case "cancel_transcription":
        return this.cancel(args.path);
      case "retry_transcription":
        return this.enqueue(this.failed.find((f) => f.args.path === args.path)!.args);
      case "transcription_queue":
        return this.queueView();

      // recordings
      case "purge_recent_command":
        return null;
      case "search_recordings": {
        // The backend's rule: lines holding every word, newest recording first.
        const ws = String(args.query).toLowerCase().split(/\s+/).filter(Boolean);
        if (ws.length === 0) return [];
        return [...this.projects]
          .map(([path, s]) => {
            const found = s.segments
              .map((seg, index) => ({ index, start_ms: seg.start_ms, user_id: seg.user_id, text: (s.transcript_texts[index] ?? "").trim() }))
              .filter((m) => m.text && ws.every((w) => m.text.toLowerCase().includes(w)));
            return { path, created_at: s.created_at, total: found.length, matches: found.slice(0, args.perRecording) };
          })
          .filter((h) => h.total > 0)
          .sort((a, b) => b.created_at - a.created_at);
      }
      case "list_projects_with_meta_command":
        return [...this.projects].map(([path, s]) => this.meta(path, s));
      case "load_project_command": {
        const s = this.projects.get(args.path);
        if (!s) throw `No recording at ${args.path}`;
        return clone(s);
      }
      case "save_project_command":
        this.projects.set(args.path, clone(args.state));
        return null;
      case "set_project_saved_command":
        this.saved.set(args.path, args.saved);
        return null;
      case "delete_project_command":
        this.projects.delete(args.path);
        this.saved.delete(args.path);
        return null;
      case "start_recording": {
        // The backend switches transcription on with the setting (and the rules, not faked here).
        const transcribe = this.settings.transcribe_while_recording === true && !this.startTranscribeError;
        const r = this.nextRecording;
        const place = r && { channelId: r.channel_id, channelName: r.channel_name, guildId: r.guild_id, guildName: r.guild_name, otherPerson: null };
        this.inProgress = { startedBy: "you", elapsedMs: 0, segments: [], live: { ...LIVE_OFF, on: transcribe }, place };
        return this.settings.transcribe_while_recording ? this.startTranscribeError : null;
      }
      case "stop_recording":
        return this.stop();
      case "recording_in_progress":
        return clone(this.inProgress);
      case "export_transcript":
        return null;

      case "plugin:path|resolve_directory":
        return "C:\\fake\\d-scribe";

      // people
      case "list_people":
        return clone(this.people);
      case "set_alias": {
        const person = { ...(this.people[args.userId] ?? {}) };
        person.alias = args.alias || null;
        this.people = { ...this.people, [args.userId]: person };
        this.emit("people-changed", null);
        return null;
      }

      // models and engines
      case "list_installed_model_names_command":
        return [...this.installedModels];
      case "transcription_blocker":
        return this.blocker(args.modelIds as string[]);
      case "set_live_transcription":
        return { on: args.on, starting: false, waiting: 0, behindMs: 0, error: null };
      case "list_remote_models_command":
        return [];
      case "engine_status_command":
        return { ...this.engine };
      case "gpu_devices_command":
        return [];
      case "remove_engine_command":
        return null;

      // audio
      case "list_audio_devices_command":
        return { inputs: [], outputs: [], default_input: "Mic", default_output: "Speakers" };
      case "measure_audio_level_command":
        return 0.5;

      default:
        return null;
    }
  }

  /** The backend's `transcription_blocker`: the same checks, against this fake's state. */
  private blocker(modelIds: string[]) {
    const registry = (this.settings.model_registry as { id: string; type: string; sourceId?: string; modelName?: string }[]) ?? [];
    const sources = (this.settings.remote_sources as { id: string; host: string }[]) ?? [];
    let local = false;
    for (const id of modelIds) {
      if (!id.trim()) return { code: "no-model", message: "No model is chosen for this language.", model: null };
      const entry = registry.find((m) => m.id === id);
      if (entry?.type === "remote") {
        if (!entry.modelName || !sources.find((s) => s.id === entry.sourceId)?.host.trim())
          return { code: "remote-source", message: `The remote source for ${id} has no address.`, model: null };
      } else if (!this.installedModels.includes(id)) {
        return { code: "model-missing", message: `The ${id} model isn't downloaded.`, model: id };
      } else {
        local = true;
      }
    }
    if (local && !this.engine.active && !this.engine.available.includes("cpu"))
      return { code: "no-engine", message: "No transcription engine found.", model: null };
    return null;
  }

  private store(op: string, args: Args): unknown {
    switch (op) {
      case "load":
      case "get_store":
        return 1;
      case "get": {
        const exists = Object.prototype.hasOwnProperty.call(this.settings, args.key);
        return [exists ? clone(this.settings[args.key]) : null, exists];
      }
      case "set":
        this.settings[args.key] = clone(args.value);
        this.emit("store://change", { resourceId: 1, key: args.key, value: clone(args.value), exists: true });
        return null;
      case "has":
        return Object.prototype.hasOwnProperty.call(this.settings, args.key);
      case "delete": {
        const had = Object.prototype.hasOwnProperty.call(this.settings, args.key);
        delete this.settings[args.key];
        return had;
      }
      case "clear":
      case "reset":
        this.settings = {};
        return null;
      case "keys":
        return Object.keys(this.settings);
      case "values":
        return Object.values(this.settings).map(clone);
      case "entries":
        return Object.entries(this.settings).map(([k, v]) => [k, clone(v)]);
      case "length":
        return Object.keys(this.settings).length;
      default:
        // save, reload, close: nothing to do in memory.
        return null;
    }
  }
}

// ---- sample data --------------------------------------------------------------------------

const NOW_S = Math.floor(new Date("2026-11-20T10:00:00").getTime() / 1000);

export const PATH_A = recordingPath("2026-11-20 10.00 Alpha server - general");
export const PATH_B = recordingPath("2026-11-20 11.00 Beta server - lounge");

/** Texts for `segments`, in order, as a transcription returns them. */
export function textsFor(segments: Segment[], texts: string[]): SegmentText[] {
  return segments.map((s, i) => ({ start_ms: s.start_ms, end_ms: s.end_ms, text: texts[i] ?? "" }));
}

/** Three turns: Alice, Bob, Alice. Not transcribed. */
export function recordingA(overrides: Partial<SessionState> = {}): SessionState {
  return {
    session_id: "2026-11-20 10.00 Alpha server - general",
    created_at: NOW_S,
    title: null,
    guild_name: "Alpha server",
    guild_id: "g1",
    channel_name: "general",
    channel_id: "c1",
    channel_type: 2,
    self_user_id: "u1",
    user_labels: { u1: "Alice", u2: "Bob" },
    segments: [
      { start_ms: 0, end_ms: 5000, user_id: "u1", speaker_name: "Alice" },
      { start_ms: 6000, end_ms: 10000, user_id: "u2", speaker_name: "Bob" },
      { start_ms: 30000, end_ms: 35000, user_id: "u1", speaker_name: "Alice" },
    ],
    transcript_texts: ["", "", ""],
    audio_paths: { loopback: `${PATH_A}\\others.wav`, microphone: `${PATH_A}\\you.wav` },
    ai_outputs: [],
    ...overrides,
  };
}

/** Two turns: Carol, Dan. Already transcribed. */
export function recordingB(overrides: Partial<SessionState> = {}): SessionState {
  return {
    session_id: "2026-11-20 11.00 Beta server - lounge",
    created_at: NOW_S + 3600,
    title: null,
    guild_name: "Beta server",
    guild_id: "g2",
    channel_name: "lounge",
    channel_id: "c2",
    channel_type: 2,
    self_user_id: "u3",
    user_labels: { u3: "Carol", u4: "Dan" },
    segments: [
      { start_ms: 0, end_ms: 4000, user_id: "u3", speaker_name: "Carol" },
      { start_ms: 5000, end_ms: 9000, user_id: "u4", speaker_name: "Dan" },
    ],
    transcript_texts: ["Carol said this before.", "Dan said this before."],
    audio_paths: { loopback: `${PATH_B}\\others.wav`, microphone: `${PATH_B}\\you.wav` },
    ai_outputs: [],
    ...overrides,
  };
}

/** A recording made during a test (returned by stop_recording). */
export function recordingC(overrides: Partial<SessionState> = {}): SessionState {
  return {
    session_id: "2026-11-20 12.00 Gamma server - voice",
    created_at: NOW_S + 7200,
    title: null,
    guild_name: "Gamma server",
    guild_id: "g3",
    channel_name: "voice",
    channel_id: "c3",
    channel_type: 2,
    self_user_id: "u5",
    user_labels: { u5: "Erin" },
    segments: [{ start_ms: 0, end_ms: 3000, user_id: "u5", speaker_name: "Erin" }],
    transcript_texts: [""],
    audio_paths: { loopback: null, microphone: null },
    ai_outputs: [],
    ...overrides,
  };
}

export const REGISTRY = [
  { id: "base.en", type: "integrated" },
  { id: "medium.en", type: "integrated" },
  { id: "small.en", type: "integrated" },
  { id: "large-v3", type: "integrated" },
];

/** Settings where English uses medium.en (installed by default in `defaultBackend`). */
export function baseSettings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model_registry: REGISTRY,
    language_slots: [
      { id: "en", label: "English", languageCode: "en", liveModel: "base.en", regularModel: "medium.en" },
    ],
    selected_language_id: "en",
    ai_command: "fake-ai --print",
    ai_prompts: [{ id: "summary", name: "Summary", instructions: "Summarize the call." }],
    ...overrides,
  };
}

/** Recordings A and B, base.en / medium.en / small.en installed. */
export function defaultBackend(opts: FakeBackendOptions = {}) {
  return new FakeBackend({
    settings: baseSettings(),
    projects: { [PATH_A]: recordingA(), [PATH_B]: recordingB() },
    installedModels: ["base.en", "medium.en", "small.en"],
    ...opts,
  }).install();
}
