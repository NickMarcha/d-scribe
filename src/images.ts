import { useEffect, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { appDataDir } from "@tauri-apps/api/path";
import { createStore } from "./store";
import { getPeople } from "./people";
import type { NameSource } from "./people";

// Profile pictures and server icons, downloaded by the backend (`images.rs`) into
// `cache/` in the app data folder. A missing file shows initials instead.

let dataDir: Promise<string> | null = null;
const dir = () => (dataDir ??= appDataDir().catch(() => ""));

/** Bumped when the backend has downloaded a picture, so images that failed try again. */
const version = createStore(0);

export function listenForImages() {
  const off = listen("images-changed", () => version.set((v) => v + 1));
  return () => {
    off.then((fn) => fn());
  };
}

/** Resolves a path under `cache/` to a URL the window can load, once the data folder is known. */
function useCacheUrl(relative: string | null) {
  const [base, setBase] = useState<string | null>(null);
  const v = version.use();
  useEffect(() => {
    let live = true;
    dir().then((d) => live && setBase(d));
    return () => {
      live = false;
    };
  }, []);
  if (!relative || !base) return null;
  return `${convertFileSrc(`${base.replace(/[\\/]+$/, "")}/cache/${relative}`)}?v=${v}`;
}

const safe = (s: string | null | undefined) => (s && /^\w{1,64}$/.test(s) ? s : null);

/** The avatar hash someone had in this recording, else the latest one. */
export function avatarHash(userId: string, rec?: Partial<NameSource> | null) {
  return rec?.participants?.[userId]?.avatar ?? getPeople()[userId]?.avatar ?? null;
}

export function useAvatarUrl(userId: string, hash: string | null) {
  const id = safe(userId);
  const h = safe(hash);
  return useCacheUrl(id && h ? `avatars/${id}/${h}.png` : null);
}

export function useGuildIconUrl(guildId: string | null) {
  const id = safe(guildId);
  return useCacheUrl(id ? `guilds/${id}.png` : null);
}

/** One of eight colours, the same for a person in every recording. */
export function colorOf(userId: string) {
  let h = 0;
  for (const c of userId) h = (h * 31 + c.charCodeAt(0)) | 0;
  return `var(--speaker-${(Math.abs(h) % 8) + 1})`;
}

/** Up to two letters from a name: "Alice Kvam" -> "AK", "bob_k" -> "B". */
export function initials(name: string) {
  const words = name.replace(/[_.\-]+/g, " ").trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return letters.map((w) => [...w][0]?.toUpperCase() ?? "").join("") || "?";
}
