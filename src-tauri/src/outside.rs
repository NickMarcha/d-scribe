//! Starting programs that aren't part of d-scribe (whisper-server, PipeWire's tools, the AI
//! command, the file manager and browser).
//!
//! An AppImage points variables like `LD_LIBRARY_PATH` and `PYTHONHOME` at its own files, and
//! programs of the system inherit them and fail to start against those older libraries. d-scribe
//! needs them itself (WebKit's helper processes), so they are taken out per command.

use std::ffi::OsStr;
use std::process::Command;

/// A command with the environment d-scribe was started with.
pub fn command(program: impl AsRef<OsStr>) -> Command {
    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    let mut cmd = Command::new(program);
    #[cfg(target_os = "linux")]
    if let Ok(appdir) = std::env::var("APPDIR") {
        let vars = std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)));
        for (key, value) in without_appdir(vars, &appdir) {
            match value {
                Some(v) => cmd.env(key, v),
                None => cmd.env_remove(key),
            };
        }
    }
    cmd
}

/// Opens a folder, file or web address in the system's own program.
#[tauri::command]
pub fn open_outside(target: String) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut child = command("xdg-open").arg(&target).spawn().map_err(|e| format!("Could not start xdg-open: {e}"))?;
        std::thread::spawn(move || child.wait());
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    tauri_plugin_opener::open_url(target, None::<&str>).map_err(|e| e.to_string())
}

/// Whether a package manager installed d-scribe and updates it, as the AUR package does. That
/// package has the .deb's program in it, which would otherwise try to update itself with dpkg.
#[tauri::command]
pub fn updated_by_package_manager() -> bool {
    // An AppImage updates itself, also next to an installed package.
    cfg!(target_os = "linux")
        && std::env::var_os("APPIMAGE").is_none()
        && std::path::Path::new("/usr/share/d-scribe/package-manager").exists()
}

/// The variables to change: paths inside the AppImage are taken out, and a variable with nothing
/// left is removed (None).
#[cfg(any(target_os = "linux", test))]
fn without_appdir(vars: impl Iterator<Item = (String, String)>, appdir: &str) -> Vec<(String, Option<String>)> {
    let inside = |path: &str| std::path::Path::new(path).starts_with(appdir);
    vars.filter_map(|(key, value)| {
        // Set by the AppImage's start script, but not a path.
        if key == "APPDIR" || key == "GTK_THEME" {
            return Some((key, None));
        }
        if !value.split(':').any(inside) {
            return None;
        }
        let rest: Vec<&str> = value.split(':').filter(|p| !p.is_empty() && !inside(p)).collect();
        Some((key, (!rest.is_empty()).then(|| rest.join(":"))))
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_the_appimage_out_of_the_environment() {
        let vars = [
            ("LD_LIBRARY_PATH", "/tmp/.mount_d/usr/lib/:/tmp/.mount_d/lib64/:"),
            ("PATH", "/tmp/.mount_d/usr/bin/:/usr/local/bin:/usr/bin"),
            ("PYTHONHOME", "/tmp/.mount_d/usr/"),
            ("GTK_THEME", "Adwaita:dark"),
            ("APPDIR", "/tmp/.mount_d"),
            ("HOME", "/home/sage"),
            ("OTHER", "/tmp/.mount_d2/x"),
        ];
        let changes = without_appdir(vars.iter().map(|(k, v)| (k.to_string(), v.to_string())), "/tmp/.mount_d");
        let expected = [
            ("LD_LIBRARY_PATH", None),
            ("PATH", Some("/usr/local/bin:/usr/bin")),
            ("PYTHONHOME", None),
            ("GTK_THEME", None),
            ("APPDIR", None),
        ];
        let expected: Vec<_> = expected.iter().map(|(k, v)| (k.to_string(), v.map(str::to_string))).collect();
        assert_eq!(changes, expected);
    }
}
