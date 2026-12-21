//! Session recorder - tracks speaking events and segments.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// A single segment of speech from a speaker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSegment {
    pub start_ms: u64,
    pub end_ms: u64,
    pub user_id: String,
    pub speaker_name: Option<String>,
}

/// Full session state for persistence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionState {
    pub session_id: String,
    pub created_at: u64,
    /// Name the user gave the recording; the overview shows the place when empty.
    #[serde(default)]
    pub title: Option<String>,
    pub guild_name: Option<String>,
    pub guild_id: Option<String>,
    pub channel_name: Option<String>,
    pub channel_id: Option<String>,
    /// Discord channel type: 1=dm, 2=guild_voice, 3=group_dm
    #[serde(default)]
    pub channel_type: Option<u8>,
    pub self_user_id: Option<String>,
    #[serde(default)]
    pub user_labels: std::collections::HashMap<String, String>,
    /// Everyone in the call, as Discord named them then.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub participants: HashMap<String, crate::people::Participant>,
    /// Names given in this recording only, by user id.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub speaker_aliases: HashMap<String, String>,
    pub segments: Vec<SessionSegment>,
    pub transcript_texts: Vec<String>,
    pub audio_paths: SessionAudioPaths,
    /// Results of AI prompts run on this transcript, oldest first.
    #[serde(default)]
    pub ai_outputs: Vec<AiOutput>,
    /// The model that transcribed it while recording, until it's transcribed again in full.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiOutput {
    pub prompt_name: String,
    pub output: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SessionAudioPaths {
    pub loopback: Option<String>,
    pub microphone: Option<String>,
}

/// Pending segment waiting for merge buffer - not finalized until silence exceeds buffer.
struct PendingSegment {
    start_ms: u64,
    stop_ms: u64,
    user_id: String,
}

struct ActiveSession {
    /// The recording's clock, shared with both audio files.
    started: Instant,
    created_at: SystemTime,
    segments: Vec<SessionSegment>,
    user_labels: HashMap<String, String>,
    participants: HashMap<String, crate::people::Participant>,
    self_user_id: Option<String>,
    guild_name: Option<String>,
    guild_id: Option<String>,
    channel_name: Option<String>,
    channel_id: Option<String>,
    channel_type: Option<u8>,
    open_segments: HashMap<String, u64>, // user_id -> start_ms
    pending_cooldown: HashMap<String, PendingSegment>, // user_id -> pending (waiting to see if they speak again)
    segment_merge_buffer_ms: u64, // min silence (ms) before splitting; e.g. 1000 = merge if gap < 1s
    session_id: String,
}

lazy_static::lazy_static! {
    static ref ACTIVE_SESSION: Mutex<Option<ActiveSession>> = Mutex::new(None);
}

fn elapsed_ms_since(start: Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

/// Segments finished so far, in the order they finished (not sorted by start).
pub fn finished_segments() -> Vec<SessionSegment> {
    ACTIVE_SESSION.lock().unwrap().as_ref().map(|s| s.segments.clone()).unwrap_or_default()
}

/// Milliseconds since the recording started, or None when nothing is being recorded.
pub fn elapsed_ms() -> Option<u64> {
    ACTIVE_SESSION.lock().unwrap().as_ref().map(|s| elapsed_ms_since(s.started))
}

/// Start a new recording session.
/// `segment_merge_buffer_ms`: min silence (ms) before splitting segments; e.g. 1000 = merge if gap < 1s.
/// `session_id`: the recording's folder name. `started`: the clock the audio files follow.
pub fn start_session(
    started: Instant,
    guild_name: Option<String>,
    guild_id: Option<String>,
    channel_name: Option<String>,
    channel_id: Option<String>,
    channel_type: Option<u8>,
    self_user_id: Option<String>,
    user_labels: HashMap<String, String>,
    participants: HashMap<String, crate::people::Participant>,
    segment_merge_buffer_ms: u64,
    session_id: String,
) {
    let session = ActiveSession {
        started,
        created_at: SystemTime::now(),
        segments: Vec::new(),
        user_labels,
        participants,
        self_user_id,
        guild_name,
        guild_id,
        channel_name,
        channel_id,
        channel_type,
        open_segments: HashMap::new(),
        pending_cooldown: HashMap::new(),
        segment_merge_buffer_ms: segment_merge_buffer_ms.max(1),
        session_id,
    };
    *ACTIVE_SESSION.lock().unwrap() = Some(session);
}

/// Adds people who joined the recording's channel since it started, or whose Discord names
/// changed. Returns them, so `people.json` can learn about them too.
pub fn merge_participants(
    channel_id: &str,
    participants: &HashMap<String, crate::people::Participant>,
    labels: &HashMap<String, String>,
) -> HashMap<String, crate::people::Participant> {
    let mut guard = ACTIVE_SESSION.lock().unwrap();
    let Some(session) = guard.as_mut() else { return HashMap::new() };
    if session.channel_id.as_deref() != Some(channel_id) {
        return HashMap::new();
    }
    for (id, label) in labels {
        session.user_labels.entry(id.clone()).or_insert_with(|| label.clone());
    }
    let mut changed = HashMap::new();
    for (id, p) in participants {
        if session.participants.get(id) != Some(p) {
            session.participants.insert(id.clone(), p.clone());
            changed.insert(id.clone(), p.clone());
        }
    }
    changed
}

/// Flush any pending segments that have exceeded the merge buffer.
/// Call periodically during live recording so solo speakers get segments flushed.
pub fn flush_pending_if_elapsed() {
    let mut guard = ACTIVE_SESSION.lock().unwrap();
    if let Some(ref mut session) = *guard {
        let elapsed = elapsed_ms_since(session.started);
        let buffer = session.segment_merge_buffer_ms;
        let to_flush: Vec<String> = session
            .pending_cooldown
            .iter()
            .filter(|(_, p)| elapsed.saturating_sub(p.stop_ms) >= buffer)
            .map(|(id, _)| id.clone())
            .collect();
        for user_id in to_flush {
            flush_pending(session, &user_id);
        }
    }
}

/// Flush a pending segment to the segments list.
fn flush_pending(session: &mut ActiveSession, user_id: &str) {
    if let Some(pending) = session.pending_cooldown.remove(user_id) {
        let speaker_name = session.user_labels.get(user_id).cloned();
        let seg = SessionSegment {
            start_ms: pending.start_ms,
            end_ms: pending.stop_ms,
            user_id: pending.user_id,
            speaker_name,
        };
        session.segments.push(seg);
    }
}

/// Record a SPEAKING_START or SPEAKING_STOP event.
/// Uses segment_merge_buffer_ms: brief silences (< buffer) are merged into one segment.
pub fn record_speaking_event(is_start: bool, user_id: String) {
    let mut guard = ACTIVE_SESSION.lock().unwrap();
    if let Some(ref mut session) = *guard {
        let elapsed = elapsed_ms_since(session.started);
        let buffer = session.segment_merge_buffer_ms;

        if is_start {
            // Flush pending for OTHER users (they've been silent, we're switching speakers)
            let others: Vec<String> = session
                .pending_cooldown
                .keys()
                .filter(|id| *id != &user_id)
                .cloned()
                .collect();
            for id in others {
                flush_pending(session, &id);
            }

            if let Some(pending) = session.pending_cooldown.remove(&user_id) {
                let gap = elapsed.saturating_sub(pending.stop_ms);
                if gap <= buffer {
                    // Same utterance - merge: keep speaking, extend the segment
                    session
                        .open_segments
                        .insert(user_id.clone(), pending.start_ms);
                } else {
                    // Gap exceeded buffer - finalize previous, start new
                    let speaker_name = session.user_labels.get(&user_id).cloned();
                    session.segments.push(SessionSegment {
                        start_ms: pending.start_ms,
                        end_ms: pending.stop_ms,
                        user_id: pending.user_id.clone(),
                        speaker_name,
                    });
                    session.open_segments.insert(user_id.clone(), elapsed);
                }
            } else if !session.open_segments.contains_key(&user_id) {
                // Fresh start
                session.open_segments.insert(user_id.clone(), elapsed);
            }
            // else: already in open_segments (duplicate start), ignore
        } else {
            // Stop
            if let Some(start_ms) = session.open_segments.remove(&user_id) {
                session.pending_cooldown.insert(
                    user_id.clone(),
                    PendingSegment {
                        start_ms,
                        stop_ms: elapsed,
                        user_id: user_id.clone(),
                    },
                );
            } else if let Some(ref mut pending) = session.pending_cooldown.get_mut(&user_id) {
                // Stop without start - extend stop time
                pending.stop_ms = elapsed;
            }
        }
    }
}

/// Stop the session and return the state for persistence.
pub fn stop_session(audio_paths: SessionAudioPaths) -> Option<SessionState> {
    let mut guard = ACTIVE_SESSION.lock().unwrap();
    if let Some(mut session) = guard.take() {
        // Flush all pending and open segments
        for user_id in session.pending_cooldown.keys().cloned().collect::<Vec<_>>() {
            flush_pending(&mut session, &user_id);
        }
        for (user_id, start_ms) in session.open_segments.drain() {
            let elapsed = elapsed_ms_since(session.started);
            let speaker_name = session.user_labels.get(&user_id).cloned();
            session.segments.push(SessionSegment {
                start_ms,
                end_ms: elapsed,
                user_id,
                speaker_name,
            });
        }

        let created_at = session
            .created_at
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        Some(SessionState {
            session_id: session.session_id,
            created_at,
            guild_name: session.guild_name,
            guild_id: session.guild_id,
            channel_name: session.channel_name,
            channel_id: session.channel_id,
            channel_type: session.channel_type,
            self_user_id: session.self_user_id,
            user_labels: session.user_labels,
            participants: session.participants,
            speaker_aliases: HashMap::new(),
            segments: session.segments,
            transcript_texts: vec![], // Filled by transcription or manual edit
            title: None,
            audio_paths,
            ai_outputs: Vec::new(),
            live_model: None,
        })
    } else {
        None
    }
}
