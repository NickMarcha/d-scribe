//! People you have been in calls with: `people.json` in the app data folder, keyed by Discord
//! user id, and the one rule for the name a person shows under (`display_name`).

use crate::session::SessionState;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

/// Someone in a call as Discord described them then. Stored per recording, so an old recording
/// keeps the names and picture of its day.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Participant {
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub global_name: Option<String>,
    /// Server nickname in that call's server.
    #[serde(default)]
    pub nick: Option<String>,
    /// Avatar hash.
    #[serde(default)]
    pub avatar: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Person {
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub global_name: Option<String>,
    /// Server nickname by server id.
    #[serde(default)]
    pub nicks: HashMap<String, String>,
    #[serde(default)]
    pub avatar: Option<String>,
    /// The name you gave them. Never written by Discord updates.
    #[serde(default)]
    pub alias: Option<String>,
    #[serde(default)]
    pub first_seen: u64,
    #[serde(default)]
    pub last_seen: u64,
    /// Your own account: kept for its name and picture, left out of the People list.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub you: bool,
}

pub type People = HashMap<String, Person>;

static LOCK: Mutex<()> = Mutex::new(());

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::app_data_dir(app)?.join("people.json"))
}

fn read(path: &Path) -> People {
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
            log::warn!("people.json could not be read: {e}");
            People::new()
        }),
        Err(_) => People::new(),
    }
}

fn write(path: &Path, people: &People) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(people).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

pub fn load(app: &AppHandle) -> People {
    let _guard = LOCK.lock().unwrap();
    file(app).map(|p| read(&p)).unwrap_or_default()
}

/// Changes `people.json` under its lock and tells every window when something changed.
fn update(app: &AppHandle, f: impl FnOnce(&mut People) -> bool) -> Result<(), String> {
    let path = file(app)?;
    let changed = {
        let _guard = LOCK.lock().unwrap();
        let mut people = read(&path);
        let changed = f(&mut people);
        if changed {
            write(&path, &people)?;
        }
        changed
    };
    if changed {
        let _ = app.emit("people-changed", ());
    }
    Ok(())
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Applies what Discord says about these people (names, nickname in `guild_id`, avatar).
/// Returns true when anything changed.
pub fn apply_seen(
    people: &mut People,
    seen: &HashMap<String, Participant>,
    guild_id: Option<&str>,
    self_id: Option<&str>,
    at: u64,
) -> bool {
    let mut changed = false;
    for (id, p) in seen {
        let person = people.entry(id.clone()).or_insert_with(|| {
            changed = true;
            Person { first_seen: at, ..Person::default() }
        });
        let before = person.clone();
        if p.username.is_some() {
            person.username = p.username.clone();
        }
        if p.global_name.is_some() {
            person.global_name = p.global_name.clone();
        }
        if p.avatar.is_some() {
            person.avatar = p.avatar.clone();
        }
        if let (Some(guild), Some(nick)) = (guild_id, &p.nick) {
            person.nicks.insert(guild.to_string(), nick.clone());
        }
        person.you = Some(id.as_str()) == self_id;
        if *person != before || person.last_seen == 0 {
            person.last_seen = at;
            changed = true;
        }
    }
    changed
}

/// Records the people in a call, you marked as `you`. Called when a recording starts and when
/// someone new shows up.
pub fn seen(app: &AppHandle, seen: &HashMap<String, Participant>, guild_id: Option<&str>, self_id: Option<&str>) {
    if seen.is_empty() {
        return;
    }
    if let Err(e) = update(app, |people| apply_seen(people, seen, guild_id, self_id, now())) {
        log::warn!("Could not update people.json: {e}");
    }
}

/// Sets or clears (empty) the name you gave someone.
pub fn set_alias(app: &AppHandle, user_id: &str, alias: &str) -> Result<(), String> {
    let alias = alias.trim();
    update(app, |people| {
        let person = people.entry(user_id.to_string()).or_default();
        let next = (!alias.is_empty()).then(|| alias.to_string());
        let changed = person.alias != next;
        person.alias = next;
        changed
    })
}

fn non_empty(s: &Option<String>) -> Option<&str> {
    s.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

/// The name someone shows under in a recording, in this order: the name given in this recording,
/// the name you gave them, their nickname in that call, their display name, their username, the
/// name the recording stored, their id. `src/people.ts` follows the same order
/// (both are tested against `tests/people_cases.json`).
pub fn display_name(user_id: &str, state: &SessionState, people: &People) -> String {
    let part = state.participants.get(user_id);
    let person = people.get(user_id);
    let stored = state
        .user_labels
        .get(user_id)
        .cloned()
        .or_else(|| state.segments.iter().find(|s| s.user_id == user_id).and_then(|s| s.speaker_name.clone()));
    state
        .speaker_aliases
        .get(user_id)
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| person.and_then(|p| non_empty(&p.alias)))
        .or_else(|| part.and_then(|p| non_empty(&p.nick)))
        .or_else(|| part.and_then(|p| non_empty(&p.global_name)))
        .or_else(|| person.and_then(|p| non_empty(&p.global_name)))
        .or_else(|| part.and_then(|p| non_empty(&p.username)))
        .or_else(|| person.and_then(|p| non_empty(&p.username)))
        .or_else(|| non_empty(&stored))
        .unwrap_or(user_id)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Case {
        name: String,
        user_id: String,
        #[serde(default)]
        people: People,
        recording: serde_json::Value,
        expected: String,
    }

    fn recording(extra: serde_json::Value) -> SessionState {
        let mut base = serde_json::json!({
            "session_id": "x", "created_at": 0, "guild_name": null, "guild_id": null,
            "channel_name": null, "channel_id": null, "self_user_id": "100",
            "segments": [], "transcript_texts": [], "audio_paths": {}
        });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        serde_json::from_value(base).unwrap()
    }

    #[test]
    fn names_follow_the_shared_cases() {
        let cases: Vec<Case> = serde_json::from_str(include_str!("../../tests/people_cases.json")).unwrap();
        for case in cases {
            let state = recording(case.recording);
            assert_eq!(display_name(&case.user_id, &state, &case.people), case.expected, "{}", case.name);
        }
    }

    #[test]
    fn seen_updates_names_and_keeps_the_alias() {
        let mut people = People::new();
        let mut seen = HashMap::new();
        seen.insert(
            "201".to_string(),
            Participant { username: Some("alex_b".into()), global_name: Some("Alex".into()), nick: Some("Ops Alex".into()), avatar: None },
        );
        assert!(apply_seen(&mut people, &seen, Some("g1"), Some("100"), 10));
        people.get_mut("201").unwrap().alias = Some("Alexander".into());
        assert!(!apply_seen(&mut people, &seen, Some("g1"), Some("100"), 20), "nothing new");
        seen.get_mut("201").unwrap().global_name = Some("Lex".into());
        assert!(apply_seen(&mut people, &seen, Some("g1"), Some("100"), 30));
        let p = &people["201"];
        assert_eq!(p.global_name.as_deref(), Some("Lex"));
        assert_eq!(p.alias.as_deref(), Some("Alexander"));
        assert_eq!(p.nicks.get("g1").map(String::as_str), Some("Ops Alex"));
        assert_eq!((p.first_seen, p.last_seen), (10, 30));
        assert!(!p.you);

        seen.insert("100".to_string(), Participant { username: Some("me".into()), ..Participant::default() });
        assert!(apply_seen(&mut people, &seen, None, Some("100"), 40));
        assert!(people["100"].you, "your own account is kept, marked as you");
    }
}
