// Right-click menus: our own menu in place of the browser's, on rows, tabs and transcript lines.

import { describe, expect, it } from "vitest";
import { fireEvent } from "@testing-library/react";
import { defaultBackend } from "./fakeBackend";
import { openRecording, renderApp, screen, waitFor, within } from "./ui";

const tabs = () => screen.queryAllByRole("tab").map((t) => t.getAttribute("aria-label"));
const sidebar = () => screen.getByRole("complementary", { name: "Recordings" });
const row = (name: RegExp) =>
  within(sidebar())
    .getAllByRole("button", { name })
    .find((b) => !b.getAttribute("aria-label")?.startsWith("Options for"))!;
const menu = () => screen.getByRole("menu");

describe("right-click menus", () => {
  it("a recording in the list opens to the side from its menu", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    fireEvent.contextMenu(row(/Beta server/));
    await user.click(within(menu()).getByRole("button", { name: "Open to the side" }));
    await waitFor(() => expect(screen.getAllByRole("tablist")).toHaveLength(2));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("a tab closes the others in its pane", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    await openRecording(user, /Beta server/);
    fireEvent.contextMenu(screen.getByRole("tab", { name: "Beta server / lounge" }));
    await user.click(within(menu()).getByRole("button", { name: "Close other tabs" }));
    await waitFor(() => expect(tabs()).toEqual(["Beta server / lounge"]));
  });

  it("a transcript line copies its text, or with name and time", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Beta server/);
    fireEvent.contextMenu(await screen.findByText(/Dan said this before\./));
    await user.click(within(menu()).getByRole("button", { name: "Copy text" }));
    expect(await navigator.clipboard.readText()).toBe("Dan said this before.");

    fireEvent.contextMenu(screen.getByText(/Dan said this before\./));
    await user.click(within(menu()).getByRole("button", { name: "Copy with name and time" }));
    expect(await navigator.clipboard.readText()).toBe("[0:05] Dan: Dan said this before.");
  });

  it("Escape closes the menu, and empty space gets no menu at all", async () => {
    defaultBackend();
    await renderApp();
    fireEvent.contextMenu(row(/Beta server/));
    expect(menu()).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
