// Which calls Auto-record and Transcribe while recording apply to: a list per switch, edited in
// Settings and from shortcuts where the person or the call is. The backend matches them.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mockWindows } from "@tauri-apps/api/mocks";
import { defaultBackend, recordingC } from "./fakeBackend";
import { act, renderApp, screen, waitFor, within } from "./ui";

afterEach(() => {
  delete (window as any).__TAURI_INTERNALS__?.metadata;
});

async function renderSettingsWindow() {
  vi.resetModules();
  mockWindows("settings");
  const { SettingsApp } = await import("../settings/SettingsApp");
  const user = userEvent.setup();
  render(<SettingsApp />);
  await screen.findByRole("heading", { name: "Recording" });
  return user;
}

describe("rules", () => {
  it("Settings lists servers, channels and people from your recordings, and keeps the list", async () => {
    const backend = defaultBackend({ people: { u2: { username: "bob", global_name: "Bob" } } });
    const user = await renderSettingsWindow();
    expect(screen.getAllByText("No exceptions, so every call.")).toHaveLength(2);

    const add = screen.getByRole("combobox", { name: "Add to calls to record" });
    await waitFor(() => expect(within(add).getByRole("option", { name: "Bob" })).toBeInTheDocument());
    await user.selectOptions(add, within(add).getByRole("option", { name: "Bob" }));
    await user.selectOptions(add, within(add).getByRole("option", { name: "general (Alpha server)" }));
    await waitFor(() =>
      expect(backend.settings.auto_record_rules).toEqual({
        mode: "except",
        items: [
          { kind: "person", id: "u2", name: "Bob" },
          { kind: "channel", id: "c1", name: "general" },
        ],
      }),
    );
    const list = screen.getByRole("list", { name: "Calls to record" });
    expect(within(list).getByText("1:1 calls")).toBeInTheDocument();
    // Listed items aren't offered again.
    expect(within(add).queryByRole("option", { name: "Bob" })).toBeNull();

    await user.selectOptions(screen.getByRole("combobox", { name: "Calls to record" }), "Only these calls");
    await user.click(within(list).getByRole("button", { name: "Remove general" }));
    await waitFor(() =>
      expect(backend.settings.auto_record_rules).toEqual({ mode: "only", items: [{ kind: "person", id: "u2", name: "Bob" }] }),
    );
    // The other switch has its own list.
    expect(backend.settings.auto_transcribe_rules).toBeUndefined();
  });

  it("a person's tab puts their 1:1 calls on a list, worded for what it does", async () => {
    const backend = defaultBackend({ people: { u2: { username: "bob", global_name: "Bob" } } });
    const user = await renderApp();
    await user.click(screen.getByRole("button", { name: "People" }));
    await user.click(await screen.findByRole("button", { name: /^Bob/ }));

    await user.click(await screen.findByRole("button", { name: "Don't auto-record calls with Bob" }));
    await waitFor(() => expect(backend.settings.auto_record_rules).toEqual({ mode: "except", items: [{ kind: "person", id: "u2", name: "Bob" }] }));
    expect(screen.getByRole("button", { name: "Auto-record calls with Bob" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Don't transcribe calls with Bob while recording" })).toBeInTheDocument();
  });

  it("says when the list keeps auto-record out of the call you're in, and records it anyway", async () => {
    const backend = defaultBackend({ people: { u2: { username: "bob", alias: "Bobby" } } });
    backend.skipped = { item: { kind: "person", id: "u2", name: "bob" } };
    backend.nextRecording = recordingC();
    const user = await renderApp();
    expect(await screen.findByText(/your auto-record list leaves out calls with Bobby/)).toBeInTheDocument();

    act(() => backend.setSkipped({ item: null }));
    expect(await screen.findByText(/this call isn't on your auto-record list/)).toBeInTheDocument();
    act(() => backend.setSkipped(null));
    expect(await screen.findByRole("button", { name: "Start recording" })).toBeInTheDocument();

    act(() => backend.setSkipped({ item: { kind: "channel", id: "c3", name: "voice" } }));
    await user.click(await screen.findByRole("button", { name: "Record anyway" }));
    expect(await screen.findByTitle("Show the recording")).toBeInTheDocument();
    expect(screen.queryByText(/leaves out/)).toBeNull();
  });

  it("the recording in progress can keep its channel or server out of automatic recording", async () => {
    const backend = defaultBackend();
    backend.nextRecording = recordingC();
    const user = await renderApp();
    await user.click(screen.getByRole("button", { name: "Start recording" }));
    await user.click(await screen.findByRole("button", { name: "More" }));
    await user.click(screen.getByRole("button", { name: "Don't auto-record calls on Gamma server" }));
    await waitFor(() =>
      expect(backend.settings.auto_record_rules).toEqual({ mode: "except", items: [{ kind: "server", id: "g3", name: "Gamma server" }] }),
    );
  });
});
