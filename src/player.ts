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
  /** Overall volume, times each track's own. */
  volume: number;
  muted: boolean;
  /** Playback speed, 1 = as recorded. */
  rate: number;
}

/** The speeds offered, slowest first. */
export const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];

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
  volume: 1,
  muted: false,
  rate: 1,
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

/** On Linux the backend serves the audio itself (`media.rs`). */
function mediaSrc(path: string) {
  const url = (window as { __MEDIA_URL__?: string }).__MEDIA_URL__;
  return url ? url + encodeURIComponent(path) : convertFileSrc(path);
}

function setSource(a: HTMLAudioElement, path: string | null) {
  if (a.dataset.path === (path ?? "")) return;
  a.dataset.path = path ?? "";
  if (path) a.src = mediaSrc(path);
  else a.removeAttribute("src");
}

let settingsLoaded = false;

/** Reads the kept mode, speed and volume once. */
function loadSettings() {
  if (settingsLoaded) return;
  settingsLoaded = true;
  getSetting<string>("playback_mode").then((m) => {
    if (m === "remote" || m === "local" || m === "both") player.set((s) => ({ ...s, mode: m }));
  });
  getSetting<number>("playback_rate").then((r) => {
    if (typeof r === "number" && RATES.includes(r)) player.set((s) => ({ ...s, rate: r }));
    applyLevels();
  });
  getSetting<number>("playback_volume").then((v) => {
    if (typeof v === "number" && v >= 0 && v <= 1) player.set((s) => ({ ...s, volume: v }));
    applyLevels();
  });
}

/** Puts the current volumes and speed on both tracks. */
function applyLevels() {
  if (!elements) return;
  const s = player.get();
  const overall = s.muted ? 0 : s.volume;
  elements.remote.volume = s.remoteVolume * overall;
  elements.local.volume = s.localVolume * overall;
  for (const a of [elements.remote, elements.local]) {
    a.playbackRate = s.rate;
    a.preservesPitch = true;
  }
}

/** Loads a recording's audio (so the slider knows its length). Stops another one playing. */
export function load(path: string, files: Files) {
  loadSettings();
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
  const tracks: [HTMLAudioElement, string | null][] =
    s.mode === "both"
      ? [[remote, s.files.loopback], [local, s.files.microphone]]
      : s.mode === "remote"
        ? [[remote, s.files.loopback]]
        : [[local, s.files.microphone]];
  const playable = tracks.filter(([, path]) => path);
  if (playable.length === 0) return;
  applyLevels();
  for (const [a] of playable) {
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

/** Moves `delta` seconds back (negative) or ahead, within the recording. */
export function skip(delta: number) {
  const s = player.get();
  if (!s.path) return;
  const end = s.duration || Infinity;
  seek(Math.max(0, Math.min(end, s.time + delta)));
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
  applyLevels();
}

/** The overall volume, 0 to 1. Moving it also unmutes. */
export function setMasterVolume(volume: number) {
  player.set((s) => ({ ...s, volume, muted: false }));
  applyLevels();
  setSetting("playback_volume", volume).catch(() => {});
}

export function toggleMute() {
  player.set((s) => ({ ...s, muted: !s.muted }));
  applyLevels();
}

export function setRate(rate: number) {
  player.set((s) => ({ ...s, rate }));
  applyLevels();
  setSetting("playback_rate", rate).catch(() => {});
}

/** One step faster (1) or slower (-1) in `RATES`. */
export function stepRate(direction: 1 | -1) {
  const i = RATES.indexOf(player.get().rate);
  const next = RATES[Math.max(0, Math.min(RATES.length - 1, (i < 0 ? RATES.indexOf(1) : i) + direction))];
  setRate(next);
}

export const isPlaying = () => player.get().playing;
export const loadedPath = () => player.get().path;
/** The player state now, outside React. */
export const playerState = () => player.get();
