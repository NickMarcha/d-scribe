//! Session recording and speaker segmentation.

mod recorder;

pub use recorder::{
    elapsed_ms, end_open_turns, finished_segments, place, flush_pending_if_elapsed, merge_participants, observe_voice, record_speaking_event,
    start_session, stop_session,
};
pub use recorder::{Place, SessionAudioPaths, SessionSegment, SessionState, VoiceFlags};
