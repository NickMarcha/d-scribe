import type { AiOutput } from "./components/aiConfig";

export interface SessionSegment {
  start_ms: number;
  end_ms: number;
  user_id: string;
  speaker_name: string | null;
  /** The model wasn't sure of this turn's text, so it may be wrong. */
  unsure?: boolean;
}

/** Someone in a call as Discord described them then. */
export interface Participant {
  username?: string | null;
  global_name?: string | null;
  nick?: string | null;
  avatar?: string | null;
}

/** A recording as stored in its `recording.json`. */
export interface SessionState {
  session_id: string;
  created_at: number;
  title?: string | null;
  guild_name: string | null;
  guild_id: string | null;
  channel_name: string | null;
  channel_id: string | null;
  channel_type?: number; // 1=dm, 2=guild_voice, 3=group_dm
  self_user_id: string | null;
  user_labels?: Record<string, string>;
  /** Everyone in the call, as Discord named them then. */
  participants?: Record<string, Participant>;
  /** Names given in this recording only, by user id. */
  speaker_aliases?: Record<string, string>;
  segments: SessionSegment[];
  transcript_texts: string[];
  audio_paths: { loopback: string | null; microphone: string | null };
  ai_outputs?: AiOutput[];
  /** The model that transcribed it while recording, until it's transcribed again in full. */
  live_model?: string | null;
  /** Joins, leaves and mute changes, oldest first. */
  events?: CallEvent[];
  /** The audio was deleted after a while (unsaved recordings); the transcript stays. */
  audio_removed?: boolean;
}

/** Something that happened in the call, on the recording's clock. `voice` carries the mute flags. */
export interface CallEvent {
  at_ms: number;
  user_id: string;
  kind: "join" | "leave" | "voice";
  self_mute?: boolean;
  self_deaf?: boolean;
  mute?: boolean;
  deaf?: boolean;
  suppress?: boolean;
}

/** Text for the segment with this start and end time. */
export interface SegmentText {
  start_ms: number;
  end_ms: number;
  text: string;
  unsure?: boolean;
}

export interface LanguageSlot {
  id: string;
  label: string;
  languageCode: string;
  regularModel: string;
  /** Optional smaller model used while recording; empty means regularModel. */
  liveModel?: string;
  /** Optional: turns this model detects as English are kept as English; the rest use regularModel. */
  englishModel?: string;
}

/** The model used while recording. */
export function liveModelOf(slot: LanguageSlot) {
  return slot.liveModel || slot.regularModel;
}

export const DEFAULT_LANGUAGE_SLOTS: LanguageSlot[] = [
  { id: "en", label: "English", languageCode: "en", regularModel: "medium.en" },
  { id: "multilingual", label: "Multilingual", languageCode: "auto", regularModel: "large-v3" },
];
