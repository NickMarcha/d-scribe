// Updates: found while d-scribe is already running, installed from either window, never during a recording.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { defaultBackend } from "./fakeBackend";
import { act, openSettingsWindow, renderApp, screen, waitFor, within } from "./ui";

const UPDATE = { rid: 7, currentVersion: "0.1.21", version: "0.9.0", rawJson: {} };

function backendWithUpdate() {
  const backend = defaultBackend();
  backend.handlers["plugin:updater|check"] = () => UPDATE;
  backend.handlers["plugin:updater|download"] = () => 8;
  backend.handlers["plugin:updater|install"] = () => null;
  backend.handlers["restart_app"] = () => null;
  backend.handlers["updated_by_package_manager"] = () => false;
  return backend;
}

afterEach(() => {
  vi.useRealTimers();
  delete (window as any).__TAURI_INTERNALS__?.metadata;
});

describe("updates", () => {
  it("an update found from Settings shows in the toolbar too, and installs from Settings", async () => {
    const backend = backendWithUpdate();
    let released = false;
    backend.handlers["plugin:updater|check"] = () => (released ? UPDATE : null);
    const user = await renderApp();
    expect(screen.queryByText("Version 0.9.0 is available")).not.toBeInTheDocument();

    released = true;
    const settings = await openSettingsWindow(user);
    await user.click(settings.getByRole("button", { name: "About" }));
    await user.click(await settings.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByText("Version 0.9.0 is available")).toBeInTheDocument();

    await user.click(settings.getByRole("button", { name: "Install and restart" }));
    await waitFor(() => expect(backend.callsTo("plugin:updater|install")).toHaveLength(1));
    await waitFor(() => expect(backend.callsTo("restart_app")).toHaveLength(1));
  });

  it("a new version is found while d-scribe stays open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const backend = backendWithUpdate();
    backend.handlers["plugin:updater|check"] = () => null;
    await renderApp();
    backend.handlers["plugin:updater|check"] = () => UPDATE;
    await act(async () => {
      vi.advanceTimersByTime(6 * 60 * 60 * 1000);
    });
    expect(await screen.findByText("Version 0.9.0 is available")).toBeInTheDocument();
  });

  it("doesn't install during a recording, and can be tried again", async () => {
    const backend = backendWithUpdate();
    backend.inProgress = { startedBy: "auto", elapsedMs: 0, segments: [], live: { on: false, starting: false, waiting: 0, behindMs: 0, error: null } };
    const user = await renderApp();
    const button = await screen.findByRole("button", { name: "Install and restart" });
    await user.click(button);
    expect(await screen.findByText(/Stop the recording first/)).toBeInTheDocument();
    expect(backend.callsTo("plugin:updater|download")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Install and restart" })).toBeEnabled();
  });

  it("leaves the update to the package manager when that installed d-scribe", async () => {
    const backend = backendWithUpdate();
    backend.handlers["updated_by_package_manager"] = () => true;
    const user = await renderApp();
    expect(await screen.findByText("Version 0.9.0 is available.")).toBeInTheDocument();
    expect(screen.getByText("Update it with your package manager.")).toBeInTheDocument();
    const settings = await openSettingsWindow(user);
    await user.click(settings.getByRole("button", { name: "About" }));
    expect(await settings.findByText("Update it with your package manager.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install and restart" })).not.toBeInTheDocument();
  });

  it("the settings window asks the main window and shows its state", async () => {
    const backend = backendWithUpdate();
    vi.resetModules();
    mockWindows("settings");
    const { SettingsApp } = await import("../settings/SettingsApp");
    const user = userEvent.setup();
    render(<SettingsApp />);
    await user.click(await screen.findByRole("button", { name: "About" }));
    await screen.findByRole("button", { name: "Check for updates" });
    await act(async () => backend.emit("update-state", { phase: "idle", version: "0.9.0", percent: null, error: null }));
    await user.click(within(screen.getByRole("main")).getByRole("button", { name: "Install and restart" }));
    const asked = backend.callsTo("plugin:event|emit_to").filter((c) => c.args.event === "update-request").map((c) => c.args.payload);
    expect(asked).toEqual(["state", "install"]);
    expect(backend.callsTo("plugin:updater|check")).toHaveLength(0);
  });
});
