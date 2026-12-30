// The website's demo: the app itself (src/) on a sample backend. The Settings window is a second
// copy of this page in a frame over the first, sharing the first one's backend.
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { DemoBackend } from "./backend";
import { SPRINT } from "./calls";
import "./demo.css";

type DemoWindow = Window & { demo?: DemoBackend; __MEDIA_URL__?: string };

async function start() {
  const parent = window.parent as DemoWindow;
  if (new URLSearchParams(location.search).get("window") === "settings") {
    mockWindows("settings");
    parent.demo!.attachSettings(window, mockIPC);
    await import("../src/main");
    return;
  }
  mockWindows("main");
  const demo = new DemoBackend().install();
  (window as DemoWindow).demo = demo;
  (window as DemoWindow).__MEDIA_URL__ = "audio/";
  demo.run();
  await import("../src/main");
  // Start with a call open, once the workspace has loaded.
  const { getWorkspace, openTab } = await import("../src/workspace/store");
  while (!getWorkspace().layout || !document.querySelector(".shell-main > *")) await new Promise((r) => setTimeout(r, 30));
  openTab({ kind: "recording", path: SPRINT });
}

start();
