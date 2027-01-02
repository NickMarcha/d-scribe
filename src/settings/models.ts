import { setSetting, useSetting } from "../settingsStore";
import { useInstalledModels } from "../installed";
import { formatSize } from "../components/RecordingsOverview";
import { DEFAULT_LANGUAGE_SLOTS, type LanguageSlot } from "../types";

/** Whisper models to download (`MODEL_SOURCES` in the backend) and their file sizes on Hugging Face, in bytes. */
const MODEL_BYTES: Record<string, number> = {
  "tiny.en": 77704715,
  "base.en": 147964211,
  "small.en": 487614201,
  "medium.en": 1533774781,
  tiny: 77691713,
  base: 147951465,
  small: 487601967,
  medium: 1533763059,
  "large-v3": 3095033483,
  "large-v3-turbo": 1624555275,
  "nb-whisper-tiny": 77691730,
  "nb-whisper-base": 147951482,
  "nb-whisper-small": 487601984,
  "nb-whisper-medium": 1533763076,
  "nb-whisper-large": 3095033483,
  "nb-whisper-small-verbatim": 487601984,
  "nb-whisper-medium-verbatim": 1533763076,
  "nb-whisper-large-verbatim": 3095033483,
};

export const WHISPER_MODELS = Object.keys(MODEL_BYTES);

/** " (2.9 GB)" after a model's name or a Download button; empty for a model we don't know. */
export function sizeNote(model: string) {
  const bytes = MODEL_BYTES[model];
  return bytes ? ` (${formatSize(bytes)})` : "";
}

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
