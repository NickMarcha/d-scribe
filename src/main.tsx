import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { SettingsApp } from "./settings/SettingsApp";
import { windowLabel } from "./windowLabel";
import { installWheelScroll } from "./wheelScroll";
import { getCurrentWindow } from "@tauri-apps/api/window";

installWheelScroll();

// The window's edge (App.css) goes away while it's maximized.
const win = getCurrentWindow();
const markMaximized = async () => document.documentElement.toggleAttribute("data-maximized", await win.isMaximized());
markMaximized();
win.onResized(markMaximized);

// Both windows load this bundle; the settings window renders only its own screen.
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>{windowLabel() === "settings" ? <SettingsApp /> : <App />}</React.StrictMode>,
);
