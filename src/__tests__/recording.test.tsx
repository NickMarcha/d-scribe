// The recording in progress is a tab like any other, so the recordings list stays usable meanwhile.

import { describe, expect, it } from "vitest";
import { defaultBackend, PATH_A, recordingC, recordingPath } from "./fakeBackend";
import { goToTab, openRecording, renderApp, screen, settle, waitFor, within } from "./ui";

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
    backend.settings.auto_record = true;
    backend.nextRecording = recordingC();
    let inCall = false;
    backend.handlers.get_channel_info_command = () =>
      inCall ? { channel_id: "c1", channel_name: "general", member_count: 2 } : null;
    const user = await renderApp();
    await openRecording(user, /Alpha server/);

    inCall = true;
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Stop" })).toBeInTheDocument(), { timeout: 5000 });
    expect(tab("Recording")).not.toBeInTheDocument();
    expect(tab(/Alpha server/)).toHaveAttribute("aria-selected", "true");

    // Leaving the call stops it.
    inCall = false;
    await waitFor(() => expect(within(sidebar()).getByRole("button", { name: "Start recording" })).toBeInTheDocument(), {
      timeout: 5000,
    });
    await settle(300);
    expect(backend.project(recordingPath(recordingC().session_id))).toBeDefined();
    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(tab(/Alpha server/)).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Recording stopped and saved.")).toBeInTheDocument();
    // The new recording is in the list.
    expect(within(sidebar()).getAllByRole("button", { name: /Gamma server/ }).length).toBeGreaterThan(0);
    expect(backend.project(PATH_A)).toBeDefined();
  });
});
