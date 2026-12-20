// A recording in progress has its own tab, so the recordings list stays usable meanwhile.

import { describe, expect, it } from "vitest";
import { defaultBackend, PATH_A, recordingC, recordingPath } from "./fakeBackend";
import { goToTab, openRecording, renderApp, screen, settle, waitFor, within } from "./ui";

const tab = (name: string) => screen.queryByRole("tab", { name });

describe("recording tab", () => {
  it("you can open earlier recordings while recording, and Stop opens the new one", async () => {
    const backend = defaultBackend();
    backend.nextRecording = recordingC();
    const user = await renderApp();

    await user.click(screen.getByRole("button", { name: "Start recording" }));
    // Starting it yourself shows the recording.
    expect(tab("Recording")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Stop recording" })).toBeInTheDocument();

    await goToTab(user, "Recordings");
    expect(screen.queryByRole("button", { name: "Start recording" })).not.toBeInTheDocument();
    await openRecording(user, /Alpha server/);
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeInTheDocument();

    await goToTab(user, "Recording");
    await user.click(screen.getByRole("button", { name: "Stop recording" }));

    await waitFor(() => expect(tab("Recording")).not.toBeInTheDocument());
    expect(tab("Recordings")).toHaveAttribute("aria-selected", "true");
    expect(backend.project(recordingPath(recordingC().session_id))).toBeDefined();
    // The finished recording is the one open now.
    expect(await screen.findByText(/Gamma server/)).toBeInTheDocument();
  });

  it("auto-record starts without switching tabs and keeps what you are reading open when it stops", async () => {
    const backend = defaultBackend();
    backend.settings.auto_record = true;
    backend.nextRecording = recordingC();
    let inCall = false;
    backend.handlers.get_channel_info_command = () =>
      inCall ? { channel_id: "c1", channel_name: "general", member_count: 2 } : null;
    const user = await renderApp();
    await openRecording(user, /Alpha server/);

    inCall = true;
    await waitFor(() => expect(tab("Recording")).toBeInTheDocument(), { timeout: 5000 });
    expect(tab("Recordings")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("button", { name: "Transcribe" })).toBeInTheDocument();

    // Leaving the call stops it.
    inCall = false;
    await waitFor(() => expect(tab("Recording")).not.toBeInTheDocument(), { timeout: 5000 });
    await settle(300);
    expect(backend.project(recordingPath(recordingC().session_id))).toBeDefined();
    const head = screen.getByText(/Alpha server/, { selector: ".session-title *" }).closest(".session-head") as HTMLElement;
    expect(within(head).getByText("Recording stopped and saved. It's in the recordings list.")).toBeInTheDocument();
    expect(backend.project(PATH_A)).toBeDefined();
  });
});
