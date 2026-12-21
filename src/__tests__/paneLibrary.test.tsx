// The pane library's Workspace, checked in jsdom before the app depends on it (docs/design.md,
// "Spike before committing"): roles, split, close, model round trip, unmounting hidden tabs.

import { useEffect } from "react";
import { describe, expect, it } from "vitest";
import { render, screen, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Workspace, useWorkspaceRef, type WorkspaceImperativeHandle, type WorkspaceModelInput } from "react-resizable-panels";

const MODEL: WorkspaceModelInput<{ text: string }> = {
  version: 1,
  root: {
    type: "tabset",
    tabs: [
      { id: "one", title: "One", data: { text: "first body" } },
      { id: "two", title: "Two", data: { text: "second body" } },
    ],
  },
};

const mounts: string[] = [];
function Body({ id, text }: { id: string; text: string }) {
  useEffect(() => {
    mounts.push(id);
  }, [id]);
  return <p>{text}</p>;
}

function renderWorkspace() {
  let handle: WorkspaceImperativeHandle<{ text: string }> | null = null;
  function Harness() {
    const ref = useWorkspaceRef<{ text: string }>();
    useEffect(() => {
      handle = ref.current;
    });
    return (
      <Workspace
        workspaceRef={ref}
        defaultModel={MODEL}
        hiddenTabBehavior="unmount"
        renderTab={(tab, props) => (
          <button type="button" {...props}>
            {tab.title}
          </button>
        )}
        renderTabContent={(tab) => <Body id={tab.id} text={tab.data.text} />}
      />
    );
  }
  render(<Harness />);
  return () => handle!;
}

describe("pane library spike", () => {
  it("1. tabs and panels have roles", () => {
    renderWorkspace();
    expect(screen.getByRole("tab", { name: "One" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Two" })).toBeInTheDocument();
    expect(screen.getByRole("tabpanel")).toHaveTextContent("first body");
  });

  it("2. moving a tab to an edge splits; closing its only tab removes the split", () => {
    const ws = renderWorkspace();
    const tabsetId = ws().getModel().root.id;
    act(() => ws().moveTab("two", { region: "right", tabsetId }));
    expect(ws().getModel().root.type).toBe("split");
    expect(screen.getAllByRole("tablist")).toHaveLength(2);
    act(() => ws().closeTab("two"));
    expect(ws().getModel().root.type).toBe("tabset");
    expect(screen.getAllByRole("tablist")).toHaveLength(1);
  });

  it("3. the model round-trips", () => {
    const ws = renderWorkspace();
    const tabsetId = ws().getModel().root.id;
    act(() => ws().moveTab("two", { region: "bottom", tabsetId }));
    const saved = JSON.parse(JSON.stringify(ws().getModel()));
    act(() => ws().setModel(MODEL));
    expect(ws().getModel().root.type).toBe("tabset");
    act(() => ws().setModel(saved));
    expect(ws().getModel()).toEqual(saved);
  });

  it("4. hidden content unmounts and mounts again on select", async () => {
    mounts.length = 0;
    const user = userEvent.setup();
    renderWorkspace();
    expect(screen.queryByText("second body")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "Two" }));
    expect(screen.getByText("second body")).toBeVisible();
    expect(screen.queryByText("first body")).toBeNull();
    await user.click(screen.getByRole("tab", { name: "One" }));
    expect(mounts.filter((m) => m === "one")).toHaveLength(2);
  });

  it("5. our own shortcuts drive it through the handle", async () => {
    const user = userEvent.setup();
    const ws = renderWorkspace();
    function onKey(e: KeyboardEvent) {
      if (e.ctrlKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        const set = ws().getModel().root;
        if (set.type === "tabset") ws().closeTab(set.selectedId ?? set.tabs[0].id);
      }
    }
    window.addEventListener("keydown", onKey);
    try {
      await user.keyboard("{Control>}w{/Control}");
      expect(screen.queryByRole("tab", { name: "One" })).toBeNull();
      expect(within(screen.getByRole("tablist")).getByRole("tab", { name: "Two" })).toHaveAttribute("aria-selected", "true");
    } finally {
      window.removeEventListener("keydown", onKey);
    }
  });
});
