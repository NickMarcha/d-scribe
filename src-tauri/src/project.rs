//! Recordings on disk: one folder per call under `recordings/`, holding `recording.json`
//! (segments, transcript, title, saved flag, AI results) and the audio files.

use crate::paths;
use crate::queue::{Job, SegmentKey};
use crate::session::SessionState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const PROJECT_FILE: &str = "recording.json";
pub const OTHERS_AUDIO: &str = "others.wav";
pub const YOU_AUDIO: &str = "you.wav";

/// `recording.json`. Audio paths are stored relative to the folder, so a folder can be moved.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProjectFile {
    #[serde(flatten)]
    state: SessionState,
    /// Saved recordings are kept until deleted; unsaved ones are removed by `purge_old_recent`.
    #[serde(default)]
    saved: bool,
    /// Waiting to be transcribed, or partly done; gone when finished (see `queue.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    transcription: Option<Job>,
}

fn read_project_file(path: &Path) -> Option<ProjectFile> {
    let json = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&json).ok()
}

/// Writes to a temp file next to `path` and renames it, so a reader never sees half a file.
fn write_project_file(path: &Path, file: &ProjectFile) -> Result<(), String> {
    let json = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

static FILE_LOCKS: Mutex<Vec<(PathBuf, Arc<Mutex<()>>)>> = Mutex::new(Vec::new());

/// Read, change and write `recording.json` while holding that file's lock, so the window's
/// saves and the backend's writes (transcription) never overwrite each other halfway.
fn patch_project(path: &Path, change: impl FnOnce(&mut ProjectFile) -> Result<(), String>) -> Result<(), String> {
    let lock = {
        let mut locks = FILE_LOCKS.lock().unwrap();
        match locks.iter().find(|(p, _)| p == path) {
            Some((_, l)) => l.clone(),
            None => {
                let l = Arc::new(Mutex::new(()));
                locks.push((path.to_path_buf(), l.clone()));
                l
            }
        }
    };
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    let mut file = match read_project_file(path) {
        Some(f) => f,
        None if path.exists() => return Err("Could not read the recording".into()),
        None => return Err("The recording no longer exists".into()),
    };
    change(&mut file)?;
    write_project_file(path, &file)
}

/// Text for one segment, found by its start and end time.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SegmentText {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    /// The text may be wrong (see `SessionSegment::unsure`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unsure: bool,
}

/// Puts transcribed texts on the segments with the same start and end time. Segments split,
/// merged or deleted since keep what they have. Returns the texts that found their segment.
pub fn place_texts(path: &Path, texts: &[SegmentText]) -> Result<Vec<SegmentText>, String> {
    let mut placed = Vec::new();
    patch_project(path, |file| {
        let s = &mut file.state;
        s.transcript_texts.resize(s.segments.len(), String::new());
        for t in texts {
            if let Some(i) = s.segments.iter().position(|seg| seg.start_ms == t.start_ms && seg.end_ms == t.end_ms) {
                s.transcript_texts[i] = t.text.clone();
                s.segments[i].unsure = t.unsure;
                placed.push(t.clone());
            }
        }
        Ok(())
    })?;
    Ok(placed)
}

/// Sets or clears the recording's transcription job.
pub fn set_job(path: &Path, job: Option<&Job>) -> Result<(), String> {
    patch_project(path, |file| {
        file.transcription = job.cloned();
        Ok(())
    })
}

pub fn job(path: &Path) -> Option<Job> {
    read_project_file(path)?.transcription
}

/// After every text was replaced: the model used while recording no longer matters.
pub fn clear_live_model(path: &Path) -> Result<(), String> {
    patch_project(path, |file| {
        file.state.live_model = None;
        Ok(())
    })
}

/// The turns of a recording, by time.
pub fn segment_keys(state: &SessionState) -> Vec<SegmentKey> {
    state.segments.iter().map(|s| SegmentKey { start_ms: s.start_ms, end_ms: s.end_ms }).collect()
}

/// Audio path as stored: just the file name when it sits in the recording's folder.
fn relative_to(dir: &Path, audio: &Option<String>) -> Option<String> {
    audio.as_ref().map(|a| {
        let p = Path::new(a);
        match (p.parent(), p.file_name()) {
            (Some(parent), Some(name)) if parent == dir => name.to_string_lossy().into_owned(),
            _ => a.clone(),
        }
    })
}

fn resolve_in(dir: &Path, audio: &Option<String>) -> Option<String> {
    audio.as_ref().map(|a| dir.join(a).to_string_lossy().into_owned())
}

fn folder_of(path: &Path) -> Result<&Path, String> {
    path.parent().ok_or_else(|| "Invalid recording path".to_string())
}

/// Writes `state` to `path`, keeping the saved flag and the transcription job already on disk.
pub fn save_project(path: &Path, state: &SessionState) -> Result<(), String> {
    let dir = folder_of(path)?;
    let mut state = state.clone();
    state.audio_paths.loopback = relative_to(dir, &state.audio_paths.loopback);
    state.audio_paths.microphone = relative_to(dir, &state.audio_paths.microphone);
    if !path.exists() {
        return write_project_file(path, &ProjectFile { state, saved: false, transcription: None });
    }
    patch_project(path, |file| {
        file.state = state;
        Ok(())
    })
}

pub fn load_project(path: &Path) -> Result<SessionState, String> {
    let json = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let file: ProjectFile = serde_json::from_str(&json).map_err(|e| e.to_string())?;
    let dir = folder_of(path)?;
    let mut state = file.state;
    state.audio_paths.loopback = resolve_in(dir, &state.audio_paths.loopback);
    state.audio_paths.microphone = resolve_in(dir, &state.audio_paths.microphone);
    Ok(state)
}

/// Saves a just-stopped recording next to its audio. Returns the `recording.json` path.
pub fn auto_save_project(state: &SessionState) -> Result<String, String> {
    let audio = state
        .audio_paths
        .loopback
        .as_ref()
        .or(state.audio_paths.microphone.as_ref())
        .ok_or("Recording has no audio files")?;
    let path = folder_of(Path::new(audio))?.join(PROJECT_FILE);
    save_project(&path, state)?;
    Ok(path.to_string_lossy().into_owned())
}

/// The recording's folder, if `path` is a `recording.json` directly inside `recordings/`.
fn recording_folder(app: &tauri::AppHandle, path: &Path) -> Result<PathBuf, String> {
    let root = paths::recordings_dir(app)?;
    let dir = folder_of(path)?;
    if path.file_name().is_some_and(|n| n == PROJECT_FILE) && dir.parent() == Some(root.as_path()) {
        Ok(dir.to_path_buf())
    } else {
        Err(format!("Only recordings in {} can be deleted here", root.display()))
    }
}

/// Deletes a recording's folder (transcript and audio).
pub fn delete_project(app: &tauri::AppHandle, path: &Path) -> Result<(), String> {
    let dir = recording_folder(app, path)?;
    std::fs::remove_dir_all(dir).map_err(|e| e.to_string())
}

pub fn set_project_saved(path: &Path, saved: bool) -> Result<(), String> {
    patch_project(path, |file| {
        file.saved = saved;
        Ok(())
    })
}

/// Total size of the files in a folder, in bytes.
fn folder_size(dir: &Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| e.metadata().ok())
                .filter(|m| m.is_file())
                .map(|m| m.len())
                .sum()
        })
        .unwrap_or(0)
}

/// `recording.json` of every recording folder.
pub fn project_files(app: &tauri::AppHandle) -> Result<Vec<PathBuf>, String> {
    let root = paths::recordings_dir(app)?;
    let mut files = Vec::new();
    for entry in std::fs::read_dir(&root).map_err(|e| e.to_string())? {
        let file = entry.map_err(|e| e.to_string())?.path().join(PROJECT_FILE);
        if file.is_file() {
            files.push(file);
        }
    }
    Ok(files)
}

/// How long unsaved recordings stay, from Settings.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Audio is deleted after this many days.
    pub audio_days: u64,
    /// Audio is deleted sooner, oldest first, when unsaved recordings use more than this (0 = no limit).
    pub max_bytes: u64,
    /// Transcripts left without audio are deleted after this many days (0 = never).
    pub text_days: u64,
}

/// Cleans up unsaved recordings. When the audio's time is up, a recording with a transcript
/// keeps it and loses only the audio; one without goes completely. Recordings at `keep_paths`
/// (open in the app) and those waiting to be transcribed are left alone. Returns how many
/// recordings changed.
pub fn purge_old_recent(app: &tauri::AppHandle, limits: Limits, keep_paths: &[String]) -> Result<u32, String> {
    Ok(purge(project_files(app)?, limits, keep_paths, chrono::Utc::now().timestamp() as u64))
}

fn purge(files: Vec<PathBuf>, limits: Limits, keep_paths: &[String], now: u64) -> u32 {
    let older = |created: u64, days: u64| created < now.saturating_sub(days * 24 * 3600);
    let mut entries: Vec<(ProjectFile, u64, PathBuf)> = Vec::new();
    for path in files {
        if keep_paths.iter().any(|k| Path::new(k) == path) {
            continue;
        }
        let Some(file) = read_project_file(&path) else { continue };
        let waiting = file.transcription.as_ref().is_some_and(|j| j.error.is_none());
        if file.saved || waiting {
            continue;
        }
        let Ok(dir) = folder_of(&path) else { continue };
        let size = folder_size(dir);
        entries.push((file, size, path));
    }
    // Newest first, so the oldest go when space runs out.
    entries.sort_by(|a, b| b.0.state.created_at.cmp(&a.0.state.created_at));

    let mut changed = 0u32;
    let mut total = 0u64;
    for (file, size, path) in entries {
        let created = file.state.created_at;
        let text_expired = limits.text_days > 0 && older(created, limits.text_days);
        let audio_expired = older(created, limits.audio_days) || (limits.max_bytes > 0 && total + size > limits.max_bytes);
        let result = if file.state.audio_removed {
            if !text_expired {
                continue;
            }
            folder_of(&path).and_then(|dir| std::fs::remove_dir_all(dir).map_err(|e| e.to_string()))
        } else if !audio_expired {
            total += size;
            continue;
        } else if has_text(&file.state) && !text_expired {
            remove_audio(&path)
        } else {
            folder_of(&path).and_then(|dir| std::fs::remove_dir_all(dir).map_err(|e| e.to_string()))
        };
        match result {
            Ok(()) => changed += 1,
            Err(e) => log::warn!("[recordings] Could not clean up {}: {}", path.display(), e),
        }
    }
    changed
}

/// Deletes a recording's audio files and keeps its transcript.
fn remove_audio(path: &Path) -> Result<(), String> {
    let dir = folder_of(path)?;
    for name in [OTHERS_AUDIO, YOU_AUDIO] {
        match std::fs::remove_file(dir.join(name)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => {}
        }
    }
    patch_project(path, |file| {
        file.state.audio_paths = Default::default();
        file.state.audio_removed = true;
        Ok(())
    })
}

/// Metadata for the recordings overview.
#[derive(Debug, Clone, serde::Serialize)]
pub struct ProjectMeta {
    /// Folder name.
    pub name: String,
    /// Path of `recording.json`.
    pub path: String,
    pub title: Option<String>,
    pub guild_name: Option<String>,
    pub channel_name: Option<String>,
    /// Discord channel type: 1=dm, 2=guild_voice, 3=group_dm
    pub channel_type: Option<u8>,
    pub created_at: u64,
    pub saved: bool,
    pub duration_ms: u64,
    /// Everyone who spoke, most talk time first.
    pub speakers: Vec<String>,
    /// Everyone else in the call.
    pub others: Vec<String>,
    /// User ids of `speakers`, in the same order.
    pub speaker_ids: Vec<String>,
    /// Everyone in the call or speaking in it except you, by user id, with the name they show under.
    pub people: HashMap<String, String>,
    pub guild_id: Option<String>,
    pub channel_id: Option<String>,
    pub transcribed: bool,
    /// Only the transcript is left; the audio was deleted.
    pub audio_removed: bool,
    pub size_bytes: u64,
}

fn has_text(state: &SessionState) -> bool {
    state.transcript_texts.iter().any(|t| !t.trim().is_empty())
}

/// Recording length: from the others WAV (16 kHz mono 16-bit = 32 bytes/ms), else the last segment end.
fn duration_ms(dir: &Path, state: &SessionState) -> u64 {
    let from_audio = resolve_in(dir, &state.audio_paths.loopback)
        .and_then(|p| std::fs::metadata(p).ok())
        .map(|m| m.len().saturating_sub(44) / 32);
    from_audio.unwrap_or_else(|| state.segments.iter().map(|s| s.end_ms).max().unwrap_or(0))
}

/// User ids of everyone who spoke, most talk time first.
fn speaker_ids(state: &SessionState) -> Vec<String> {
    let mut talk: HashMap<&str, u64> = HashMap::new();
    for seg in &state.segments {
        *talk.entry(&seg.user_id).or_default() += seg.end_ms.saturating_sub(seg.start_ms);
    }
    let mut ids: Vec<(&str, u64)> = talk.into_iter().collect();
    ids.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    ids.into_iter().map(|(id, _)| id.to_string()).collect()
}

/// Everyone in the call except you, by user id: the participants (or, in older recordings,
/// the stored labels) and anyone who spoke.
fn others_ids(state: &SessionState) -> Vec<String> {
    let mut ids: Vec<String> = state
        .participants
        .keys()
        .chain(state.user_labels.keys())
        .chain(state.segments.iter().map(|s| &s.user_id))
        .filter(|id| Some(id.as_str()) != state.self_user_id.as_deref())
        .cloned()
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

pub fn list_projects_with_meta(app: &tauri::AppHandle) -> Result<Vec<ProjectMeta>, String> {
    let people = crate::people::load(app);
    let mut projects = Vec::new();
    for path in project_files(app)? {
        let Some(file) = read_project_file(&path) else { continue };
        let dir = folder_of(&path)?;
        let s = file.state;
        let name = |id: &str| crate::people::display_name(id, &s, &people);
        let speaker_ids = speaker_ids(&s);
        let others_ids = others_ids(&s);
        let mut others: Vec<String> = others_ids.iter().map(|id| name(id)).collect();
        others.sort();
        projects.push(ProjectMeta {
            name: dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            path: path.to_string_lossy().into_owned(),
            duration_ms: duration_ms(dir, &s),
            speakers: speaker_ids.iter().map(|id| name(id)).collect(),
            people: others_ids.iter().map(|id| (id.clone(), name(id))).collect(),
            others,
            speaker_ids,
            guild_id: s.guild_id.clone(),
            channel_id: s.channel_id.clone(),
            transcribed: has_text(&s),
            audio_removed: s.audio_removed,
            size_bytes: folder_size(dir),
            title: s.title,
            guild_name: s.guild_name,
            channel_name: s.channel_name,
            channel_type: s.channel_type,
            created_at: s.created_at,
            saved: file.saved,
        });
    }
    projects.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(projects)
}

fn others(user_labels: &HashMap<String, String>, self_user_id: Option<&str>) -> Vec<String> {
    let mut names: Vec<String> = user_labels
        .iter()
        .filter(|(id, _)| Some(id.as_str()) != self_user_id)
        .map(|(_, name)| name.clone())
        .collect();
    names.sort();
    names
}

/// Where a call happened, for its folder name: "Server - channel", "Call with Name", ...
pub fn place_name(
    guild: Option<&str>,
    channel: Option<&str>,
    channel_type: Option<u8>,
    user_labels: &HashMap<String, String>,
    self_user_id: Option<&str>,
) -> String {
    let channel = channel.filter(|c| !c.trim().is_empty());
    let others = others(user_labels, self_user_id);
    let with_others = (!others.is_empty()).then(|| format!("with {}", others.join(", ")));
    match (guild, channel_type) {
        (Some(g), _) => [Some(g), channel].into_iter().flatten().collect::<Vec<_>>().join(" - "),
        (None, Some(1)) => with_others.map_or("Direct call".into(), |w| format!("Call {w}")),
        (None, Some(3)) => channel
            .map(String::from)
            .or(with_others.map(|w| format!("Group call {w}")))
            .unwrap_or("Group call".into()),
        _ => channel.unwrap_or("Call").to_string(),
    }
}

/// Makes a text safe as a Windows folder name.
fn safe_folder_name(name: &str, max_chars: usize) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' } else { c })
        .take(max_chars)
        .collect();
    cleaned.trim().trim_end_matches('.').trim().to_string()
}

/// Creates the folder for a new recording: "2026-10-12 14.32 Call with Name" (local start time).
pub fn create_recording_dir(app: &tauri::AppHandle, place: &str) -> Result<PathBuf, String> {
    let root = paths::recordings_dir(app)?;
    let base = format!(
        "{} {}",
        chrono::Local::now().format("%Y-%m-%d %H.%M"),
        safe_folder_name(place, 80)
    );
    let base = base.trim().to_string();
    let mut dir = root.join(&base);
    let mut n = 2;
    while dir.exists() {
        dir = root.join(format!("{base} ({n})"));
        n += 1;
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn place_names() {
        let labels: HashMap<String, String> =
            [("1".to_string(), "Me".to_string()), ("2".to_string(), "Haaroon".to_string())].into();
        assert_eq!(place_name(None, None, Some(1), &labels, Some("1")), "Call with Haaroon");
        assert_eq!(place_name(Some("INF-252"), Some("General"), Some(2), &labels, Some("1")), "INF-252 - General");
        assert_eq!(place_name(None, Some(""), Some(3), &labels, Some("1")), "Group call with Haaroon");
        assert_eq!(place_name(None, None, Some(1), &HashMap::new(), None), "Direct call");
        assert_eq!(safe_folder_name("a/b: c. ", 80), "a_b_ c");
    }

    fn state_with(segments: &[(u64, u64)]) -> SessionState {
        let mut s: SessionState = serde_json::from_value(serde_json::json!({
            "session_id": "test", "created_at": 0, "guild_name": null, "guild_id": null,
            "channel_name": null, "channel_id": null, "self_user_id": null,
            "segments": [], "transcript_texts": [],
            "audio_paths": { "loopback": null, "microphone": null }
        }))
        .unwrap();
        s.segments = segments
            .iter()
            .map(|&(start_ms, end_ms)| crate::session::SessionSegment {
                start_ms,
                end_ms,
                user_id: "u".into(),
                speaker_name: None,
                unsure: false,
            })
            .collect();
        s.transcript_texts = vec![String::new(); segments.len()];
        s
    }

    fn temp_project() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("d-scribe-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(PROJECT_FILE)
    }

    fn text(start_ms: u64, end_ms: u64, text: &str) -> SegmentText {
        SegmentText { start_ms, end_ms, text: text.into(), unsure: false }
    }

    #[test]
    fn texts_land_on_segments_by_time_and_keep_the_saved_flag() {
        let path = temp_project();
        save_project(&path, &state_with(&[(0, 1000), (2000, 3000), (5000, 6000)])).unwrap();
        set_project_saved(&path, true).unwrap();
        // Meanwhile the first two segments were merged in the window.
        save_project(&path, &state_with(&[(0, 3000), (5000, 6000)])).unwrap();

        let placed = place_texts(&path, &[text(0, 1000, "gone"), text(5000, 6000, "kept")]).unwrap();

        assert_eq!(placed, vec![text(5000, 6000, "kept")]);
        let state = load_project(&path).unwrap();
        assert_eq!(state.transcript_texts, vec!["".to_string(), "kept".to_string()]);
        assert!(read_project_file(&path).unwrap().saved);
    }

    #[test]
    fn a_new_text_sets_and_clears_the_unsure_mark() {
        let path = temp_project();
        save_project(&path, &state_with(&[(0, 1000), (2000, 3000)])).unwrap();
        let unsure = || load_project(&path).unwrap().segments.iter().map(|s| s.unsure).collect::<Vec<_>>();

        place_texts(&path, &[SegmentText { unsure: true, ..text(0, 1000, "mumble") }]).unwrap();
        assert_eq!(unsure(), [true, false]);
        place_texts(&path, &[text(0, 1000, "clear")]).unwrap();
        assert_eq!(unsure(), [false, false]);
    }

    #[test]
    fn writers_on_one_file_wait_for_each_other() {
        let path = temp_project();
        let segments: Vec<(u64, u64)> = (0..40).map(|i| (i * 1000, i * 1000 + 500)).collect();
        save_project(&path, &state_with(&segments)).unwrap();
        let threads: Vec<_> = segments
            .iter()
            .map(|&(a, b)| {
                let path = path.clone();
                std::thread::spawn(move || place_texts(&path, &[text(a, b, &a.to_string())]).unwrap())
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let state = load_project(&path).unwrap();
        for (i, (a, _)) in segments.iter().enumerate() {
            assert_eq!(state.transcript_texts[i], a.to_string());
        }
    }

    const DAY: u64 = 24 * 3600;
    const NOW: u64 = 1000 * DAY;

    /// A recording made `days` ago with 1000 bytes in each audio file.
    fn recording(days: u64, text: &str) -> PathBuf {
        let path = temp_project();
        let dir = path.parent().unwrap().to_path_buf();
        let mut state = state_with(&[(0, 1000)]);
        state.created_at = NOW - days * DAY - 60;
        state.transcript_texts = vec![text.to_string()];
        state.audio_paths.loopback = Some(dir.join(OTHERS_AUDIO).to_string_lossy().into_owned());
        state.audio_paths.microphone = Some(dir.join(YOU_AUDIO).to_string_lossy().into_owned());
        for name in [OTHERS_AUDIO, YOU_AUDIO] {
            std::fs::write(dir.join(name), [0u8; 1000]).unwrap();
        }
        save_project(&path, &state).unwrap();
        path
    }

    fn has_audio(path: &Path) -> bool {
        path.with_file_name(OTHERS_AUDIO).exists() || path.with_file_name(YOU_AUDIO).exists()
    }

    const LIMITS: Limits = Limits { audio_days: 10, max_bytes: 0, text_days: 0 };

    #[test]
    fn the_transcript_stays_when_the_audio_expires() {
        let old = recording(11, "hello");
        let silent = recording(11, "");
        let fresh = recording(9, "hello");
        let saved = recording(11, "hello");
        set_project_saved(&saved, true).unwrap();
        let open = recording(11, "hello");
        let all = vec![old.clone(), silent.clone(), fresh.clone(), saved.clone(), open.clone()];
        let keep = [open.to_string_lossy().into_owned()];

        assert_eq!(purge(all.clone(), LIMITS, &keep, NOW), 2);
        assert!(!has_audio(&old));
        let state = load_project(&old).unwrap();
        assert!(state.audio_removed && state.audio_paths.loopback.is_none());
        assert_eq!(state.transcript_texts, ["hello"]);
        assert!(!silent.parent().unwrap().exists(), "nothing to keep without a transcript");
        assert!([&fresh, &saved, &open].iter().all(|p| has_audio(p)));

        // Nothing more to do the next time, however old, unless transcripts expire too.
        assert_eq!(purge(vec![old.clone()], LIMITS, &[], NOW + 500 * DAY), 0);
        let limits = Limits { text_days: 30, ..LIMITS };
        assert_eq!(purge(vec![old.clone()], limits, &[], NOW), 0);
        assert_eq!(purge(vec![old.clone()], limits, &[], NOW + 20 * DAY), 1);
        assert!(!old.parent().unwrap().exists());
    }

    #[test]
    fn running_out_of_space_takes_the_oldest_audio_first() {
        let newer = recording(1, "hello");
        let older = recording(2, "hello");
        let limits = Limits { max_bytes: 4000, ..LIMITS };
        assert_eq!(purge(vec![older.clone(), newer.clone()], limits, &[], NOW), 1);
        assert!(has_audio(&newer) && !has_audio(&older));
        assert!(older.exists());
    }

    #[test]
    fn a_recording_waiting_to_be_transcribed_keeps_its_audio() {
        let path = recording(11, "");
        let mut job = Job::new("medium.en".into(), None, None, None);
        set_job(&path, Some(&job)).unwrap();
        // The window saving its copy doesn't drop the job.
        save_project(&path, &load_project(&path).unwrap()).unwrap();
        assert_eq!(purge(vec![path.clone()], LIMITS, &[], NOW), 0);
        assert!(has_audio(&path));
        // One that failed doesn't hold on to it forever.
        job.error = Some("no model".into());
        set_job(&path, Some(&job)).unwrap();
        assert_eq!(purge(vec![path.clone()], LIMITS, &[], NOW), 1);
    }
}
