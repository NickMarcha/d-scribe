//! Recordings on disk: one folder per call under `recordings/`, holding `recording.json`
//! (segments, transcript, title, saved flag, AI results) and the audio files.

use crate::paths;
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
                placed.push(t.clone());
            }
        }
        Ok(())
    })?;
    Ok(placed)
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

/// Writes `state` to `path`, keeping the saved flag already on disk.
pub fn save_project(path: &Path, state: &SessionState) -> Result<(), String> {
    let dir = folder_of(path)?;
    let mut state = state.clone();
    state.audio_paths.loopback = relative_to(dir, &state.audio_paths.loopback);
    state.audio_paths.microphone = relative_to(dir, &state.audio_paths.microphone);
    if !path.exists() {
        return write_project_file(path, &ProjectFile { state, saved: false });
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

/// Delete unsaved recordings: first those older than `retention_days`, then the oldest until
/// the rest fit in `max_bytes` (0 = no size limit). Recordings at `keep_paths` (open in the
/// app) are never deleted.
pub fn purge_old_recent(
    app: &tauri::AppHandle,
    retention_days: u64,
    max_bytes: u64,
    keep_paths: &[String],
) -> Result<u32, String> {
    let cutoff = (chrono::Utc::now() - chrono::Duration::days(retention_days as i64)).timestamp() as u64;
    // (created_at, size, path), newest first
    let mut entries: Vec<(u64, u64, PathBuf)> = Vec::new();
    for path in project_files(app)? {
        if keep_paths.iter().any(|k| Path::new(k) == path) {
            continue;
        }
        let Some(file) = read_project_file(&path) else { continue };
        if file.saved {
            continue;
        }
        entries.push((file.state.created_at, folder_size(folder_of(&path)?), path));
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));

    let mut purged = 0u32;
    let mut total = 0u64;
    for (created, size, path) in entries {
        let over_size = max_bytes > 0 && total + size > max_bytes;
        if created < cutoff || over_size {
            if delete_project(app, &path).is_ok() {
                purged += 1;
            }
        } else {
            total += size;
        }
    }
    Ok(purged)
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
    pub size_bytes: u64,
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
            transcribed: s.transcript_texts.iter().any(|t| !t.trim().is_empty()),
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
        SegmentText { start_ms, end_ms, text: text.into() }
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
}
