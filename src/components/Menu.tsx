import { useEffect, useRef, useState, type ReactNode } from "react";
import "./Menu.css";

/** A button that opens a small panel below it. Closes on outside click or Escape. */
export function Menu({
  label,
  title,
  ariaLabel,
  align = "right",
  up = false,
  active = false,
  children,
}: {
  label: ReactNode;
  title?: string;
  /** Accessible name, when the label alone doesn't say what the menu is for. */
  ariaLabel?: string;
  align?: "left" | "right";
  /** Open above the button, for menus at the bottom of the window. */
  up?: boolean;
  /** Show the button as on while closed too (a filter is set). */
  active?: boolean;
  /** Content of the panel. Call `close` after an action to hide it. */
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="menu" ref={ref}>
      <button type="button" className={open || active ? "active" : ""} onClick={() => setOpen(!open)} title={title} aria-label={ariaLabel} aria-expanded={open}>
        {label}
      </button>
      {open && <div className={`menu-panel menu-panel--${align}${up ? " menu-panel--up" : ""}`}>{children(() => setOpen(false))}</div>}
    </div>
  );
}
