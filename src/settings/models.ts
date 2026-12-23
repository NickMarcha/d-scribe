import { setSetting, useSetting } from "../settingsStore";
import { useInstalledModels } from "../installed";
import { DEFAULT_LANGUAGE_SLOTS, type LanguageSlot } from "../types";

export const WHISPER_MODELS = [
  "tiny.en", "base.en", "small.en", "medium.en",
  "tiny", "base", "small", "medium", "large-v3", "large-v3-turbo",
  "nb-whisper-tiny", "nb-whisper-base", "nb-whisper-small", "nb-whisper-medium", "nb-whisper-large",
];

export const DEFAULT_REGISTRY: RegistryModel[] = [
  { id: "base.en", type: "integrated" },
  { id: "medium.en", type: "integrated" },
  { id: "tiny", type: "integrated" },
  { id: "large-v3", type: "integrated" },
];

export interface RemoteSource {
  id: string;
  name: string;
  host: string;
  transcriptionPath?: string;
  modelsPath?: string;
  apiKey?: string;
}

export interface RegistryModel {
  id: string;
  type: "integrated" | "remote";
  sourceId?: string;
  modelName?: string;
}

/** Writes the default model list and languages the first time the settings window opens. */
export async function ensureModelDefaults(registry: RegistryModel[] | undefined, slots: LanguageSlot[] | undefined) {
  if (!registry || registry.length === 0) await setSetting("model_registry", DEFAULT_REGISTRY);
  if (!slots || slots.length === 0) await setSetting("language_slots", DEFAULT_LANGUAGE_SLOTS);
}

/** The model list, remote sources and languages, with what's ready to use. Shared by the Models and Languages pages. */
export function useModels() {
  const registry = useSetting<RegistryModel[]>("model_registry") ?? [];
  const sources = useSetting<RemoteSource[]>("remote_sources") ?? [];
  const slots = useSetting<LanguageSlot[]>("language_slots") ?? DEFAULT_LANGUAGE_SLOTS;
  const installed = useInstalledModels();
  const installedNames = installed ?? [];

  function isReady(m: RegistryModel): boolean {
    if (m.type === "integrated") return installedNames.includes(m.id);
    if (m.type === "remote" && m.sourceId && m.modelName) return sources.some((s) => s.id === m.sourceId && s.host.trim());
    return false;
  }

  function label(m: RegistryModel): string {
    if (m.type === "integrated") return m.id;
    const sourceName = sources.find((s) => s.id === m.sourceId)?.name || m.sourceId || "?";
    return `${m.modelName || m.id} (${sourceName})`;
  }

  return {
    registry,
    sources,
    slots,
    /** Installed model names; null until read. */
    installed,
    installedNames,
    ready: registry.filter(isReady),
    isReady,
    label,
    setRegistry: (next: RegistryModel[]) => setSetting("model_registry", next),
    setSources: (next: RemoteSource[]) => setSetting("remote_sources", next),
    setSlots: (next: LanguageSlot[]) => setSetting("language_slots", next),
  };
}
