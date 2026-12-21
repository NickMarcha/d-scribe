//! Profile pictures and server icons, downloaded once into `cache/` in the app data folder:
//! `cache/avatars/{user_id}/{hash}.png` (one file per picture, so an old recording keeps the
//! picture of its day) and `cache/guilds/{guild_id}.png` (with the icon's URL beside it in
//! `{guild_id}.url`, so a new icon replaces the old one). A failed download is tried again the
//! next time the person or server shows up. The window shows initials until a file exists.

use crate::people::Participant;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter};

/// Paths being downloaded right now, so a picture is fetched once even when asked twice.
static IN_FLIGHT: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

/// Discord ids and hashes are letters, digits and `_` (animated avatars start with `a_`).
/// Anything else is refused, so a value can never point outside the cache.
fn safe(part: &str) -> bool {
    !part.is_empty() && part.len() <= 64 && part.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(crate::paths::app_data_dir(app)?.join("cache"))
}

pub fn avatar_file(cache: &Path, user_id: &str, hash: &str) -> Option<PathBuf> {
    (safe(user_id) && safe(hash)).then(|| cache.join("avatars").join(user_id).join(format!("{hash}.png")))
}

pub fn guild_icon_file(cache: &Path, guild_id: &str) -> Option<PathBuf> {
    safe(guild_id).then(|| cache.join("guilds").join(format!("{guild_id}.png")))
}

/// Discord's icon URLs end in `.webp` or `.png` (sometimes with a query); ask for a small PNG.
fn png_url(url: &str) -> String {
    let base = url.split('?').next().unwrap_or(url);
    let stem = match base.rfind('.') {
        Some(dot) if dot > base.rfind('/').unwrap_or(0) => &base[..dot],
        _ => base,
    };
    format!("{stem}.png?size=64")
}

async fn download(url: &str, path: &Path) -> Result<(), String> {
    let response = reqwest::Client::new()
        .get(url)
        .timeout(std::time::Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("{} answered {}", url, response.status()));
    }
    let bytes = response.bytes().await.map_err(|e| e.to_string())?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("png.tmp");
    std::fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Downloads `url` to `path` unless it is there or already on its way. True when a file was written.
async fn fetch_once(url: &str, path: PathBuf) -> Result<bool, String> {
    if path.exists() {
        return Ok(false);
    }
    if !IN_FLIGHT.lock().unwrap().get_or_insert_with(HashSet::new).insert(path.clone()) {
        return Ok(false);
    }
    let result = download(url, &path).await;
    IN_FLIGHT.lock().unwrap().get_or_insert_with(HashSet::new).remove(&path);
    result.map(|_| true)
}

/// The picture for `user_id` with avatar `hash`. True when it was downloaded now.
pub async fn fetch_avatar(cache: &Path, cdn: &str, user_id: &str, hash: &str) -> Result<bool, String> {
    let Some(path) = avatar_file(cache, user_id, hash) else { return Ok(false) };
    fetch_once(&format!("{cdn}/avatars/{user_id}/{hash}.png?size=64"), path).await
}

/// A server's icon from `icon_url`. Downloaded again when the URL changes. True when written now.
pub async fn fetch_guild_icon(cache: &Path, guild_id: &str, icon_url: &str) -> Result<bool, String> {
    let Some(path) = guild_icon_file(cache, guild_id) else { return Ok(false) };
    let url_file = path.with_extension("url");
    if std::fs::read_to_string(&url_file).ok().as_deref() == Some(icon_url) && path.exists() {
        return Ok(false);
    }
    let _ = std::fs::remove_file(&path);
    let written = fetch_once(&png_url(icon_url), path).await?;
    if written {
        std::fs::write(&url_file, icon_url).map_err(|e| e.to_string())?;
    }
    Ok(written)
}

/// Fetches in the background the pictures of these people that aren't cached yet, and tells
/// the windows (`images-changed`) when one arrives.
pub fn fetch_avatars(app: &AppHandle, people: &HashMap<String, Participant>) {
    let Ok(cache) = cache_dir(app) else { return };
    let cdn = crate::discord_rpc::fake::cdn_base();
    for (id, p) in people {
        let Some(hash) = p.avatar.clone() else { continue };
        if avatar_file(&cache, id, &hash).map_or(true, |f| f.exists()) {
            continue;
        }
        let (app, cache, cdn, id) = (app.clone(), cache.clone(), cdn.clone(), id.clone());
        tauri::async_runtime::spawn(async move {
            match fetch_avatar(&cache, &cdn, &id, &hash).await {
                Ok(true) => {
                    let _ = app.emit("images-changed", ());
                }
                Ok(false) => {}
                Err(e) => log::info!("Profile picture for {id} not downloaded: {e}"),
            }
        });
    }
}

/// Fetches a server's icon in the background when it is new or changed.
pub fn fetch_guild(app: &AppHandle, guild_id: &str, icon_url: &str) {
    static DONE: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);
    {
        let mut done = DONE.lock().unwrap();
        let done = done.get_or_insert_with(HashMap::new);
        if done.get(guild_id).map(String::as_str) == Some(icon_url) {
            return;
        }
        done.insert(guild_id.to_string(), icon_url.to_string());
    }
    let Ok(cache) = cache_dir(app) else { return };
    let (app, guild_id, icon_url) = (app.clone(), guild_id.to_string(), icon_url.to_string());
    tauri::async_runtime::spawn(async move {
        match fetch_guild_icon(&cache, &guild_id, &icon_url).await {
            Ok(true) => {
                let _ = app.emit("images-changed", ());
            }
            Ok(false) => {}
            Err(e) => log::info!("Server icon for {guild_id} not downloaded: {e}"),
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use fake_discord::{scenario::Scenario, FakeDiscord, PICTURE};

    fn temp_cache(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dscribe-images-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn refuses_ids_that_leave_the_cache() {
        let cache = Path::new("cache");
        assert!(avatar_file(cache, "201", "a_1b2c").is_some());
        assert!(avatar_file(cache, "..", "x").is_none());
        assert!(avatar_file(cache, "201", "../../x").is_none());
        assert!(guild_icon_file(cache, "300/..").is_none());
    }

    #[test]
    fn asks_for_a_small_png() {
        assert_eq!(png_url("https://cdn.discordapp.com/icons/1/abc.webp"), "https://cdn.discordapp.com/icons/1/abc.png?size=64");
        assert_eq!(png_url("https://cdn.discordapp.com/icons/1/abc.png?size=128"), "https://cdn.discordapp.com/icons/1/abc.png?size=64");
    }

    #[tokio::test]
    async fn downloads_once_and_retries_after_a_failure() {
        let fake = FakeDiscord::new(Scenario::default());
        let cdn = format!("http://{}", fake.serve_http("127.0.0.1:0").unwrap());
        let cache = temp_cache("avatar");

        assert!(fetch_avatar(&cache, &cdn, "201", "a1").await.unwrap(), "downloaded");
        assert_eq!(std::fs::read(avatar_file(&cache, "201", "a1").unwrap()).unwrap(), PICTURE);
        assert!(!fetch_avatar(&cache, &cdn, "201", "a1").await.unwrap(), "cached");
        assert_eq!(fake.commands().iter().filter(|c| c.starts_with("GET /avatars/")).count(), 1);

        // Nothing listening: no file, so the next time they show up it is tried again.
        let down = "http://127.0.0.1:9";
        assert!(fetch_avatar(&cache, down, "202", "b2").await.is_err());
        assert!(!avatar_file(&cache, "202", "b2").unwrap().exists());
        assert!(fetch_avatar(&cache, &cdn, "202", "b2").await.unwrap());
        let _ = std::fs::remove_dir_all(&cache);
    }

    #[tokio::test]
    async fn a_new_server_icon_replaces_the_old_one() {
        let fake = FakeDiscord::new(Scenario::default());
        let base = format!("http://{}", fake.serve_http("127.0.0.1:0").unwrap());
        let cache = temp_cache("guild");

        assert!(fetch_guild_icon(&cache, "300", &format!("{base}/icons/300/one.webp")).await.unwrap());
        assert!(!fetch_guild_icon(&cache, "300", &format!("{base}/icons/300/one.webp")).await.unwrap(), "same icon");
        assert!(fetch_guild_icon(&cache, "300", &format!("{base}/icons/300/two.webp")).await.unwrap(), "changed");
        assert!(fake.commands().contains(&"GET /icons/300/two.png".to_string()));
        let _ = std::fs::remove_dir_all(&cache);
    }
}
