// The transcription queue, recordings whose audio was deleted, and Discord accounts.

import { describe, expect, it } from "vitest";
import { baseSettings, defaultBackend, PATH_A, PATH_B, recordingA, recordingB, textsFor } from "./fakeBackend";
import { act, clickTranscribe, openRecording, openSettingsSection, renderApp, screen, showTranscriptTab, waitFor, within } from "./ui";

const TEXTS = ["Hello from Alice.", "Bob replies here.", "Alice again later."];
const list = () => within(screen.getByRole("complementary", { name: "Recordings" }));

/** Queues A, then B. A is running, B waits with its tab open. */
async function queueBoth() {
  const backend = defaultBackend();
  const user = await renderApp();
  await openRecording(user, /Alpha server/);
  await clickTranscribe(user);
  const a = await backend.nextCall("transcribe_recording");
  await openRecording(user, /Beta server/);
  await clickTranscribe(user);
  await screen.findByRole("button", { name: "Waiting to transcribe" });
  return { backend, user, a };
}

describe("transcription queue", () => {
  it("a second recording waits its turn and then runs", async () => {
    const { backend, a } = await queueBoth();
    expect(a.args.path).toBe(PATH_A);
    expect(backend.pendingCalls("transcribe_recording")).toHaveLength(1);
    expect(list().getByText(/, transcribing/)).toBeInTheDocument();
    expect(list().getByText(/, waiting to be transcribed/)).toBeInTheDocument();
    expect(screen.getByText(/^Transcribing .*Alpha server.* with medium\.en, 1 more waiting$/)).toBeInTheDocument();
    expect(screen.getByText(/Next in line/)).toBeInTheDocument();

    await act(async () => backend.completeTranscription(a, textsFor(recordingA().segments, TEXTS)));
    const b = await backend.nextCall("transcribe_recording");
    expect(b.args.path).toBe(PATH_B);
    expect(await screen.findByRole("button", { name: "Transcribing..." })).toBeDisabled();
    expect(screen.getByText(/^Transcribing .*Beta server.* with medium\.en$/)).toBeInTheDocument();
    expect(backend.project(PATH_A)?.transcript_texts).toEqual(TEXTS);
  });

  it("cancelling the waiting one leaves the running one alone", async () => {
    const { backend, user, a } = await queueBoth();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Transcribe" })).toBeEnabled();
    expect(backend.callsTo("cancel_transcription")[0].args.path).toBe(PATH_B);
    expect(a.settled).toBe(false);
  });

  it("Stop in the task bar stops the running one and the next starts", async () => {
    const { backend, user, a } = await queueBoth();
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(backend.callsTo("cancel_transcription")[0].args.path).toBe(PATH_A);
    await waitFor(() => expect(a.settled).toBe(true));
    expect((await backend.nextCall("transcribe_recording")).args.path).toBe(PATH_B);
  });

  it("a failed one says why, can be tried again, and doesn't hold up the next", async () => {
    const { backend, user, a } = await queueBoth();
    await act(async () => a.reject("whisper-server exited"));
    const b = await backend.nextCall("transcribe_recording");
    expect(b.args.path).toBe(PATH_B);
    await act(async () => b.resolve(null));

    await openRecordingTab(user, /Alpha server/);
    expect(await screen.findByText("Transcription failed: whisper-server exited")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    const again = await backend.nextCall("transcribe_recording");
    expect(again.args).toMatchObject({ path: PATH_A, modelId: "medium.en" });
    expect(screen.queryByText(/Transcription failed/)).toBeNull();
  });

  it("jobs left from last time show up at startup", async () => {
    const backend = defaultBackend();
    backend.queuePaused = true;
    backend.handlers.transcription_queue = () => ({ running: null, waiting: [PATH_A], failed: [], paused: true });
    const user = await renderApp();
    await waitFor(() => expect(list().getByText(/, waiting to be transcribed/)).toBeInTheDocument());
    await user.click(list().getAllByRole("button", { name: /Alpha server/ })[0]);
    expect(await screen.findByText(/Waits until the call in progress/)).toBeInTheDocument();
  });

  it("Transcribe after recording is a setting", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await openSettingsSection(user, "Recording", "Transcribe after recording");
    const toggle = screen.getByRole("switch", { name: "Transcribe after recording" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await waitFor(() => expect(backend.settings.transcribe_after_recording).toBe(true));
  });
});

/** Shows a recording that is already open. */
async function openRecordingTab(user: Awaited<ReturnType<typeof renderApp>>, name: RegExp) {
  await user.click(screen.getByRole("tab", { name }));
}

describe("a recording whose audio was deleted", () => {
  it("keeps its transcript and can't be transcribed again", async () => {
    defaultBackend({ projects: { [PATH_A]: recordingA({ transcript_texts: TEXTS, audio_removed: true }), [PATH_B]: recordingB() } });
    const user = await renderApp();
    expect(await list().findByText(/, transcript only/)).toBeInTheDocument();
    await openRecording(user, /Alpha server/);
    expect(screen.getByText(/The audio of this recording was deleted/)).toBeInTheDocument();
    expect(screen.getByText("Bob replies here.", { exact: false })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeDisabled();
    await showTranscriptTab(user, "Edit");
    for (const b of screen.queryAllByRole("button", { name: "Re-transcribe" })) expect(b).toBeDisabled();
  });

  it("the cleanup keeps transcripts unless a limit is set", async () => {
    const backend = defaultBackend({ settings: baseSettings({ recent_text_retention_days: 90 }) });
    await renderApp();
    await waitFor(() => expect(backend.callsTo("purge_recent_command")[0]?.args).toMatchObject({ textRetentionDays: 90 }));
    expect(await screen.findByText(/Transcripts stay\s+for 90 days/)).toBeInTheDocument();
  });
});

describe("Discord accounts", () => {
  it("offers to connect an account it has no login for", async () => {
    const backend = defaultBackend();
    backend.discordRunning = true;
    backend.accountWithoutLogin = "secondme";
    const user = await renderApp();
    await user.click(await screen.findByRole("button", { name: "Discord: connect secondme" }));
    expect(backend.callsTo("open_settings_window")[0].args).toEqual({ section: "discord" });
  });

  it("lists the accounts and forgets one", async () => {
    const backend = defaultBackend();
    backend.discordAccounts = [
      { id: "1", username: "mainme", connected: false },
      { id: "9", username: "secondme", connected: false },
    ];
    const user = await renderApp();
    await openSettingsSection(user, "Discord", "secondme");
    const row = screen.getByText("secondme").closest("li")!;
    await user.click(within(row).getByRole("button", { name: /Remove/ }));
    await waitFor(() => expect(screen.queryByText("secondme")).toBeNull());
    expect(screen.getByText("mainme")).toBeInTheDocument();
  });
});
