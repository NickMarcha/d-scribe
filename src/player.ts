import { convertFileSrc } from "@tauri-apps/api/core";
import { createStore } from "./store";
import { getSetting, setSetting } from "./settingsStore";

/**
 * The one player in the app: two audio objects (others and you) owned here, not by a component,
 * so playback doesn't depend on which screen is mounted. Loading another recording stops the
 * one playing.
 */
export type PlaybackMode = "remote" | "local" | "both";

interface Files {
  loopback: string | null;
  microphone: string | null;
}

export interface PlayerState {
  /** The recording loaded. */
  path: string | null;
  files: Files;
  playing: boolean;
  time: number;
  duration: number;
  /** Played or seeked since it was loaded, so the transcript can mark the current line. */
  touched: boolean;
  mode: PlaybackMode;
  remoteVolume: number;
  localVolume: number;
}

const player = createStore<PlayerState>({
  path: null,
  files: { loopback: null, microphone: null },
  playing: false,
  time: 0,
  duration: 0,
  touched: false,
  mode: "both",
  remoteVolume: 1,
  localVolume: 1,
});
export const usePlayer = player.use;

let elements: { remote: HTMLAudioElement; local: HTMLAudioElement } | null = null;

function audio() {
  if (elements) return elements;
  const make = () => {
    const a = new Audio();
    a.preload = "metadata";
    a.addEventListener("timeupdate", () => onTime(a));
    a.addEventListener("loadedmetadata", () => onTime(a));
    a.addEventListener("ended", () => (player.get().mode === "both" ? pause() : player.set((s) => ({ ...s, playing: false }))));
    return a;
  };
  elements = { remote: make(), local: make() };
  return elements;
}

/** Time comes from the track you hear: yours in "local" mode, else the others'. */
function onTime(a: HTMLAudioElement) {
  const s = player.get();
  const main = s.mode === "local" ? audio().local : audio().remote;
  if (a !== main) return;
  player.set({ ...s, time: a.currentTime, duration: Number.isFinite(a.duration) ? a.duration : s.duration });
}

function setSource(a: HTMLAudioElement, path: string | null) {
  if (a.dataset.path === (path ?? "")) return;
  a.dataset.path = path ?? "";
  if (path) a.src = convertFileSrc(path);
  else a.removeAttribute("src");
}

let modeLoaded = false;

/** Loads a recording's audio (so the slider knows its length). Stops another one playing. */
export function load(path: string, files: Files) {
  if (!modeLoaded) {
    modeLoaded = true;
    getSetting<string>("playback_mode").then((m) => {
      if (m === "remote" || m === "local" || m === "both") player.set((s) => ({ ...s, mode: m }));
    });
  }
  const s = player.get();
  if (s.path === path) return;
  pause();
  const { remote, local } = audio();
  setSource(remote, files.loopback);
  setSource(local, files.microphone);
  player.set({ ...player.get(), path, files, playing: false, time: 0, duration: 0, touched: false });
}

/** Stops and forgets `path` if it is loaded. */
export function unload(path: string) {
  if (player.get().path !== path) return;
  pause();
  const { remote, local } = audio();
  setSource(remote, null);
  setSource(local, null);
  player.set({ ...player.get(), path: null, files: { loopback: null, microphone: null }, time: 0, duration: 0, touched: false });
}

export function play() {
  const s = player.get();
  const { remote, local } = audio();
  const tracks: [HTMLAudioElement, string | null, number][] =
    s.mode === "both"
      ? [[remote, s.files.loopback, s.remoteVolume], [local, s.files.microphone, s.localVolume]]
      : s.mode === "remote"
        ? [[remote, s.files.loopback, s.remoteVolume]]
        : [[local, s.files.microphone, s.localVolume]];
  const playable = tracks.filter(([, path]) => path);
  if (playable.length === 0) return;
  for (const [a, , volume] of playable) {
    a.volume = volume;
    a.play()?.catch(() => player.set((st) => ({ ...st, playing: false })));
  }
  player.set({ ...player.get(), playing: true, touched: true });
}

export function pause() {
  if (!elements) return;
  elements.remote.pause();
  elements.local.pause();
  player.set((s) => ({ ...s, playing: false }));
}

/** Moves both tracks to `seconds`. */
export function seek(seconds: number) {
  const s = player.get();
  const { remote, local } = audio();
  if (s.files.loopback) remote.currentTime = seconds;
  if (s.files.microphone) local.currentTime = seconds;
  player.set({ ...player.get(), time: seconds, touched: true });
}

export function setMode(mode: PlaybackMode) {
  const s = player.get();
  if (mode === s.mode) return;
  const wasPlaying = s.playing;
  if (wasPlaying) pause();
  player.set((st) => ({ ...st, mode }));
  setSetting("playback_mode", mode).catch(() => {});
  if (wasPlaying) requestAnimationFrame(play);
}

export function setVolume(track: "remote" | "local", volume: number) {
  player.set((s) => (track === "remote" ? { ...s, remoteVolume: volume } : { ...s, localVolume: volume }));
  const s = player.get();
  if (!s.playing || !elements) return;
  if (track === "remote" && s.mode !== "local") elements.remote.volume = volume;
  if (track === "local" && s.mode !== "remote") elements.local.volume = volume;
}

export const isPlaying = () => player.get().playing;
export const loadedPath = () => player.get().path;
/** The player state now, outside React. */
export const playerState = () => player.get();
