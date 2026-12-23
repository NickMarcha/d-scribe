//! Discord IPC on Linux and macOS: Unix sockets named `discord-ipc-0` to `-9`.
//!
//! Discord puts them in `$XDG_RUNTIME_DIR` (Linux) or `$TMPDIR` (macOS). The Flatpak and Snap
//! builds use a subfolder there. Without `XDG_RUNTIME_DIR` (e.g. started outside a desktop
//! session) Linux falls back to `/run/user/<uid>`.

use log::debug;
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use tokio::net::UnixStream;

/// Subfolders of the base folders where packaged Discord builds put their sockets.
const SUBFOLDERS: &[&str] = &[
    "",
    "app/com.discordapp.Discord",
    "app/com.discordapp.DiscordCanary",
    "app/com.discordapp.DiscordPTB",
    "snap.discord",
    "snap.discord-canary",
];

fn base_folders() -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"]
        .iter()
        .filter_map(|v| std::env::var_os(v))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .collect();
    if cfg!(target_os = "linux") {
        if let Ok(meta) = std::fs::metadata("/proc/self") {
            bases.push(PathBuf::from(format!("/run/user/{}", meta.uid())));
        }
    }
    bases.push(PathBuf::from("/tmp"));
    bases
}

/// Socket paths to try, in order: discord-ipc-0 in every folder first, then -1, and so on.
fn candidates(bases: &[PathBuf]) -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = Vec::new();
    for base in bases {
        for sub in SUBFOLDERS {
            let folder = if sub.is_empty() { base.clone() } else { base.join(sub) };
            if !folders.contains(&folder) {
                folders.push(folder);
            }
        }
    }
    (0..10).flat_map(|i| folders.iter().map(move |f| f.join(format!("discord-ipc-{}", i)))).collect()
}

fn is_socket(path: &Path) -> bool {
    std::fs::metadata(path).map(|m| m.file_type().is_socket()).unwrap_or(false)
}

/// Opens the first Discord socket that answers. Returns its path and the connection.
pub async fn connect() -> Result<(String, UnixStream), String> {
    for path in candidates(&base_folders()).into_iter().filter(|p| is_socket(p)) {
        match UnixStream::connect(&path).await {
            Ok(stream) => return Ok((path.to_string_lossy().into_owned(), stream)),
            // A socket left behind by a Discord that crashed refuses connections.
            Err(e) => debug!("[discord-rpc] IPC socket {} failed: {}", path.display(), e),
        }
    }
    Err("Could not connect to Discord. Is the Discord desktop app running?".into())
}

/// Opens a given socket, e.g. `$XDG_RUNTIME_DIR/d-scribe-fake-discord`.
pub async fn connect_to(path: &str) -> Result<UnixStream, String> {
    UnixStream::connect(path)
        .await
        .map_err(|e| format!("Could not connect to {}: {}", path, e))
}

pub fn exists(path: &str) -> bool {
    is_socket(Path::new(path))
}

/// Discord desktop is running if one of its sockets exists. Doesn't connect.
pub fn discord_running() -> bool {
    candidates(&base_folders()).iter().any(|p| is_socket(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tries_every_folder_for_ipc_0_first() {
        let paths = candidates(&[PathBuf::from("/run/user/1000"), PathBuf::from("/tmp"), PathBuf::from("/run/user/1000")]);
        let s: Vec<String> = paths.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        assert_eq!(s[0], "/run/user/1000/discord-ipc-0");
        assert_eq!(s[1], "/run/user/1000/app/com.discordapp.Discord/discord-ipc-0");
        assert!(s.contains(&"/run/user/1000/snap.discord/discord-ipc-0".to_string()));
        assert!(s.contains(&"/tmp/discord-ipc-0".to_string()));
        // The duplicate base isn't tried twice.
        assert_eq!(s.iter().filter(|p| *p == "/run/user/1000/discord-ipc-0").count(), 1);
        let first_ipc_1 = s.iter().position(|p| p.ends_with("discord-ipc-1")).unwrap();
        assert!(s[..first_ipc_1].iter().all(|p| p.ends_with("discord-ipc-0")));
        assert_eq!(s.len(), 2 * SUBFOLDERS.len() * 10);
    }

    #[test]
    fn a_plain_file_is_not_a_socket() {
        let file = std::env::temp_dir().join(format!("d-scribe-test-{}", uuid::Uuid::new_v4()));
        std::fs::write(&file, "").unwrap();
        assert!(!exists(file.to_str().unwrap()));
        let _ = std::fs::remove_file(file);
    }
}
