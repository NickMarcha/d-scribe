// The player in the bottom bar: speed, skipping and volume.

import { describe, expect, it } from "vitest";
import { defaultBackend } from "./fakeBackend";
import { act, openRecording, renderApp, screen, waitFor } from "./ui";

/** jsdom lays everything out at zero size, so any click also lands on a panel divider and focuses it. */
function leaveDivider() {
  (document.activeElement as HTMLElement | null)?.blur();
}

describe("player", () => {
  it("speed is kept, and Shift+> and Shift+< step through the speeds", async () => {
    const backend = defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    const speed = screen.getByRole("combobox", { name: "Speed" });
    await user.selectOptions(speed, "2x");
    await waitFor(() => expect(backend.settings.playback_rate).toBe(2));

    // The keys belong to the speed box while it has focus.
    act(() => speed.blur());
    await user.keyboard(">");
    expect(speed).toHaveValue("2.5");
    await user.keyboard("<<");
    expect(speed).toHaveValue("1.75");
  });

  it("mute silences without losing the volume", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    const volume = screen.getByRole("slider", { name: "Volume" });
    expect(volume).toHaveValue("1");
    await user.click(screen.getByRole("button", { name: "Mute" }));
    expect(volume).toHaveValue("0");
    await user.click(screen.getByRole("button", { name: "Unmute" }));
    expect(volume).toHaveValue("1");
  });

  it("the arrow keys and skip buttons move the position", async () => {
    defaultBackend();
    const user = await renderApp();
    await openRecording(user, /Alpha server/);
    leaveDivider();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByText(/^0:10 \//)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ahead 10 seconds" }));
    expect(screen.getByText(/^0:20 \//)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back 10 seconds" }));
    leaveDivider();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByText(/^0:05 \//)).toBeInTheDocument();
  });
});
