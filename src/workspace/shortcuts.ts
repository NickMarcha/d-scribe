import { useEffect } from "react";
import {
  closeActiveTab,
  nextTab,
  reopenClosedTab,
  splitActive,
  tabAt,
  togglePanel,
  toggleSidebar,
} from "./store";
import * as player from "../player";
import { openSettings } from "../navigation";
import { openSearch } from "../search/store";

/**
 * The window's keyboard shortcuts. Each one also has a button or menu item; this only maps keys.
 * Undo and redo live in the transcript editor.
 */
export function useShortcuts() {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      const run = (fn: () => void) => {
        e.preventDefault();
        fn();
      };
      if (ctrl && key === "tab") return run(() => nextTab(e.shiftKey ? -1 : 1));
      if (ctrl && e.shiftKey && key === "t") return run(reopenClosedTab);
      if (ctrl && !e.shiftKey && !e.altKey && key === "w") return run(closeActiveTab);
      if (ctrl && !e.altKey && /^[1-9]$/.test(e.key)) return run(() => tabAt(Number(e.key) - 1));
      if (ctrl && e.key === "\\") return run(splitActive);
      if (ctrl && e.altKey && key === "b") return run(togglePanel);
      if (ctrl && !e.altKey && key === "b") return run(toggleSidebar);
      if (ctrl && e.key === ",") return run(() => openSettings());
      if (ctrl && e.shiftKey && key === "f") return run(() => openSearch());
      if (e.key === " " && !ctrl && !typing(e.target)) {
        const p = player.playerState();
        if (p.path) return run(() => (p.playing ? player.pause() : player.play()));
      }
      // With a recording loaded: arrows skip, Shift+< and Shift+> change speed.
      if (!ctrl && !e.altKey && !editing(e.target) && player.playerState().path) {
        if (e.key === "ArrowLeft") return run(() => player.skip(-5));
        if (e.key === "ArrowRight") return run(() => player.skip(5));
        if (e.key === "<") return run(() => player.stepRate(-1));
        if (e.key === ">") return run(() => player.stepRate(1));
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

/** Space in a text field, or on a button, is that element's own. */
function typing(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  const el = target;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(el.tagName) || el.getAttribute("role") === "tab";
}

/** Arrow keys in a field, a list, a tab bar or on a panel divider are that element's own; on a button they aren't. */
function editing(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  const el = target;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || ["tab", "separator"].includes(el.getAttribute("role") ?? "");
}
