//! Transcribe while recording: a switch on the recording in progress, not a kind of recording.
//!
//! Switched on, a follower task starts one whisper-server and works through the finished
//! segments oldest first, reading their audio from the WAV files being written (they are
//! flushed every 100 ms). So switching on halfway through a call catches up on everything said
//! so far, then keeps up. Switched off, the server stops and the texts so far stay. Texts are
//! kept by segment (start and end time), never by arrival order.

use crate::session::{elapsed_ms, finished_segments, SessionSegment};
use crate::transcription::{RemoteTranscriptionConfig, WhisperServer};
use crate::{ensure_engine, resolve_model, transcribe_one, Heard, ModelChoice};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;

/// The audio files of the recording in progress.
pub struct Tracks {
    pub others: PathBuf,
    pub mic: PathBuf,
    /// Samples readable in each file: [others, mic].
    pub flushed: [Arc<AtomicU64>; 2],
    pub self_user_id: Option<String>,
}

/// What the switch shows.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveState {
    pub on: bool,
    /// The whisper-server is still loading.
    pub starting: bool,
    /// Finished segments not transcribed yet.
    pub waiting: usize,
    /// How far behind the call the transcript is.
    pub behind_ms: u64,
    pub error: Option<String>,
}

type Key = (u64, u64);

struct Current {
    tracks: Arc<Tracks>,
    texts: Arc<Mutex<HashMap<Key, Heard>>>,
    /// Set to stop the running follower.
    follower: Option<Arc<AtomicBool>>,
    /// The model last switched on, and its language.
    model: Option<String>,
    language: Option<String>,
    state: LiveState,
}

static CURRENT: Mutex<Option<Current>> = Mutex::new(None);

/// How often the follower looks for new segments when it has caught up.
const POLL: Duration = Duration::from_millis(300);

fn key(seg: &SessionSegment) -> Key {
    (seg.start_ms, seg.end_ms)
}

fn emit_state(app: &tauri::AppHandle, state: &LiveState) {
    let _ = app.emit("live-transcription-state", state);
}

fn update(app: &tauri::AppHandle, change: impl FnOnce(&mut LiveState)) {
    let mut guard = CURRENT.lock().unwrap();
    if let Some(c) = guard.as_mut() {
        let before = c.state.clone();
        change(&mut c.state);
        if c.state != before {
            emit_state(app, &c.state);
        }
    }
}

/// A recording started: transcription is off until switched on.
pub fn recording_started(app: &tauri::AppHandle, tracks: Tracks) {
    let state = LiveState::default();
    emit_state(app, &state);
    *CURRENT.lock().unwrap() = Some(Current {
        tracks: Arc::new(tracks),
        texts: Arc::default(),
        follower: None,
        model: None,
        language: None,
        state,
    });
}

/// What live transcription made of a recording that just stopped.
pub struct Outcome {
    pub texts: HashMap<Key, Heard>,
    /// Transcription was on when the recording stopped, so the rest should be finished.
    pub was_on: bool,
    /// The model it used, if it was ever on, and its language.
    pub model: Option<String>,
    pub language: Option<String>,
}

/// The recording stopped: stops the follower and hands over the texts.
pub fn recording_stopped(app: &tauri::AppHandle) -> Outcome {
    let Some(current) = CURRENT.lock().unwrap().take() else {
        return Outcome { texts: HashMap::new(), was_on: false, model: None, language: None };
    };
    if let Some(stop) = &current.follower {
        stop.store(true, Ordering::SeqCst);
    }
    emit_state(app, &LiveState::default());
    let texts = current.texts.lock().unwrap().clone();
    Outcome { texts, was_on: current.state.on, model: current.model, language: current.language }
}

pub fn state() -> LiveState {
    CURRENT.lock().unwrap().as_ref().map(|c| c.state.clone()).unwrap_or_default()
}

/// Switches transcription of the recording in progress on (with `model_id`) or off. Errors
/// when it can't run (no recording, model missing), before anything starts.
pub fn set(app: &tauri::AppHandle, on: bool, model_id: &str, language: Option<String>) -> Result<LiveState, String> {
    let model = if on { Some(resolve_model(app, model_id)?) } else { None };
    let mut guard = CURRENT.lock().unwrap();
    let current = guard.as_mut().ok_or("Nothing is being recorded.")?;
    if let Some(stop) = current.follower.take() {
        stop.store(true, Ordering::SeqCst);
    }
    current.state = LiveState { on, starting: on, ..LiveState::default() };
    if on {
        current.model = Some(model_id.to_string());
        current.language = language.clone();
    }
    if let Some(model) = model {
        let stop = Arc::new(AtomicBool::new(false));
        current.follower = Some(stop.clone());
        let follower = Follower {
            app: app.clone(),
            tracks: current.tracks.clone(),
            texts: current.texts.clone(),
            language: language.filter(|l| !l.is_empty()).unwrap_or_else(|| "auto".into()),
            stop,
        };
        tauri::async_runtime::spawn(follower.run(model));
    }
    emit_state(app, &current.state);
    Ok(current.state.clone())
}

struct Follower {
    app: tauri::AppHandle,
    tracks: Arc<Tracks>,
    texts: Arc<Mutex<HashMap<Key, Heard>>>,
    language: String,
    stop: Arc<AtomicBool>,
}

impl Follower {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::SeqCst)
    }

    /// Changes the shown state, unless this follower was replaced or stopped meanwhile.
    fn update(&self, change: impl FnOnce(&mut LiveState)) {
        if !self.stopped() {
            update(&self.app, change);
        }
    }

    async fn run(self, model: ModelChoice) {
        let (remote, server): (Option<RemoteTranscriptionConfig>, Option<WhisperServer>) = match model {
            ModelChoice::Remote(config) => (Some(config), None),
            ModelChoice::Local(path) => match self.start_server(&path).await {
                Ok(server) => (None, Some(server)),
                Err(e) => {
                    log::warn!("[live] {}", e);
                    self.update(|s| *s = LiveState { error: Some(e), ..LiveState::default() });
                    return;
                }
            },
        };
        self.update(|s| s.starting = false);
        let temp_dir = match crate::paths::app_data_dir(&self.app) {
            Ok(d) => d.join("transcribe_temp"),
            Err(e) => {
                self.update(|s| *s = LiveState { error: Some(e), ..LiveState::default() });
                return;
            }
        };
        let _ = std::fs::create_dir_all(&temp_dir);
        let segment_path = temp_dir.join(format!("live_{}.wav", uuid::Uuid::new_v4()));

        while !self.stopped() {
            let Some(seg) = self.next_ready() else {
                tokio::time::sleep(POLL).await;
                continue;
            };
            let source = if self.tracks.self_user_id.as_deref() == Some(seg.user_id.as_str()) {
                &self.tracks.mic
            } else {
                &self.tracks.others
            };
            let heard = match transcribe_one(
                &seg,
                &source.to_string_lossy(),
                &segment_path,
                &self.language,
                remote.as_ref(),
                server.as_ref(),
                None,
            )
            .await
            {
                Ok(h) => h,
                Err(e) => {
                    log::warn!("[live] {}..{} ms: {}", seg.start_ms, seg.end_ms, e);
                    Heard::default()
                }
            };
            if self.stopped() {
                break;
            }
            self.texts.lock().unwrap().insert(key(&seg), heard.clone());
            let _ = self.app.emit(
                "transcript-segment",
                serde_json::json!({ "start_ms": seg.start_ms, "end_ms": seg.end_ms, "user_id": seg.user_id, "text": heard.text, "unsure": heard.unsure }),
            );
        }
        // Dropping the server stops it.
    }

    async fn start_server(&self, model: &std::path::Path) -> Result<WhisperServer, String> {
        let engine = ensure_engine(&self.app).await?;
        let log = crate::paths::log_file_path(&self.app)?.with_file_name("whisper-server-live.log");
        WhisperServer::start(&engine, model, &log).await
    }

    /// The oldest finished segment without text whose audio is on disk. Updates how far behind
    /// the transcript is.
    fn next_ready(&self) -> Option<SessionSegment> {
        let segments = finished_segments();
        let flushed = [self.tracks.flushed[0].load(Ordering::SeqCst), self.tracks.flushed[1].load(Ordering::SeqCst)];
        let next = {
            let texts = self.texts.lock().unwrap();
            pick(&segments, &texts, flushed, self.tracks.self_user_id.as_deref(), elapsed_ms().unwrap_or(0))
        };
        self.update(|s| {
            s.waiting = next.waiting;
            s.behind_ms = next.behind_ms;
        });
        next.ready
    }
}

struct Next {
    ready: Option<SessionSegment>,
    waiting: usize,
    behind_ms: u64,
}

/// Picks the oldest segment without text whose audio is on disk (`flushed` samples of
/// [others, mic]; your own segments are on the mic track).
fn pick(segments: &[SessionSegment], texts: &HashMap<Key, Heard>, flushed: [u64; 2], self_id: Option<&str>, now_ms: u64) -> Next {
    let mut waiting: Vec<&SessionSegment> = segments.iter().filter(|s| !texts.contains_key(&key(s))).collect();
    waiting.sort_by_key(|s| s.start_ms);
    Next {
        behind_ms: waiting.first().map_or(0, |s| now_ms.saturating_sub(s.end_ms)),
        waiting: waiting.len(),
        ready: waiting
            .into_iter()
            .find(|s| flushed[usize::from(self_id == Some(s.user_id.as_str()))] >= s.end_ms * 16)
            .cloned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seg(start_ms: u64, end_ms: u64, user: &str) -> SessionSegment {
        SessionSegment { start_ms, end_ms, user_id: user.into(), speaker_name: None, unsure: false }
    }

    #[test]
    fn catches_up_oldest_first_and_waits_for_audio_on_disk() {
        // Finished out of order: a lone speaker's turn can finish after the next one.
        let segments = vec![seg(5000, 6000, "them"), seg(1000, 2000, "me"), seg(3000, 4000, "them")];
        let mut texts = HashMap::new();
        let flushed = [6000 * 16, 1500 * 16]; // the mic track is behind

        let next = pick(&segments, &texts, flushed, Some("me"), 10_000);
        assert_eq!((next.waiting, next.behind_ms), (3, 8000));
        // Your own turn isn't on disk yet, so the others' oldest one goes first.
        assert_eq!(next.ready.unwrap().start_ms, 3000);

        texts.insert((3000, 4000), Heard { text: "done".into(), unsure: false });
        texts.insert((5000, 6000), Heard::default()); // silent: done, with no text
        let next = pick(&segments, &texts, flushed, Some("me"), 10_000);
        assert_eq!(next.waiting, 1);
        assert!(next.ready.is_none());

        let next = pick(&segments, &texts, [6000 * 16, 2000 * 16], Some("me"), 10_000);
        assert_eq!(next.ready.unwrap().start_ms, 1000);
    }
}
