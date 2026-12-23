// Settings in its own window. Both windows share settings.json through the store's change event,
// and downloads asked for in the settings window run in the main window.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { baseSettings, defaultBackend } from "./fakeBackend";
import { act, openRecording, renderApp, screen, waitFor, within } from "./ui";

/** Renders only the settings window, as its own webview would. */
async function renderSettingsWindow() {
  vi.resetModules();
  mockWindows("settings");
  const { SettingsApp } = await import("../settings/SettingsApp");
  const user = userEvent.setup();
  render(<SettingsApp />);
  await screen.findByRole("heading", { name: "Recording" });
  return user;
}

afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__?.metadata;
});

describe("settings window", () => {
  it("the Settings button opens the settings window", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await waitFor(() => expect(backend.callsTo("open_settings_window").map((c) => c.args)).toEqual([{ section: null }]));
    expect(screen.queryByRole("tab", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("a change made in the settings window reaches the main window", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await openRecording(user, "Alpha server");
    const autoRecord = screen.getByRole("switch", { name: "Auto-record" });
    expect(autoRecord).not.toBeChecked();

    await act(async () => backend.setFromOtherWindow("auto_record", true));
    expect(autoRecord).toBeChecked();

    await act(async () => backend.setFromOtherWindow("reader_layout", "grouped"));
    expect(screen.getByRole("combobox", { name: "Show" })).toHaveValue("grouped");
  });

  it("a change made in the main window reaches the settings window", async () => {
    const backend = defaultBackend();
    await renderSettingsWindow();
    expect(screen.getByRole("switch", { name: "Record automatically" })).not.toBeChecked();
    await act(async () => backend.setFromOtherWindow("auto_record", true));
    expect(screen.getByRole("switch", { name: "Record automatically" })).toBeChecked();
  });

  it("the microphone test shows the level while it listens, then says whether it heard you", async () => {
    const backend = defaultBackend();
    let hear = (_: number) => {};
    const results: ((level: number) => void)[] = [];
    backend.handlers.measure_audio_level_command = (args) => {
      hear = (level) => args.onLevel.onmessage(level);
      return new Promise<number>((resolve) => results.push(resolve));
    };
    const user = await renderSettingsWindow();
    await user.click(screen.getByRole("button", { name: "Audio" }));
    await user.click((await screen.findAllByRole("button", { name: "Test" }))[0]);
    expect(await screen.findByText("Say something")).toBeInTheDocument();
    await act(async () => hear(0.1));
    expect(document.querySelector<HTMLElement>(".level-fill")!.style.width).toBe("67%");
    await act(async () => results[0](0.1));
    expect(await screen.findByText("Works, d-scribe can hear you.")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Test again" }));
    await act(async () => results[1](0));
    expect(await screen.findByText(/Heard nothing. Check that this is the right microphone/)).toBeInTheDocument();
  });

  it("leaving out your microphone while muted is on by default and can be turned off", async () => {
    const backend = defaultBackend();
    const user = await renderSettingsWindow();
    const toggle = screen.getByRole("switch", { name: /record my microphone while I.m muted/ });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await waitFor(() => expect(backend.settings.silence_mic_when_muted).toBe(false));
  });

  it("typing quickly keeps every character", async () => {
    const backend = defaultBackend();
    const user = await renderSettingsWindow();
    await user.click(screen.getByRole("button", { name: "Discord" }));
    const field = screen.getByRole("textbox", { name: "Client ID (optional)" });
    await user.type(field, "1234567890");
    expect(field).toHaveValue("1234567890");
    await waitFor(() => expect(backend.settings.client_id).toBe("1234567890"));
  });

  it("opens at the page it was asked for", async () => {
    defaultBackend();
    window.history.replaceState(null, "", "/?section=languages");
    try {
      await renderSettingsWindowAt("Languages");
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("asks the main window to download, and shows its progress", async () => {
    const backend = defaultBackend({
      settings: baseSettings({ model_registry: [{ id: "medium.en", type: "integrated" }, { id: "large-v3", type: "integrated" }] }),
    });
    const user = await renderSettingsWindow();
    await user.click(screen.getByRole("button", { name: "Models" }));
    const row = await screen.findByText("Not installed");
    await user.click(within(row.parentElement!).getByRole("button", { name: /^Download \(/ }));

    await waitFor(() =>
      expect(backend.calls.filter((c) => c.cmd === "plugin:event|emit_to").map((c) => c.args.event)).toContain("run-download"),
    );
    // The settings window downloads nothing itself.
    expect(backend.callsTo("download_model_command")).toEqual([]);

    // The main window reports the task; the button shows it.
    await act(async () =>
      backend.emit("jobs-state", {
        tasks: [{ id: "model:large-v3", label: "Downloading large-v3", done: 1, total: 10, unit: "bytes" }],
        errors: {},
      }),
    );
    expect(screen.getByRole("button", { name: "Downloading..." })).toBeDisabled();
  });

  it("the main window runs a download the settings window asked for", async () => {
    const backend = defaultBackend();
    await renderApp();
    await act(async () => backend.emit("run-download", { kind: "model", name: "large-v3" }));
    await waitFor(() => expect(backend.pendingCalls("download_model_command").map((c) => c.args)).toEqual([{ modelName: "large-v3" }]));
    // Its progress shows in the main window's task bar too.
    expect(await screen.findByText(/Downloading large-v3/)).toBeInTheDocument();
  });
});

async function renderSettingsWindowAt(page: string) {
  vi.resetModules();
  mockWindows("settings");
  const { SettingsApp } = await import("../settings/SettingsApp");
  render(<SettingsApp />);
  expect(await screen.findByRole("heading", { name: page })).toBeInTheDocument();
}

