//! Session recording and speaker segmentation.

mod recorder;

pub use recorder::{
    elapsed_ms, finished_segments, flush_pending_if_elapsed, record_speaking_event, start_session,
    stop_session,
};
pub use recorder::{SessionAudioPaths, SessionSegment, SessionState};
