import type { AiOutput } from "./components/aiConfig";

export interface SessionSegment {
  start_ms: number;
  end_ms: number;
  user_id: string;
  speaker_name: string | null;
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
  live_mode_enabled?: boolean;
  self_user_id: string | null;
  user_labels?: Record<string, string>;
  segments: SessionSegment[];
  transcript_texts: string[];
  live_transcript_texts?: string[];
  audio_paths: { loopback: string | null; microphone: string | null };
  ai_outputs?: AiOutput[];
}

/** Text for the segment with this start and end time. */
export interface SegmentText {
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface LanguageSlot {
  id: string;
  label: string;
  languageCode: string;
  liveModel: string;
  regularModel: string;
  /** Optional: turns this model detects as English are kept as English; the rest use regularModel. */
  englishModel?: string;
}

export const DEFAULT_LANGUAGE_SLOTS: LanguageSlot[] = [
  { id: "en", label: "English", languageCode: "en", liveModel: "base.en", regularModel: "medium.en" },
  { id: "multilingual", label: "Multilingual", languageCode: "auto", liveModel: "tiny", regularModel: "large-v3" },
];
