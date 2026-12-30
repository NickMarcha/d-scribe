import type { mockIPC } from "@tauri-apps/api/mocks";
import { version } from "../package.json";
import { FakeBackend, textsFor, type Args, type SessionState } from "../src/__tests__/fakeBackend";
import type { AiPrompt } from "../src/components/aiConfig";
import { DEFAULT_AI_PROMPTS } from "../src/components/aiConfig";
import { aiAnswer, LIVE_CALL, LIVE_LINES, ME, people, projects, saved, transcripts } from "./calls";

const GB = 1024 ** 3;
const FOREVER = 2 ** 31 - 1;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LIVE_ON = { on: true, starting: false, waiting: 0, behindMs: 0, error: null };
const prompts: AiPrompt[] = DEFAULT_AI_PROMPTS.filter((p) => p.id !== "notes");

/** Stands in for the system's own dialogs. Resolves with true for the first button. */
function showDialog(title: string, message: string, ok: string, cancel?: string): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "demo-dialog";
    const heading = document.createElement("h2");
    heading.textContent = title;
    const text = document.createElement("p");
    text.textContent = message;
    const buttons = document.createElement("div");
    for (const label of cancel ? [cancel, ok] : [ok]) {
      const button = document.createElement("button");
      button.textContent = label;
      button.className = label === ok ? "primary" : "";
      button.addEventListener("click", () => dialog.close(label));
      buttons.append(button);
    }
    dialog.append(heading, text, buttons);
    dialog.addEventListener("close", () => {
      dialog.remove();
      resolve(dialog.returnValue === ok);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** For what a web page can't do. Resolves with null, which the app takes as cancelled. */
const onlyInApp = (what: string) => showDialog("This is a demo", `In the app, this ${what}.`, "OK").then(() => null);

/**
 * The tests' in-memory backend, with sample calls, that also finishes jobs by itself: a
 * transcription, a download, an AI prompt, and a recording of a call that goes on.
 */
export class DemoBackend extends FakeBackend {
  private settingsWindow: Window | null = null;
  private recordingId = 0;

  constructor() {
    super({
      settings: {
        model_registry: ["small.en", "medium.en", "large-v3", "nb-whisper-large"].map((id) => ({ id, type: "integrated" })),
        language_slots: [
          { id: "en", label: "English", languageCode: "en", liveModel: "small.en", regularModel: "medium.en" },
          { id: "no", label: "Norwegian", languageCode: "no", regularModel: "nb-whisper-large", englishModel: "large-v3" },
        ],
        selected_language_id: "en",
        transcribe_while_recording: true,
        ai_command: "claude -p",
        ai_prompts: prompts,
      },
      projects,
      saved,
      people,
      installedModels: ["small.en", "medium.en", "large-v3", "nb-whisper-large"],
      engine: { cuda: true, nvidia: true, active: "cuda" },
    });
    this.discordAccounts = [{ id: ME, username: "leah", connected: true }];
    this.nextRecording = this.liveRecording();
    Object.assign(this.handlers, {
      "plugin:app|version": () => version,
      // No window edge: the frame on the page is the edge.
      "plugin:window|is_maximized": () => true,
      discord_rpc_connection_state: () => ({ state: "InVoice", discord_running: true, account_without_login: null }),
      get_channel_info_command: () => LIVE_CALL,
      storage_usage_command: () => ({ recordingCount: this.projects.size, recordings: 1.4 * GB, unsaved: 0.3 * GB, models: 7.9 * GB, engines: 0.7 * GB }),
      open_settings_window: ({ section }: Args) => this.openSettings(section),
      open_outside: ({ target }: Args) => {
        if (/^https:/.test(target)) window.open(target, "_blank", "noopener");
        else onlyInApp("opens the folder");
        return null;
      },
      "plugin:dialog|ask": (a: Args) => showDialog(a.title, a.message, a.yesButtonLabel ?? "Yes", a.noButtonLabel ?? "No"),
      "plugin:dialog|save": () => onlyInApp("asks where to save the file"),
      "plugin:dialog|open": () => onlyInApp("lets you pick a recording"),
    });
  }

  invoke(cmd: string, args: Args): unknown {
    if (cmd === "stop_recording") this.nextRecording = this.liveRecording();
    const result = super.invoke(cmd, args);
    if (cmd === "start_recording") this.talk();
    if (cmd === "set_live_transcription" && this.inProgress) this.inProgress.live = result as object;
    // You're in a call, so switching Auto-record on starts recording it.
    if (cmd === "plugin:store|set" && args.key === "auto_record" && args.value && !this.inProgress) {
      setTimeout(() => {
        if (this.inProgress || !this.settings.auto_record) return;
        this.autoStart(LIVE_CALL.channel_name);
        this.talk();
      }, 1500);
    }
    return result;
  }

  // ---- the Settings window --------------------------------------------------------------------

  private openSettings(section: string | null) {
    if (this.settingsWindow) {
      if (section) this.emit("settings-navigate", section);
      return null;
    }
    const box = document.createElement("div");
    box.className = "demo-settings";
    const frame = document.createElement("iframe");
    frame.title = "Settings";
    frame.src = `?window=settings&section=${section ?? "recording"}`;
    box.append(frame);
    box.addEventListener("click", () => this.closeSettings());
    document.body.append(box);
    return null;
  }

  private closeSettings() {
    this.settingsWindow = null;
    document.querySelector(".demo-settings")?.remove();
  }

  /** Called by the Settings frame: its commands come here, and events reach both windows. */
  attachSettings(win: Window, mock: typeof mockIPC) {
    this.settingsWindow = win;
    const listeners = new Map<number, { event: string; handler: number }>();
    let nextId = 1;
    this.sendToSettings = (event, payload) => {
      for (const [id, l] of listeners) if (l.event === event) (win as any).__TAURI_INTERNALS__.runCallback(l.handler, { event, id, payload });
    };
    mock((cmd, raw) => {
      const args = (raw ?? {}) as Args;
      if (cmd === "plugin:event|listen") {
        listeners.set(nextId, { event: args.event, handler: args.handler });
        return nextId++;
      }
      if (cmd === "plugin:event|unlisten") return listeners.delete(args.eventId);
      if (cmd === "plugin:window|close") return this.closeSettings();
      return this.invoke(cmd, args);
    });
  }

  private sendToSettings: (event: string, payload: unknown) => void = () => {};

  emit(event: string, payload: unknown) {
    super.emit(event, payload);
    if (this.settingsWindow) this.sendToSettings(event, payload);
  }

  // ---- jobs -----------------------------------------------------------------------------------

  /** Answers the long jobs, each after a few seconds with progress on the way. */
  run() {
    const serve = async (cmd: string, work: (args: Args, done: () => boolean) => Promise<unknown>) => {
      for (;;) {
        const call = await this.nextCall(cmd, FOREVER);
        const result = await work(call.args, () => call.settled);
        if (call.settled) continue;
        if (cmd === "transcribe_recording" || cmd === "transcribe_segment") this.completeTranscription(call, result as never);
        else call.resolve(result);
      }
    };
    const texts = (path: string) => {
      const s = this.projects.get(path)!;
      return textsFor(s.segments, transcripts[path] ?? this.spoken.get(path) ?? s.transcript_texts);
    };
    serve("transcribe_recording", async ({ path }, stopped) => {
      const all = texts(path);
      for (let done = 0; done <= all.length && !stopped(); done++) {
        this.emit("transcribe-progress", { done, total: all.length });
        await wait(350);
      }
      return all;
    });
    serve("transcribe_segment", async ({ path, segment }) => {
      await wait(1200);
      return texts(path).filter((t) => t.start_ms === segment.start_ms && t.end_ms === segment.end_ms);
    });
    serve("run_ai_command", async ({ input }) => {
      await wait(2200);
      return aiAnswer(input);
    });
    const download = async (event: string, what: object, totalBytes: number) => {
      for (let i = 0; i <= 20; i++) {
        this.emit(event, { ...what, bytesDownloaded: (totalBytes * i) / 20, totalBytes });
        await wait(200);
      }
    };
    serve("download_model_command", async ({ modelName }) => {
      await download("download-progress", { modelName }, 1.5 * GB);
      this.installedModels.push(modelName);
      return modelName;
    });
    serve("download_engine_command", async ({ kind }) => {
      await download("engine-download-progress", { kind }, 0.1 * GB);
      Object.assign(this.engine, { [kind]: true });
      return null;
    });
  }

  // ---- recording ------------------------------------------------------------------------------

  /** What was said in the calls recorded in the demo, for transcribing them again. */
  private spoken = new Map<string, string[]>();
  private heard: string[] = [];

  /** The call goes on: one turn after the other, with its text a moment later when that's on. */
  private async talk() {
    const id = ++this.recordingId;
    const going = () => id === this.recordingId && this.inProgress !== null;
    if (this.settings.transcribe_while_recording) this.inProgress!.live = LIVE_ON;
    this.heard = [];
    this.written.clear();
    let at = 600;
    for (const [user_id, ms, text] of LIVE_LINES) {
      await wait(at - this.inProgress!.elapsedMs + ms);
      if (!going()) return;
      const segment = { start_ms: at, end_ms: at + ms, user_id, speaker_name: people[user_id].global_name };
      this.inProgress!.elapsedMs = at + ms;
      this.inProgress!.segments.push(segment);
      this.heard.push(text);
      this.emit("recording-segment", segment);
      if ((this.inProgress!.live as typeof LIVE_ON).on) {
        const i = this.heard.length - 1;
        setTimeout(() => {
          if (!going()) return;
          this.written.set(i, text);
          this.emit("transcript-segment", { start_ms: segment.start_ms, end_ms: segment.end_ms, text });
        }, 700);
      }
      at += ms + 500;
    }
  }

  /** Texts that came while recording, by turn. */
  private written = new Map<number, string>();

  /** The call in progress as a recording. */
  private liveRecording(): SessionState {
    const now = new Date();
    const time = `${now.toLocaleDateString("sv")} ${now.toLocaleTimeString("sv").replace(/:/g, ".")}`;
    const segments = this.inProgress?.segments ?? [];
    const state: SessionState = {
      ...LIVE_CALL,
      session_id: `${time} Studio Nord - Meetings`,
      created_at: Math.floor(now.getTime() / 1000),
      title: null,
      segments,
      transcript_texts: segments.map((_, i) => this.written.get(i) ?? ""),
      live_model: this.written.size ? "small.en" : null,
      audio_paths: { loopback: null, microphone: null },
      ai_outputs: [],
    };
    this.spoken.set(this.autoSavePath(state), [...this.heard]);
    return state;
  }
}
