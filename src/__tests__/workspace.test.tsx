// The window: recordings open in tabs, tabs split into panes, the layout comes back after a
// restart, and the top bar holds the global switches.

import { describe, expect, it } from "vitest";
import { cleanup } from "@testing-library/react";
import { baseSettings, defaultBackend, recordingA } from "./fakeBackend";
import { openRecording, openSettingsSection, renderApp, screen, settle, showTranscriptTab, waitFor, within } from "./ui";

const tabs = () => screen.queryAllByRole("tab").map((t) => t.getAttribute("aria-label"));
const selected = () => screen.queryAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true")?.getAttribute("aria-label");
const sidebar = () => screen.getByRole("complementary", { name: "Recordings" });
const row = (name: RegExp) =>
  within(sidebar())
    .getAllByRole("button", { name })
    .find((b) => !b.getAttribute("aria-label")?.startsWith("Options for"))!;

describe("tabs", () => {
  it("each recording opens once; clicking an open one focuses its tab", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await openRecording(user, /Beta server/);
    expect(tabs()).toEqual(["Alpha server / general", "Beta server / lounge"]);
    expect(selected()).toBe("Beta server / lounge");

    await user.click(row(/Alpha server/));
    expect(tabs()).toHaveLength(2);
    expect(selected()).toBe("Alpha server / general");
  });

  it("Ctrl+click opens in the background", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await user.keyboard("{Control>}");
    await user.click(row(/Beta server/));
    await user.keyboard("{/Control}");
    await waitFor(() => expect(tabs()).toHaveLength(2));
    expect(selected()).toBe("Alpha server / general");
  });

  it("Ctrl+W closes the tab and Ctrl+Shift+T brings it back", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await user.keyboard("{Control>}w{/Control}");
    await waitFor(() => expect(tabs()).toHaveLength(0));
    expect(screen.getByText("Open a recording from the list, or start recording.")).toBeInTheDocument();
    await user.keyboard("{Control>}{Shift>}t{/Shift}{/Control}");
    await waitFor(() => expect(tabs()).toEqual(["Alpha server / general"]));
  });

  it("a recording moved to the side gets its own pane", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await openRecording(user, /Beta server/);
    await user.click(screen.getByRole("button", { name: "More" }));
    await user.click(screen.getByRole("button", { name: "Move to the side" }));
    await waitFor(() => expect(screen.getAllByRole("tablist")).toHaveLength(2));
    expect(within(screen.getAllByRole("tablist")[1]).getByRole("tab", { name: "Beta server / lounge" })).toBeInTheDocument();
  });

  it("open tabs come back after a restart", async () => {
    const backend = defaultBackend();
    let user = await renderApp();
    await openRecording(user, /Alpha server/);
    await openRecording(user, /Beta server/);
    await settle(700);
    expect(backend.settings.workspace).toBeDefined();

    cleanup();
    user = await renderApp();
    await waitFor(() => expect(tabs()).toEqual(["Alpha server / general", "Beta server / lounge"]));
    expect(selected()).toBe("Beta server / lounge");
    expect(await screen.findByRole("button", { name: "Transcribe" })).toBeInTheDocument();
  });

  it("stats and AI sit in the panel for the active recording", async () => {
    defaultBackend();
    const user = await renderApp();
    expect(screen.queryByRole("complementary", { name: "Details" })).toBeNull();
    await openRecording(user, /Alpha server/);
    const panel = screen.getByRole("complementary", { name: "Details" });
    await showTranscriptTab(user, "AI");
    expect(within(panel).getByRole("button", { name: "AI" })).toHaveClass("active");
  });
});

describe("top bar switches", () => {
  it("Auto-transcribe is the same setting as in Settings", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    const toggle = screen.getByRole("switch", { name: "Auto-transcribe" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    await waitFor(() => expect(backend.settings.transcribe_while_recording).toBe(true));

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await openSettingsSection(user, "▶ Recording", "Record automatically");
    expect(await screen.findByRole("checkbox", { name: "Transcribe while recording" })).toBeChecked();
  });

  it("show the settings saved before startup", async () => {
    defaultBackend({ settings: baseSettings({ auto_record: true, transcribe_while_recording: true }) });
    await renderApp();
    expect(screen.getByRole("switch", { name: "Auto-record" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Auto-transcribe" })).toBeChecked();
  });
});

describe("reader views", () => {
  it("Each turn shows a time per turn; Grouped joins a speaker's turns", async () => {
    const { PATH_A } = await import("./fakeBackend");
    const backend = defaultBackend({
      projects: {
        [PATH_A]: recordingA({
          segments: [
            { start_ms: 0, end_ms: 5000, user_id: "u1", speaker_name: "Alice" },
            { start_ms: 6000, end_ms: 10000, user_id: "u1", speaker_name: "Alice" },
            { start_ms: 30000, end_ms: 35000, user_id: "u1", speaker_name: "Alice" },
          ],
          transcript_texts: ["Hello.", "Still me.", "Later on."],
        }),
      },
    });
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    for (const time of ["0:00", "0:06", "0:30"]) expect(screen.getByText(time)).toBeInTheDocument();

    await user.selectOptions(screen.getByRole("combobox", { name: "Show" }), "Grouped");
    await waitFor(() => expect(backend.settings.reader_layout).toBe("grouped"));
    expect(screen.getByText("0:00")).toBeInTheDocument();
    expect(screen.queryByText("0:06")).toBeNull();
    expect(screen.queryByText("0:30")).toBeNull();
  });
});
