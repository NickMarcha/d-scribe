// WebKitGTK restarts its scroll animation on every wheel event, so a fast spin
// (an event every few ms) moves less than a slow one. On Linux we scroll
// ourselves: each step adds to where the element is already heading, and a short
// glide takes it there.

const LINE_PX = 40;
/** WebKitGTK reports 129 px per wheel step, which jumps too far. */
const STEP_SCALE = 0.6;
/** Share of the remaining distance covered each frame. */
const GLIDE = 0.3;

const targets = new Map<Element, number>();

function scrollable(el: Element, dy: number): boolean {
  const style = getComputedStyle(el);
  if (!/(auto|scroll|overlay)/.test(style.overflowY)) return false;
  if (el.scrollHeight <= el.clientHeight) return false;
  const top = targets.get(el) ?? el.scrollTop;
  return dy > 0 ? top + el.clientHeight < el.scrollHeight - 1 : top > 0;
}

function glide(el: Element) {
  const target = targets.get(el);
  if (target === undefined) return;
  const left = target - el.scrollTop;
  if (Math.abs(left) < 1) {
    el.scrollTop = target;
    targets.delete(el);
    return;
  }
  const before = el.scrollTop;
  el.scrollTop += left * GLIDE + Math.sign(left);
  // Stuck (something else holds the position): stop instead of looping.
  if (el.scrollTop === before) {
    targets.delete(el);
    return;
  }
  requestAnimationFrame(() => glide(el));
}

function onWheel(e: WheelEvent) {
  if (e.defaultPrevented || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? window.innerHeight : STEP_SCALE;
  const dy = e.deltaY * unit;
  if (dy === 0) return;
  let el: Element | null = e.target instanceof Element ? e.target : null;
  while (el && !scrollable(el, dy)) el = el.parentElement;
  if (!el) return;
  e.preventDefault();
  const box = el;
  const gliding = targets.has(box);
  const max = box.scrollHeight - box.clientHeight;
  const from = targets.get(box) ?? box.scrollTop;
  targets.set(box, Math.max(0, Math.min(max, from + dy)));
  if (!gliding) requestAnimationFrame(() => glide(box));
}

export function installWheelScroll() {
  if (!navigator.userAgent.includes("Linux")) return;
  window.addEventListener("wheel", onWheel, { passive: false });
}
