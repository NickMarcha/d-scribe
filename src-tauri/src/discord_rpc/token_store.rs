//! The Discord logins d-scribe keeps, one per account. Discord only accepts the login of the
//! account that is active in it, so switching accounts in Discord needs the other one's.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

/// How d-scribe signs in as one account.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Login {
    /// The Discord app the login was made with.
    pub client_id: String,
    pub refresh_token: String,
    /// The account's name, for showing the list.
    #[serde(default)]
    pub username: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Logins {
    /// By Discord user id.
    #[serde(default)]
    accounts: BTreeMap<String, Login>,
}

static LOCK: Mutex<()> = Mutex::new(());

fn read(path: &Path) -> Result<Logins, String> {
    if !path.exists() {
        return Ok(Logins::default());
    }
    let json = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&json).map_err(|e| format!("Could not read the saved Discord logins: {e}"))
}

fn update(path: &Path, change: impl FnOnce(&mut Logins)) -> Result<(), String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut logins = read(path)?;
    change(&mut logins);
    let json = serde_json::to_string_pretty(&logins).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Every saved login, by user id.
pub fn load_logins(path: &Path) -> Result<BTreeMap<String, Login>, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    Ok(read(path)?.accounts)
}

pub fn save_login(path: &Path, user_id: &str, login: Login) -> Result<(), String> {
    update(path, |l| {
        l.accounts.insert(user_id.to_string(), login);
    })
}

pub fn forget_login(path: &Path, user_id: &str) -> Result<(), String> {
    update(path, |l| {
        l.accounts.remove(user_id);
    })
}
