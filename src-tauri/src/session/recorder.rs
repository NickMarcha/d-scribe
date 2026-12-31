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
    /// The model wasn't sure of this turn's text, so it may be wrong.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unsure: bool,
}

/// Someone's mute and deafen state in Discord, from their voice state.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceFlags {
    #[serde(default)]
    pub self_mute: bool,
    #[serde(default)]
    pub self_deaf: bool,
    /// Muted or deafened by the server.
    #[serde(default)]
    pub mute: bool,
    #[serde(default)]
    pub deaf: bool,
    /// Can't speak in a stage channel.
    #[serde(default)]
    pub suppress: bool,
}

impl VoiceFlags {
    /// Their voice doesn't reach the call.
    pub fn silenced(&self) -> bool {
        self.self_mute || self.self_deaf || self.mute || self.deaf || self.suppress
    }
}

/// What happened in the call, on the recording's clock.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CallEvent {
    pub at_ms: u64,
    pub user_id: String,
    #[serde(flatten)]
    pub kind: CallEventKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CallEventKind {
    Join,
    Leave,
    /// Their mute and deafen state changed (or was already set when the recording started).
    Voice(VoiceFlags),
}

/// The changes between two views of who is in the call.
pub fn voice_changes(
    before: &HashMap<String, VoiceFlags>,
    after: &HashMap<String, VoiceFlags>,
    at_ms: u64,
) -> Vec<CallEvent> {
    let mut events = Vec::new();
    let event = |user_id: &str, kind| CallEvent { at_ms, user_id: user_id.to_string(), kind };
    let mut ids: Vec<&String> = before.keys().chain(after.keys()).collect();
    ids.sort();
    ids.dedup();
    for id in ids {
        match (before.get(id), after.get(id)) {
            (None, Some(flags)) => {
                events.push(event(id, CallEventKind::Join));
                if *flags != VoiceFlags::default() {
                    events.push(event(id, CallEventKind::Voice(*flags)));
                }
            }
            (Some(_), None) => events.push(event(id, CallEventKind::Leave)),
            (Some(old), Some(new)) if old != new => events.push(event(id, CallEventKind::Voice(*new))),
            _ => {}
        }
    }
    events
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
    /// Joins, leaves and mute changes, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<CallEvent>,
    /// The audio was deleted after a while (unsaved recordings); the transcript stays.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub audio_removed: bool,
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
    /// Who is in the call now, with their mute state.
    voice: HashMap<String, VoiceFlags>,
    events: Vec<CallEvent>,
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

/// Where the recording in progress is, for the shortcuts that put it on a rules list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
    pub guild_id: Option<String>,
    pub guild_name: Option<String>,
    /// In a 1:1 call, the other person.
    pub other_person: Option<String>,
}

pub fn place() -> Option<Place> {
    let guard = ACTIVE_SESSION.lock().unwrap();
    let s = guard.as_ref()?;
    let other_person = (s.channel_type == Some(1))
        .then(|| {
            let mut others: Vec<&String> =
                s.user_labels.keys().chain(s.participants.keys()).filter(|id| Some(*id) != s.self_user_id.as_ref()).collect();
            others.sort();
            others.first().map(|id| id.to_string())
        })
        .flatten();
    Some(Place {
        channel_id: s.channel_id.clone(),
        channel_name: s.channel_name.clone(),
        guild_id: s.guild_id.clone(),
        guild_name: s.guild_name.clone(),
        other_person,
    })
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
    voice: HashMap<String, VoiceFlags>,
    segment_merge_buffer_ms: u64,
    session_id: String,
) {
    // Whoever is muted already gets an entry at the start; nobody "joins" at 0.
    let events = voice_changes(&voice.keys().map(|id| (id.clone(), VoiceFlags::default())).collect(), &voice, 0);
    let session = ActiveSession {
        started,
        created_at: SystemTime::now(),
        segments: Vec::new(),
        user_labels,
        participants,
        voice,
        events,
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

/// Records who joined, left, muted or unmuted since the last look at the recording's channel.
pub fn observe_voice(channel_id: &str, voice: &HashMap<String, VoiceFlags>) {
    let mut guard = ACTIVE_SESSION.lock().unwrap();
    let Some(session) = guard.as_mut() else { return };
    if session.channel_id.as_deref() != Some(channel_id) || session.voice == *voice {
        return;
    }
    let changes = voice_changes(&session.voice, voice, elapsed_ms_since(session.started));
    session.events.extend(changes);
    session.voice = voice.clone();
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
            unsure: false,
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
                        unsure: false,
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

/// Ends every turn still open: the connection to Discord is gone, so its "stopped speaking" will
/// never come, and the turn would run to the end of the recording.
pub fn end_open_turns() {
    let open: Vec<String> = match ACTIVE_SESSION.lock().unwrap().as_ref() {
        Some(session) => session.open_segments.keys().cloned().collect(),
        None => return,
    };
    for user_id in open {
        record_speaking_event(false, user_id);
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
                unsure: false,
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
            events: session.events,
            audio_removed: false,
        })
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn muted() -> VoiceFlags {
        VoiceFlags { self_mute: true, ..VoiceFlags::default() }
    }

    #[test]
    fn changes_in_the_call_become_events() {
        let before: HashMap<String, VoiceFlags> =
            [("1".to_string(), VoiceFlags::default()), ("2".to_string(), VoiceFlags::default())].into();
        let after: HashMap<String, VoiceFlags> = [("1".to_string(), muted()), ("3".to_string(), muted())].into();
        let events = voice_changes(&before, &after, 500);
        let kinds: Vec<(&str, &CallEventKind)> = events.iter().map(|e| (e.user_id.as_str(), &e.kind)).collect();
        assert_eq!(
            kinds,
            [
                ("1", &CallEventKind::Voice(muted())),
                ("2", &CallEventKind::Leave),
                ("3", &CallEventKind::Join),
                ("3", &CallEventKind::Voice(muted())),
            ]
        );
        assert!(events.iter().all(|e| e.at_ms == 500));
        assert!(voice_changes(&after, &after, 900).is_empty());
    }

    // The only test that uses the global session.
    #[test]
    fn a_dropped_connection_ends_open_turns() {
        end_open_turns();
        let started = Instant::now() - std::time::Duration::from_secs(10);
        let none = HashMap::new;
        start_session(started, None, None, None, None, None, None, HashMap::new(), none(), HashMap::new(), 1000, "test".into());
        record_speaking_event(true, "201".into());
        end_open_turns();
        // The recording goes on for a while without Discord.
        ACTIVE_SESSION.lock().unwrap().as_mut().unwrap().started -= std::time::Duration::from_secs(60);
        let state = stop_session(SessionAudioPaths::default()).unwrap();
        assert_eq!(state.segments.len(), 1);
        assert!(state.segments[0].end_ms < 15_000, "ended when the connection dropped: {}", state.segments[0].end_ms);
    }

    #[test]
    fn events_are_stored_flat() {
        let join = CallEvent { at_ms: 724000, user_id: "202".into(), kind: CallEventKind::Join };
        assert_eq!(serde_json::to_value(&join).unwrap(), serde_json::json!({ "at_ms": 724000, "user_id": "202", "kind": "join" }));
        let voice = CallEvent { at_ms: 10, user_id: "201".into(), kind: CallEventKind::Voice(muted()) };
        let json = serde_json::to_value(&voice).unwrap();
        assert_eq!(json["kind"], "voice");
        assert_eq!(json["self_mute"], true);
        assert_eq!(serde_json::from_value::<CallEvent>(json).unwrap(), voice);
    }
}
