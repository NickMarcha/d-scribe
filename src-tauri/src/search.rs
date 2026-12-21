//! Search across every transcript. An in-memory copy of each recording's text, read again only
//! when its `recording.json` changed, so a search is a scan of memory. Fine up to a few thousand
//! recordings; past that, SQLite with FTS5 would take its place behind the same command.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;

/// One recording's text, as the index keeps it.
struct Entry {
    modified: SystemTime,
    created_at: u64,
    lines: Vec<Line>,
}

struct Line {
    index: usize,
    start_ms: u64,
    user_id: String,
    text: String,
    lower: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Match {
    /// The segment's position in the recording.
    pub index: usize,
    pub start_ms: u64,
    pub user_id: String,
    pub text: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct Hit {
    pub path: String,
    pub created_at: u64,
    /// The first matching lines, in order.
    pub matches: Vec<Match>,
    /// How many lines matched in all.
    pub total: usize,
}

static INDEX: Mutex<Option<HashMap<PathBuf, Entry>>> = Mutex::new(None);

/// The words of a query, lowercased. A line matches when it holds every one of them.
pub fn words(query: &str) -> Vec<String> {
    query.split_whitespace().map(str::to_lowercase).collect()
}

fn entry(path: &PathBuf, modified: SystemTime) -> Option<Entry> {
    let state = crate::project::load_project(path).ok()?;
    let lines = state
        .segments
        .iter()
        .zip(state.transcript_texts.iter())
        .enumerate()
        .filter(|(_, (_, t))| !t.trim().is_empty())
        .map(|(index, (s, t))| Line {
            index,
            start_ms: s.start_ms,
            user_id: s.user_id.clone(),
            text: t.trim().to_string(),
            lower: t.to_lowercase(),
        })
        .collect();
    Some(Entry { modified, created_at: state.created_at, lines })
}

/// Brings the index up to date with the files on disk: reads new and changed recordings, drops deleted ones.
fn refresh(index: &mut HashMap<PathBuf, Entry>, files: Vec<PathBuf>) {
    let mut seen = std::collections::HashSet::new();
    for path in files {
        let Ok(modified) = std::fs::metadata(&path).and_then(|m| m.modified()) else { continue };
        seen.insert(path.clone());
        if index.get(&path).is_some_and(|e| e.modified == modified) {
            continue;
        }
        match entry(&path, modified) {
            Some(e) => {
                index.insert(path, e);
            }
            None => {
                index.remove(&path);
            }
        }
    }
    index.retain(|path, _| seen.contains(path));
}

/// Recordings with lines holding every word of the query, newest first, at most `per_recording`
/// lines each.
fn find(index: &HashMap<PathBuf, Entry>, query: &str, per_recording: usize) -> Vec<Hit> {
    let words = words(query);
    if words.is_empty() {
        return vec![];
    }
    let mut hits: Vec<Hit> = index
        .iter()
        .filter_map(|(path, e)| {
            let found: Vec<&Line> = e.lines.iter().filter(|l| words.iter().all(|w| l.lower.contains(w.as_str()))).collect();
            if found.is_empty() {
                return None;
            }
            Some(Hit {
                path: path.to_string_lossy().into_owned(),
                created_at: e.created_at,
                total: found.len(),
                matches: found
                    .into_iter()
                    .take(per_recording)
                    .map(|l| Match { index: l.index, start_ms: l.start_ms, user_id: l.user_id.clone(), text: l.text.clone() })
                    .collect(),
            })
        })
        .collect();
    hits.sort_by(|a, b| b.created_at.cmp(&a.created_at).then_with(|| a.path.cmp(&b.path)));
    hits
}

/// Searches every recording's transcript.
pub fn search(app: &tauri::AppHandle, query: &str, per_recording: usize) -> Result<Vec<Hit>, String> {
    let files = crate::project::project_files(app)?;
    let mut guard = INDEX.lock().map_err(|e| e.to_string())?;
    let index = guard.get_or_insert_with(HashMap::new);
    refresh(index, files);
    Ok(find(index, query, per_recording))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(index: usize, user: &str, text: &str) -> Line {
        Line { index, start_ms: index as u64 * 1000, user_id: user.into(), text: text.into(), lower: text.to_lowercase() }
    }

    fn index() -> HashMap<PathBuf, Entry> {
        let mut index = HashMap::new();
        index.insert(
            PathBuf::from("old"),
            Entry { modified: SystemTime::UNIX_EPOCH, created_at: 1, lines: vec![line(0, "a", "We should ship the release on Friday")] },
        );
        index.insert(
            PathBuf::from("new"),
            Entry {
                modified: SystemTime::UNIX_EPOCH,
                created_at: 2,
                lines: vec![line(0, "b", "Friday works"), line(2, "a", "Then the RELEASE is friday"), line(3, "b", "Release notes too")],
            },
        );
        index
    }

    #[test]
    fn every_word_must_be_in_the_line_in_any_order_and_case() {
        let hits = find(&index(), "friday Release", 10);
        assert_eq!(hits.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["new", "old"]);
        assert_eq!(hits[0].matches.iter().map(|m| m.index).collect::<Vec<_>>(), [2]);
        assert_eq!(hits[0].matches[0].text, "Then the RELEASE is friday");
    }

    #[test]
    fn lines_per_recording_are_capped_but_counted() {
        let hits = find(&index(), "friday", 1);
        assert_eq!(hits[0].path, "new");
        assert_eq!(hits[0].matches.len(), 1);
        assert_eq!(hits[0].total, 2);
    }

    #[test]
    fn an_empty_query_finds_nothing() {
        assert!(find(&index(), "  ", 10).is_empty());
    }

    #[test]
    fn the_index_follows_the_files() {
        let dir = std::env::temp_dir().join(format!("dscribe-search-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("recording.json");
        let state = serde_json::json!({
            "session_id": "s", "created_at": 5, "user_labels": {}, "audio_paths": {},
            "segments": [{ "start_ms": 0, "end_ms": 1000, "user_id": "a" }],
            "transcript_texts": ["hello there"],
        });
        std::fs::write(&file, state.to_string()).unwrap();

        let mut index = HashMap::new();
        refresh(&mut index, vec![file.clone()]);
        assert_eq!(find(&index, "hello", 10).len(), 1);

        refresh(&mut index, vec![]);
        assert!(find(&index, "hello", 10).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
