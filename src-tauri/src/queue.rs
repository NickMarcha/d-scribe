//! The transcription queue: recordings waiting to be transcribed, one at a time (a second
//! whisper run would only slow the first down).
//!
//! A recording's job is stored in its `recording.json`, so the queue goes on after a restart,
//! from the turn it had reached. The job is removed when it's done or cancelled, and kept with
//! its error when it failed. The queue waits while a call is being transcribed live, and stops
//! between two turns when that starts.

use crate::project;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::Emitter;
use tokio::sync::Notify;

/// A turn picked by its start and end time.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct SegmentKey {
    pub start_ms: u64,
    pub end_ms: u64,
}

/// What to transcribe a recording with, and what is left to do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Job {
    pub model_id: String,
    /// Keeps the turns it hears as English (see "English turns" in AGENTS.md).
    #[serde(default)]
    pub english_model_id: Option<String>,
    #[serde(default)]
    pub language_code: Option<String>,
    /// The turns left; None: all of them, nothing done yet.
    #[serde(default)]
    pub only: Option<Vec<SegmentKey>>,
    /// Replaces the whole transcript, rather than finishing what live transcription left.
    pub full: bool,
    /// Unix time in ms; the oldest goes first.
    pub queued_at: i64,
    /// Why it failed. It waits until you try again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Job {
    /// With `only`, those turns; else the whole recording.
    pub fn new(
        model_id: String,
        english_model_id: Option<String>,
        language_code: Option<String>,
        only: Option<Vec<SegmentKey>>,
    ) -> Self {
        Job {
            full: only.is_none(),
            model_id,
            english_model_id: english_model_id.filter(|m| !m.is_empty()),
            language_code: language_code.filter(|l| !l.is_empty()),
            only,
            queued_at: chrono::Utc::now().timestamp_millis(),
            error: None,
        }
    }
}

/// How a run of a job ended.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Finished,
    /// Asked to stop between two turns; the job's `only` holds the rest.
    Stopped,
}

struct Entry {
    path: PathBuf,
    job: Job,
}

struct Running {
    path: PathBuf,
    model: String,
    cancelled: Arc<AtomicBool>,
}

#[derive(Default)]
struct Queue {
    waiting: Vec<Entry>,
    running: Option<Running>,
    failed: Vec<Entry>,
}

static QUEUE: Mutex<Queue> = Mutex::new(Queue { waiting: Vec::new(), running: None, failed: Vec::new() });
static WAKE: Notify = Notify::const_new();
/// Held by the one whisper run going on: a queued job, or one turn being transcribed again.
pub static WHISPER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How often the queue looks whether live transcription has ended.
const LOOK: Duration = Duration::from_secs(1);

/// The queue as the window shows it (`transcription-queue`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct View {
    pub running: Option<ViewRunning>,
    /// Paths, next one first.
    pub waiting: Vec<String>,
    pub failed: Vec<ViewFailed>,
    /// Waiting for the call being transcribed live.
    pub paused: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ViewRunning {
    pub path: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ViewFailed {
    pub path: String,
    pub error: String,
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub fn view() -> View {
    let q = QUEUE.lock().unwrap();
    View {
        running: q.running.as_ref().map(|r| ViewRunning { path: text(&r.path), model: r.model.clone() }),
        waiting: q.waiting.iter().map(|e| text(&e.path)).collect(),
        failed: q
            .failed
            .iter()
            .map(|e| ViewFailed { path: text(&e.path), error: e.job.error.clone().unwrap_or_default() })
            .collect(),
        paused: q.running.is_none() && !q.waiting.is_empty() && crate::live::state().on,
    }
}

/// Sends the queue to every window when it changed.
fn publish(app: &tauri::AppHandle) {
    static LAST: Mutex<Option<View>> = Mutex::new(None);
    let now = view();
    let mut last = LAST.lock().unwrap();
    if last.as_ref() != Some(&now) {
        let _ = app.emit("transcription-queue", &now);
        *last = Some(now);
    }
}

/// Puts a recording in the queue, in place of a job it already has waiting.
pub fn add(app: &tauri::AppHandle, path: &Path, job: Job) -> Result<(), String> {
    {
        let mut q = QUEUE.lock().unwrap();
        if q.running.as_ref().is_some_and(|r| r.path == path) {
            return Err("This recording is already being transcribed.".into());
        }
        project::set_job(path, Some(&job))?;
        q.failed.retain(|e| e.path != path);
        q.waiting.retain(|e| e.path != path);
        q.waiting.push(Entry { path: path.to_path_buf(), job });
    }
    publish(app);
    WAKE.notify_one();
    Ok(())
}

/// Tries a failed job again, from where it stopped.
pub fn retry(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    let mut job = project::job(path).ok_or("There is nothing to try again.")?;
    job.error = None;
    job.queued_at = chrono::Utc::now().timestamp_millis();
    add(app, path, job)
}

/// Takes a recording out of the queue, or stops it after the turn it's on. The text so far
/// stays. Also dismisses a failed one.
pub fn cancel(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    let listed = {
        let mut q = QUEUE.lock().unwrap();
        if let Some(r) = q.running.as_ref().filter(|r| r.path == path) {
            r.cancelled.store(true, Ordering::SeqCst);
        }
        let before = q.waiting.len() + q.failed.len();
        q.waiting.retain(|e| e.path != path);
        q.failed.retain(|e| e.path != path);
        q.waiting.len() + q.failed.len() < before
    };
    publish(app);
    if listed {
        project::set_job(path, None)?;
    }
    Ok(())
}

/// Reads the jobs left from last time and works through the queue for the life of the app.
pub fn start(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let reader = app.clone();
        let left = tauri::async_runtime::spawn_blocking(move || {
            let files = project::project_files(&reader).unwrap_or_default();
            files.into_iter().filter_map(|path| Some(Entry { job: project::job(&path)?, path })).collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        restore(&mut QUEUE.lock().unwrap(), left);
        publish(&app);
        loop {
            let next = if crate::live::state().on { None } else { take_next(&app) };
            publish(&app);
            match next {
                Some((entry, cancelled)) => work(&app, entry, cancelled).await,
                None => {
                    tokio::select! {
                        _ = WAKE.notified() => {}
                        _ = tokio::time::sleep(LOOK) => {}
                    }
                }
            }
        }
    });
}

/// Adds the jobs found on disk, oldest first, ahead of what was added meanwhile.
fn restore(q: &mut Queue, mut left: Vec<Entry>) {
    left.retain(|e| !q.waiting.iter().any(|w| w.path == e.path));
    left.sort_by_key(|e| e.job.queued_at);
    let (failed, mut waiting): (Vec<_>, Vec<_>) = left.into_iter().partition(|e| e.job.error.is_some());
    waiting.append(&mut q.waiting);
    q.waiting = waiting;
    q.failed.extend(failed);
}

fn take_next(app: &tauri::AppHandle) -> Option<(Entry, Arc<AtomicBool>)> {
    let mut q = QUEUE.lock().unwrap();
    if q.waiting.is_empty() {
        return None;
    }
    let entry = q.waiting.remove(0);
    let cancelled = Arc::new(AtomicBool::new(false));
    q.running = Some(Running {
        path: entry.path.clone(),
        model: crate::model_label(app, &entry.job.model_id),
        cancelled: cancelled.clone(),
    });
    Some((entry, cancelled))
}

async fn work(app: &tauri::AppHandle, mut entry: Entry, cancelled: Arc<AtomicBool>) {
    let path = entry.path.clone();
    let result = {
        let _whisper = WHISPER.lock().await;
        let stop = || cancelled.load(Ordering::SeqCst) || crate::live::state().on;
        crate::run_job(app, &path, &mut entry.job, stop).await
    };
    let was_cancelled = cancelled.load(Ordering::SeqCst);
    let mut finished = false;
    let mut on_disk = Ok(());
    {
        let mut q = QUEUE.lock().unwrap();
        q.running = None;
        match result {
            Ok(Outcome::Finished) => {
                finished = true;
                on_disk = project::set_job(&path, None);
            }
            // Deleted meanwhile: nothing left to do or to say.
            _ if !path.exists() => {}
            _ if was_cancelled => on_disk = project::set_job(&path, None),
            // Live transcription started: it goes on afterwards.
            Ok(Outcome::Stopped) => q.waiting.insert(0, entry),
            Err(e) => {
                log::warn!("[queue] {}: {}", path.display(), e);
                entry.job.error = Some(e);
                on_disk = project::set_job(&path, Some(&entry.job));
                q.failed.push(entry);
            }
        }
    }
    if let Err(e) = on_disk {
        log::warn!("[queue] Could not write {}: {}", path.display(), e);
    }
    publish(app);
    if finished {
        let _ = app.emit("transcription-finished", serde_json::json!({ "path": path }));
    }
}

/// How the setting "Transcribe after recording" transcribes: the chosen language's models.
#[derive(Debug, Clone)]
pub struct AfterRecording {
    pub model_id: String,
    pub english_model_id: Option<String>,
    pub language_code: Option<String>,
}

/// What live transcription did in a recording that just stopped.
pub struct LiveResult {
    /// It was on when the recording stopped.
    pub was_on: bool,
    /// The model it used, if it was ever on.
    pub model: Option<String>,
    pub language_code: Option<String>,
    /// Turns it didn't get to.
    pub missing: Vec<SegmentKey>,
}

/// What to transcribe after a recording stops, if anything. With "Transcribe after recording",
/// the whole recording, or only what's missing when live transcription already used the same
/// model. Without it, what live transcription hadn't reached if it was on.
pub fn after_recording(turns: usize, live: LiveResult, after: Option<AfterRecording>) -> Option<Job> {
    if turns == 0 {
        return None;
    }
    if let Some(a) = after {
        let same_model = live.model.as_ref() == Some(&a.model_id) && a.english_model_id.as_deref().unwrap_or("").is_empty();
        if !same_model {
            return Some(Job::new(a.model_id, a.english_model_id, a.language_code, None));
        }
    } else if !live.was_on {
        return None;
    }
    let model = live.model?;
    (!live.missing.is_empty()).then(|| Job::new(model, None, live.language_code, Some(live.missing)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, queued_at: i64, error: Option<&str>) -> Entry {
        let mut job = Job::new("m".into(), None, None, None);
        job.queued_at = queued_at;
        job.error = error.map(String::from);
        Entry { path: name.into(), job }
    }

    #[test]
    fn jobs_left_from_last_time_go_first_and_failed_ones_wait_for_you() {
        let mut q = Queue { waiting: vec![entry("new", 50, None)], ..Queue::default() };
        restore(&mut q, vec![entry("b", 20, None), entry("broken", 5, Some("no model")), entry("a", 10, None), entry("new", 1, None)]);
        let names: Vec<String> = q.waiting.iter().map(|e| text(&e.path)).collect();
        assert_eq!(names, ["a", "b", "new"]);
        assert_eq!(q.failed.len(), 1);
    }

    fn live(was_on: bool, model: Option<&str>, missing: usize) -> LiveResult {
        let missing = (0..missing as u64).map(|i| SegmentKey { start_ms: i * 1000, end_ms: i * 1000 + 500 }).collect();
        LiveResult { was_on, model: model.map(String::from), language_code: Some("en".into()), missing }
    }

    fn with(model: &str, english: Option<&str>) -> Option<AfterRecording> {
        Some(AfterRecording { model_id: model.into(), english_model_id: english.map(String::from), language_code: Some("no".into()) })
    }

    #[test]
    fn what_happens_when_a_recording_stops() {
        // Without the setting: finish what live transcription was doing, with its model.
        assert_eq!(after_recording(3, live(false, None, 3), None), None);
        assert_eq!(after_recording(3, live(true, Some("base"), 0), None), None);
        let job = after_recording(3, live(true, Some("base"), 2), None).unwrap();
        assert_eq!((job.model_id.as_str(), job.full, job.only.unwrap().len()), ("base", false, 2));
        assert_eq!(after_recording(3, live(false, Some("base"), 2), None), None, "you switched it off");

        // With it: a full pass, unless the same model has already been over it.
        let job = after_recording(3, live(true, Some("base"), 0), with("large", None)).unwrap();
        assert_eq!((job.model_id.as_str(), job.full, job.only), ("large", true, None));
        assert!(after_recording(3, live(false, None, 3), with("large", None)).unwrap().full);
        assert_eq!(after_recording(3, live(true, Some("large"), 0), with("large", None)), None);
        let job = after_recording(3, live(false, Some("large"), 1), with("large", None)).unwrap();
        assert_eq!((job.full, job.only.unwrap().len()), (false, 1));
        assert!(after_recording(3, live(true, Some("large"), 0), with("large", Some("medium.en"))).unwrap().full);

        assert_eq!(after_recording(0, live(true, Some("base"), 0), with("large", None)), None, "nobody spoke");
    }
}
