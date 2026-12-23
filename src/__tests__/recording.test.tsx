// The recording in progress is a tab like any other, so the recordings list stays usable meanwhile.

import { describe, expect, it } from "vitest";
import { defaultBackend, PATH_A, recordingC, recordingPath } from "./fakeBackend";
import { act, goToTab, openRecording, renderApp, screen, settle, waitFor, within } from "./ui";

const tab = (name: string | RegExp) => screen.queryByRole("tab", { name });
const sidebar = () => screen.getByRole("complementary", { name: "Recordings" });

describe("recording tab", () => {
  it("you can open earlier recordings while recording, and Stop turns its tab into the new recording", async () => {
    const backend = defaultBackend();
    backend.nextRecording = recordingC();
    const user = await renderApp();

    await user.click(screen.getByRole("button", { name: "Start recording" }));
    // Starting it yourself shows the recording.
    expect(await screen.findByRole("tab", { name: "Recording" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Stop recording" })).toBeInTheDocument();
    // The sidebar shows it too, with its own Stop.
    expect(within(sidebar()).getByRole("button", { name: "Stop" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start recording" })).not.toBeInTheDocument();

    await openRecording(user, /Alpha server/);
    expect(tab(/Alpha server/)).toHaveAttribute("aria-selected", "true");

    await goToTab(user, "Recording");
    await user.click(screen.getByRole("button", { name: "Stop recording" }));

    await waitFor(() => expect(tab("Recording")).not.toBeInTheDocument());
    expect(backend.project(recordingPath(recordingC().session_id))).toBeDefined();
    // The tab you were on is now the finished recording; the other one stays open.
    expect(await screen.findByRole("tab", { name: /Gamma server/ })).toHaveAttribute("aria-selected", "true");
    expect(tab(/Alpha server/)).toBeInTheDocument();
  });

  it("auto-record opens no tab and leaves what you are reading alone when it stops", async () => {
    const backend = defaultBackend();
    backend.nextRecording = recordingC();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);

    // The backend starts it on its own.
    await act(async () => backend.autoStart("general"));
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Stop" })).toBeInTheDocument());
    expect(screen.getByText("Recording started automatically in general.")).toBeInTheDocument();
    expect(tab("Recording")).not.toBeInTheDocument();
    expect(tab(/Alpha server/)).toHaveAttribute("aria-selected", "true");

    // And stops it (you left the call).
    await act(async () => backend.autoStop());
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Start recording" })).toBeInTheDocument());
    await settle(300);
    expect(backend.project(recordingPath(recordingC().session_id))).toBeDefined();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(tab(/Alpha server/)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Recording stopped and saved.")).toBeInTheDocument();
    // The new recording is in the list.
    expect(within(sidebar()).getAllByRole("button", { name: /Gamma server/ }).length).toBeGreaterThan(0);
    expect(backend.project(PATH_A)).toBeDefined();
  });

  it("a recording that started before the window loaded shows up, with its turns so far", async () => {
    const backend = defaultBackend();
    backend.inProgress = {
      startedBy: "auto",
      elapsedMs: 65_000,
      segments: [{ start_ms: 1000, end_ms: 4000, user_id: "u2", speaker_name: "Bob" }],
      live: { on: false, starting: false, waiting: 0, behindMs: 0, error: null },
    };
    const user = await renderApp();
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Stop" })).toBeInTheDocument());
    // The time counts from when it really started, not from when the window loaded.
    const card = within(sidebar()).getByRole("button", { name: /^Recording 1:0\d/ });
    await user.click(card);
    expect(await screen.findByText("0:03 of speech")).toBeInTheDocument();
  });

  it("says why transcription didn't start with an automatic recording", async () => {
    const backend = defaultBackend();
    await renderApp();
    await act(async () => backend.autoStart("general", "The base.en model isn't downloaded."));
    expect(
      await screen.findByText("Recording started automatically in general. Not transcribing while recording: The base.en model isn't downloaded."),
    ).toBeInTheDocument();
  });
});
