// Transcribing while recording: a switch you can flip at any time, notices that say why something
// can't run, and the turns it hadn't reached finished after Stop.

import { describe, expect, it } from "vitest";
import { baseSettings, defaultBackend, recordingC, recordingPath } from "./fakeBackend";
import { act, renderApp, screen, waitFor } from "./ui";

const SWITCH = { name: "Transcribe while recording" };

async function startRecording(backend: ReturnType<typeof defaultBackend>) {
  backend.nextRecording = recordingC();
  const user = await renderApp();
  await user.click(screen.getByRole("button", { name: "Start recording" }));
  await screen.findByRole("button", { name: "Stop recording" });
  return user;
}

describe("transcribe while recording", () => {
  it("the switch starts transcription with the live model and shows texts as they arrive", async () => {
    const backend = defaultBackend();
    const user = await startRecording(backend);

    await user.click(screen.getByRole("switch", SWITCH));
    await waitFor(() => expect(backend.callsTo("set_live_transcription")).toHaveLength(1));
    expect(backend.callsTo("set_live_transcription")[0].args).toMatchObject({ on: true, modelId: "base.en", languageCode: "en" });
    expect(screen.getByRole("switch", SWITCH)).toBeChecked();
    // It says the text is rough and can be redone with the regular model.
    expect(screen.getByText(/comes from base.en, a smaller and faster model/)).toHaveTextContent("medium.en");

    await act(async () => {
      backend.emit("recording-segment", { start_ms: 0, end_ms: 3000, user_id: "u5", speaker_name: "Erin" });
      backend.emit("transcript-segment", { start_ms: 0, end_ms: 3000, user_id: "u5", text: "Hello there." });
    });
    expect(await screen.findByText("Hello there.")).toBeInTheDocument();

    // A turn too short or quiet to transcribe comes back empty: it's done, not waiting.
    await act(async () => {
      backend.emit("recording-segment", { start_ms: 4000, end_ms: 4300, user_id: "u5", speaker_name: "Erin" });
    });
    expect(await screen.findByText("Waiting for transcription")).toBeInTheDocument();
    await act(async () => {
      backend.emit("transcript-segment", { start_ms: 4000, end_ms: 4300, user_id: "u5", text: "" });
    });
    expect(await screen.findByText("No words heard")).toBeInTheDocument();
    expect(screen.queryByText("Waiting for transcription")).not.toBeInTheDocument();

    await user.click(screen.getByRole("switch", SWITCH));
    await waitFor(() => expect(backend.callsTo("set_live_transcription")).toHaveLength(2));
    expect(backend.callsTo("set_live_transcription")[1].args.on).toBe(false);
    expect(screen.getByRole("switch", SWITCH)).not.toBeChecked();
  });

  it("says when your microphone is left out because you're muted", async () => {
    const backend = defaultBackend();
    await startRecording(backend);
    expect(screen.queryByText("mic off")).not.toBeInTheDocument();
    await act(async () => backend.emit("mic-silenced", true));
    expect(await screen.findByText(/muted in Discord, so your microphone isn't being recorded/)).toBeInTheDocument();
    expect(screen.getByText("mic off")).toBeInTheDocument();
    await act(async () => backend.emit("mic-silenced", false));
    await waitFor(() => expect(screen.queryByText("mic off")).not.toBeInTheDocument());
  });

  it("shows each turn with its own time, even from one speaker", async () => {
    const backend = defaultBackend();
    await startRecording(backend);
    expect(screen.getByText("Nobody has spoken yet.")).toBeInTheDocument();

    await act(async () => {
      for (const [start, end] of [[3023, 6928], [11231, 13230], [22090, 24736]])
        backend.emit("recording-segment", { start_ms: start, end_ms: end, user_id: "u5", speaker_name: "Erin" });
    });
    for (const time of ["0:03", "0:11", "0:22"]) expect(await screen.findByText(time)).toBeInTheDocument();
    // One speaker: the name once, then each turn with its time.
    expect(screen.getAllByText("Erin")).toHaveLength(1);
    expect(screen.getByText("0:01 of speech")).toBeInTheDocument();
  });

  it("the switch says why it can't run and offers the download", async () => {
    const backend = defaultBackend();
    backend.installedModels = ["medium.en"];
    const user = await startRecording(backend);

    await user.click(screen.getByRole("switch", SWITCH));
    expect(await screen.findByText("The base.en model isn't downloaded.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download base.en" })).toBeInTheDocument();
    expect(backend.callsTo("set_live_transcription")).toHaveLength(0);
    expect(screen.getByRole("switch", SWITCH)).not.toBeChecked();
  });

  it("starts with the recording when the setting is on", async () => {
    const backend = defaultBackend({ settings: baseSettings({ transcribe_while_recording: true }) });
    await startRecording(backend);
    // The backend switched it on with the recording; the switch shows it.
    expect(screen.getByRole("switch", SWITCH)).toBeChecked();
    expect(backend.callsTo("set_live_transcription")).toHaveLength(0);
  });

  it("says why transcription didn't start with the recording", async () => {
    const backend = defaultBackend({ settings: baseSettings({ transcribe_while_recording: true }) });
    backend.startTranscribeError = "The base.en model isn't downloaded.";
    await startRecording(backend);
    expect(screen.getByRole("switch", SWITCH)).not.toBeChecked();
    expect(screen.getByText("Not transcribing while recording: The base.en model isn't downloaded.")).toBeInTheDocument();
  });

  it("Stop finishes the turns it hadn't reached, with the live model", async () => {
    const backend = defaultBackend();
    const user = await startRecording(backend);
    backend.nextUntranscribed = [{ start_ms: 0, end_ms: 3000 }];

    await user.click(screen.getByRole("button", { name: "Stop recording" }));
    const call = await backend.nextCall("transcribe_recording");
    expect(call.args).toMatchObject({
      path: recordingPath(recordingC().session_id),
      modelId: "base.en",
      only: [{ start_ms: 0, end_ms: 3000 }],
    });
  });

  it("Stop with nothing left to transcribe starts no job", async () => {
    const backend = defaultBackend();
    const user = await startRecording(backend);
    await user.click(screen.getByRole("button", { name: "Stop recording" }));
    await waitFor(() => expect(backend.callsTo("stop_recording")).toHaveLength(1));
    expect(backend.callsTo("transcribe_recording")).toHaveLength(0);
  });

  it("the Discord status opens the Discord settings while disconnected", async () => {
    const backend = defaultBackend();
    backend.discordRunning = true;
    const user = await renderApp();
    await user.click(await screen.findByRole("button", { name: "Discord: disconnected" }));
    expect(backend.callsTo("open_settings_window")[0].args).toEqual({ section: "discord" });
  });

  it("Start says when Discord isn't connected and links to Settings", async () => {
    const backend = defaultBackend();
    backend.handlers.start_recording = () => {
      throw "Not connected to Discord. Connect in Settings.";
    };
    const user = await renderApp();
    await user.click(screen.getByRole("button", { name: "Start recording" }));
    expect(await screen.findByText(/Not connected to Discord/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    // The settings window opens at its Discord page.
    await waitFor(() => expect(backend.callsTo("open_settings_window").map((c) => c.args)).toEqual([{ section: "discord" }]));
  });
});
