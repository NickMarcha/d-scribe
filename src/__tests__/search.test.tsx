// Search across every transcript, in its own tab.

import { describe, expect, it } from "vitest";
import { defaultBackend } from "./fakeBackend";
import { renderApp, screen, typeInto, waitFor, within } from "./ui";

const searchBox = () => screen.getByRole("searchbox", { name: "Search every transcript" });
const sidebar = () => screen.getByRole("complementary", { name: "Recordings" });

describe("search tab", () => {
  it("Ctrl+Shift+F opens it, and lines with all the words show under their recording", async () => {
    defaultBackend();
    const user = await renderApp();
    await user.keyboard("{Control>}{Shift>}f{/Shift}{/Control}");
    expect(await screen.findByRole("tab", { name: "Search" })).toBeInTheDocument();

    await typeInto(user, searchBox(), "before said");
    expect(await screen.findByText("2 lines in 1 recording")).toBeInTheDocument();
    const hit = screen.getByRole("region", { name: "Beta server / lounge" });
    expect(within(hit).getByText("Dan")).toBeInTheDocument();
    await typeInto(user, searchBox(), "dan before");
    expect(await screen.findByText("1 line in 1 recording")).toBeInTheDocument();
    await typeInto(user, searchBox(), "nobody says this");
    expect(await screen.findByText("Nothing found.")).toBeInTheDocument();
  });

  it("a name finds the calls that person was in", async () => {
    defaultBackend();
    const user = await renderApp();
    await user.click(within(sidebar()).getByRole("button", { name: "Search" }));
    await typeInto(user, searchBox(), "bob");
    const hit = await screen.findByRole("region", { name: "Alpha server / general" });
    expect(within(hit).getByText("With Bob")).toBeInTheDocument();
  });

  it("clicking a line opens the recording with the words found at that line", async () => {
    defaultBackend();
    const user = await renderApp();
    await user.keyboard("{Control>}{Shift>}f{/Shift}{/Control}");
    await typeInto(user, await screen.findByRole("searchbox", { name: "Search every transcript" }), "said before");
    const hit = await screen.findByRole("region", { name: "Beta server / lounge" });
    await user.click(within(hit).getAllByRole("button").find((b) => b.textContent?.includes("Dan said"))!);

    await waitFor(() => expect(screen.getByRole("tab", { name: "Beta server / lounge" })).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByRole("searchbox", { name: "Search this transcript" })).toHaveValue("said before");
    expect(await screen.findByText("2 of 2")).toBeInTheDocument();
  });

  it("the sidebar search offers to look in the transcripts", async () => {
    defaultBackend();
    const user = await renderApp();
    await typeInto(user, within(sidebar()).getByRole("searchbox", { name: "Search recordings" }), "carol");
    await user.click(within(sidebar()).getByRole("button", { name: 'Search transcripts for "carol"' }));
    expect(searchBox()).toHaveValue("carol");
    expect(await screen.findByText("1 line in 1 recording")).toBeInTheDocument();
  });
});
