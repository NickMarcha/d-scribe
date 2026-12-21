import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createStore } from "../store";
import { setStatus } from "../status";
import "./Menu.css";

type Open = { x: number; y: number; selection: string; content: ((close: () => void) => ReactNode) | null };

const menu = createStore<Open | null>(null);

function close() {
  menu.set(null);
}

/** The text selected on the page, if any. */
function selectedText() {
  return window.getSelection()?.toString().trim() ?? "";
}

/**
 * Opens our menu at the pointer instead of the browser's. `content` gets the same `close` as a
 * `Menu` panel, so the items of a "..." menu can be reused here. Selected text adds Copy on top.
 */
export function openContextMenu(e: MouseEvent, content: (close: () => void) => ReactNode) {
  e.preventDefault();
  e.stopPropagation();
  menu.set({ x: e.clientX, y: e.clientY, selection: selectedText(), content });
}

/** Text fields keep the system menu: it has paste and spelling suggestions. */
function isEditable(target: EventTarget | null) {
  const el = target instanceof Element ? target : null;
  return !!el?.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']");
}

/**
 * Renders the open context menu and replaces the browser's own menu (Back, Reload, Inspect)
 * everywhere but text fields: with text selected you get Copy, otherwise nothing.
 */
export function ContextMenuHost() {
  const open = menu.use();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useEffect(() => {
    const onMenu = (e: globalThis.MouseEvent) => {
      if (e.defaultPrevented || isEditable(e.target)) return;
      e.preventDefault();
      const selection = selectedText();
      menu.set(selection ? { x: e.clientX, y: e.clientY, selection, content: null } : null);
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: globalThis.MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", close);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", close);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [open]);

  // Keep the menu inside the window: flip it left or up when it would run off the edge.
  useLayoutEffect(() => {
    if (!open || !ref.current) return setPos(null);
    const { width, height } = ref.current.getBoundingClientRect();
    const left = open.x + width > window.innerWidth ? Math.max(0, open.x - width) : open.x;
    const top = open.y + height > window.innerHeight ? Math.max(0, open.y - height) : open.y;
    setPos({ left, top });
  }, [open]);

  if (!open) return null;
  const content = open.content?.(close);
  return (
    <div
      ref={ref}
      role="menu"
      className="menu-panel context-menu"
      style={{ left: pos?.left ?? open.x, top: pos?.top ?? open.y, visibility: pos ? "visible" : "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {open.selection && (
        <button
          type="button"
          onClick={() => {
            close();
            copyText(open.selection);
          }}
        >
          Copy
        </button>
      )}
      {open.selection && content && <div className="menu-separator" />}
      {content}
    </div>
  );
}

/** Copies text and says so in the status line. */
export function copyText(text: string, what = "Copied") {
  navigator.clipboard.writeText(text).then(
    () => setStatus(what),
    (err) => setStatus(`Could not copy: ${err}`),
  );
}
