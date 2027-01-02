//! whisper.cpp engine: downloaded on demand into app data, or the system's own whisper-server
//! (e.g. Arch's `whisper-cpp`, with GPU support from `ggml-vulkan` / `ggml-cuda`). Run as a local
//! server so the model is loaded once per transcription instead of once per segment.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use super::model_download::without_timestamps;
use super::wav_extract::split_wav;

/// Pinned whisper.cpp build. Every archive has whisper-server and the ggml libraries in one
/// folder. On a bump, the `engine` workflow builds the Vulkan engines for the new build and
/// writes the SHA256 values into `asset`.
const RELEASE: &str = "b5907";

/// A downloadable engine build for this system.
struct Asset {
    url: String,
    /// SHA256 of the archive, checked after download.
    sha256: &'static str,
}

/// The engine builds for this system. A kind without one isn't offered.
#[cfg(windows)]
fn asset(kind: EngineKind) -> Option<Asset> {
    let (url, sha256) = match kind {
        EngineKind::System => return None,
        EngineKind::Cpu => (
            format!("https://github.com/ggml-org/whisper.cpp/releases/download/{RELEASE}/whisper-bin-x64.zip"),
            "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
        ),
        EngineKind::Cuda => (
            format!("https://github.com/ggml-org/whisper.cpp/releases/download/{RELEASE}/whisper-bin-win-cuda-12.4.0-x64.zip"),
            "34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039",
        ),
        EngineKind::Vulkan => (
            format!("https://github.com/NickMarcha/d-scribe/releases/download/engine-{RELEASE}/whisper-bin-win-vulkan-x64.zip"),
            "b02330491b0a41316f633739d77fc67f1e0fc30ccf456e562d786262c185bb1c",
        ),
    };
    Some(Asset { url, sha256 })
}

/// These run on glibc 2.34 or newer (Ubuntu 22.04, Debian 12, Fedora 36).
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
fn asset(kind: EngineKind) -> Option<Asset> {
    let (url, sha256) = match kind {
        // whisper.cpp has no Linux CUDA build; NVIDIA cards run the Vulkan one.
        EngineKind::System | EngineKind::Cuda => return None,
        EngineKind::Cpu => (
            format!("https://github.com/ggml-org/whisper.cpp/releases/download/{RELEASE}/whisper-bin-ubuntu-x64.tar.gz"),
            "a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd",
        ),
        EngineKind::Vulkan => (
            format!("https://github.com/NickMarcha/d-scribe/releases/download/engine-{RELEASE}/whisper-bin-linux-vulkan-x64.tar.gz"),
            "0a0eea432a8c3806dfb2ec03f47cee4d2461f74784a6a6659f6bca0cae0f210e",
        ),
    };
    Some(Asset { url, sha256 })
}

/// No builds for this system.
#[cfg(not(any(windows, all(target_os = "linux", target_arch = "x86_64"))))]
fn asset(_kind: EngineKind) -> Option<Asset> {
    None
}

/// Whether the drivers each GPU engine needs are installed: (NVIDIA/CUDA, Vulkan).
#[cfg(windows)]
pub fn gpu_drivers() -> (bool, bool) {
    let system32 = Path::new(r"C:\Windows\System32");
    (system32.join("nvcuda.dll").exists(), system32.join("vulkan-1.dll").exists())
}

/// Vulkan's loader, which comes with every distribution's graphics drivers. CUDA isn't offered.
#[cfg(not(windows))]
pub fn gpu_drivers() -> (bool, bool) {
    let folders = ["/usr/lib", "/usr/lib64", "/usr/lib/x86_64-linux-gnu", "/lib64", "/lib/x86_64-linux-gnu"];
    (false, folders.iter().any(|dir| Path::new(dir).join("libvulkan.so.1").exists()))
}

/// The server executable inside an engine folder.
fn server_exe() -> String {
    format!("whisper-server{}", std::env::consts::EXE_SUFFIX)
}

/// Files kept when unpacking an engine: the executables and their shared libraries.
fn is_engine_file(name: &str) -> bool {
    let lib = std::env::consts::DLL_SUFFIX;
    name == server_exe()
        || name == format!("whisper-cli{}", std::env::consts::EXE_SUFFIX)
        || name.ends_with(lib)
        // Versioned Linux libraries: libggml.so.1
        || (lib == ".so" && name.contains(".so."))
}

/// What to tell people on a system with nothing to download.
pub const INSTALL_HINT: &str = "No transcription engine found. Install whisper.cpp, or use a remote model.";

/// The folder of the `whisper-server` on PATH. Not used on Windows, where the engines are
/// downloaded.
fn system_dir() -> Option<PathBuf> {
    if cfg!(windows) {
        return None;
    }
    #[cfg(not(test))]
    let path = std::env::var_os("PATH")?;
    // Tests see only the PATH they set, not whatever is installed on the machine.
    #[cfg(test)]
    let path = tests::PATH.with(|p| p.borrow().clone())?;
    std::env::split_paths(&path).find(|dir| dir.join(server_exe()).is_file())
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum EngineKind {
    /// The whisper-server installed on the system (not on Windows). Its version isn't pinned, so
    /// the fields we read are checked when it answers.
    System,
    Cpu,
    /// NVIDIA GPU (CUDA 12.4 runtime included in the zip).
    Cuda,
    /// Any GPU with a Vulkan driver (AMD, Intel, NVIDIA). Built by this repo's `engine`
    /// workflow, since whisper.cpp doesn't publish Vulkan builds. Falls back to CPU.
    Vulkan,
}

impl EngineKind {
    /// Order used when the engine setting is "auto": the system's own first (installing it was
    /// a choice), then the downloads, fastest first.
    pub const ALL: [EngineKind; 4] = [EngineKind::System, EngineKind::Cuda, EngineKind::Vulkan, EngineKind::Cpu];

    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "system" => Ok(Self::System),
            "cpu" => Ok(Self::Cpu),
            "cuda" => Ok(Self::Cuda),
            "vulkan" => Ok(Self::Vulkan),
            _ => Err(format!("Unknown engine: {}", s)),
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::System => "system",
            Self::Cpu => "cpu",
            Self::Cuda => "cuda",
            Self::Vulkan => "vulkan",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::System => "installed whisper.cpp",
            Self::Cpu => "CPU",
            Self::Cuda => "NVIDIA GPU",
            Self::Vulkan => "GPU (Vulkan)",
        }
    }

    /// The engines that can be downloaded on this system, fastest first.
    pub fn available() -> Vec<EngineKind> {
        Self::ALL.into_iter().filter(|k| asset(*k).is_some()).collect()
    }
}

/// The folder with the engine's whisper-server. For the system engine that's where it is on
/// PATH (a folder that doesn't exist when there is none).
pub fn engine_dir(engines_root: &Path, kind: EngineKind) -> PathBuf {
    match kind {
        EngineKind::System => system_dir().unwrap_or_else(|| engines_root.join("system-not-installed")),
        _ => engines_root.join(format!("{}-{}", kind.name(), RELEASE)),
    }
}

pub fn is_installed(engines_root: &Path, kind: EngineKind) -> bool {
    engine_dir(engines_root, kind).join(server_exe()).exists()
}

/// Folders of `kind` from other builds than `RELEASE`, not counting half unpacked ones.
fn old_folders(engines_root: &Path, kind: EngineKind) -> Vec<PathBuf> {
    let current = engine_dir(engines_root, kind);
    let prefix = format!("{}-", kind.name());
    let Ok(entries) = std::fs::read_dir(engines_root) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.starts_with(&prefix) && !name.ends_with(".part")
        })
        .map(|e| e.path())
        .filter(|p| *p != current && p.is_dir())
        .collect()
}

/// Whether d-scribe was updated to a new whisper.cpp build and `kind` is still the old one. The
/// old folder stays until the new build is installed, so this holds after a failed download or a
/// restart. The old build is never run.
pub fn is_outdated(engines_root: &Path, kind: EngineKind) -> bool {
    asset(kind).is_some()
        && !is_installed(engines_root, kind)
        && old_folders(engines_root, kind).iter().any(|dir| dir.join(server_exe()).exists())
}

/// The engine to run. `choice` is the "engine" setting: "auto" (or empty) picks the fastest
/// installed engine and returns None when none is installed; a specific engine that isn't
/// installed is an error, so a broken choice isn't silently replaced by another engine.
/// An outdated engine counts as installed: check `is_installed` and download it before running.
pub fn chosen_engine(engines_root: &Path, choice: &str) -> Result<Option<(EngineKind, PathBuf)>, String> {
    if choice.is_empty() || choice == "auto" {
        return Ok(EngineKind::ALL
            .into_iter()
            .find(|k| is_installed(engines_root, *k) || is_outdated(engines_root, *k))
            .map(|k| (k, engine_dir(engines_root, k))));
    }
    let kind = EngineKind::parse(choice)?;
    if kind == EngineKind::System && !is_installed(engines_root, kind) {
        return Err("whisper-server was not found. Install whisper.cpp, or pick another engine in Settings > Models.".into());
    }
    if !is_installed(engines_root, kind) && !is_outdated(engines_root, kind) {
        return Err(format!(
            "The {} engine is not installed. Download it in Settings > Models, or set the engine to Automatic.",
            kind.label()
        ));
    }
    Ok(Some((kind, engine_dir(engines_root, kind))))
}

/// An engine ready to start, with the GPU to run on (whisper-server's `-dev`; None = its default, the first GPU).
pub struct Engine {
    pub kind: EngineKind,
    pub dir: PathBuf,
    pub device: Option<usize>,
}

#[derive(serde::Serialize)]
pub struct GpuDevice {
    /// What the setting stores: the name, plus " #2", " #3"... when several cards share a name
    /// (numbered in the engine's order), so two identical cards can be told apart.
    pub id: String,
    pub name: String,
    /// Shares memory with the CPU (Vulkan's `uma`), i.e. integrated graphics.
    pub integrated: bool,
}

fn hidden_command(exe: &Path) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = crate::outside::command(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// The GPUs an engine can use, in its own order, so the index is the `-dev` value. Read from
/// what `whisper-server --help` prints while loading its backends. Empty for the CPU engine.
pub fn gpu_devices(engine_dir: &Path) -> Result<Vec<GpuDevice>, String> {
    let out = hidden_command(&engine_dir.join(server_exe()))
        .current_dir(engine_dir)
        .arg("--help")
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Could not start whisper-server: {}", e))?;
    let text = String::from_utf8_lossy(&out.stderr) + String::from_utf8_lossy(&out.stdout);
    Ok(parse_gpu_devices(&text))
}

fn parse_gpu_devices(text: &str) -> Vec<GpuDevice> {
    let mut devices = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        // Vulkan: "ggml_vulkan: 0 = AMD Radeon(TM) Graphics (AMD proprietary driver) | uma: 1 | ..."
        if let Some((_, rest)) = line.strip_prefix("ggml_vulkan: ").and_then(|l| l.split_once(" = ")) {
            let name = rest.split(" | ").next().unwrap_or(rest);
            let name = match name.rsplit_once(" (") {
                Some((n, _)) if name.ends_with(')') => n,
                _ => name,
            };
            devices.push((name.trim().to_string(), rest.contains("| uma: 1")));
        // CUDA: "Device 0: NVIDIA GeForce RTX 3080, compute capability 8.6, ..."
        } else if let Some((_, rest)) = line.strip_prefix("Device ").and_then(|l| l.split_once(": ")) {
            let name = rest.split(',').next().unwrap_or(rest);
            devices.push((name.trim().to_string(), false));
        }
    }
    devices
        .iter()
        .enumerate()
        .map(|(i, (name, integrated))| {
            let same = devices.iter().filter(|(n, _)| n == name).count();
            let nth = devices[..=i].iter().filter(|(n, _)| n == name).count();
            let id = if same > 1 { format!("{} #{}", name, nth) } else { name.clone() };
            GpuDevice { id, name: name.clone(), integrated: *integrated }
        })
        .collect()
}

/// Index of the GPU with id `wanted` (the setting for this engine; empty = the default GPU).
/// A saved GPU that's no longer there is an error rather than a silent switch to another card.
pub fn device_index(kind: EngineKind, engine_dir: &Path, wanted: &str) -> Result<Option<usize>, String> {
    if wanted.is_empty() || kind == EngineKind::Cpu {
        return Ok(None);
    }
    gpu_devices(engine_dir)?.iter().position(|d| d.id == wanted).map(Some).ok_or_else(|| {
        format!(
            "The graphics card \"{}\" chosen for the {} engine was not found. Pick another one in Settings > Models.",
            wanted,
            kind.label()
        )
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn markers_for_no_speech_are_not_kept_as_text() {
        let body = serde_json::json!({ "segments": [
            { "text": " [BLANK_AUDIO]", "no_speech_prob": 0.1, "avg_logprob": -0.3 },
            { "text": " See [MUSIC] if it works.", "no_speech_prob": 0.1, "avg_logprob": -0.3 },
            { "text": " Say [hello] there.", "no_speech_prob": 0.1, "avg_logprob": -0.3 }
        ] });
        assert_eq!(speech_text(&body), "See if it works. Say [hello] there.");
    }

    #[test]
    fn a_word_split_between_segments_stays_one_word() {
        let body = serde_json::json!({ "segments": [
            { "text": " Kollet skildrer situas", "no_speech_prob": 0.1, "avg_logprob": -0.3 },
            { "text": "jonen", "no_speech_prob": 0.1, "avg_logprob": -0.3 },
            { "text": " og stemningen.", "no_speech_prob": 0.1, "avg_logprob": -0.3 }
        ] });
        assert_eq!(speech_text(&body), "Kollet skildrer situasjonen og stemningen.");
    }

    #[test]
    fn a_null_speech_probability_keeps_the_text_but_a_missing_one_is_an_error() {
        let body = serde_json::json!({ "segments": [{ "text": " Hei på deg.", "no_speech_prob": null, "avg_logprob": -0.3 }] });
        assert_eq!(inference(&body, "no").unwrap().text, "Hei på deg.");
        let body = serde_json::json!({ "segments": [{ "text": " Hei på deg.", "avg_logprob": -0.3 }] });
        assert!(inference(&body, "no").is_err());
    }

    /// Needs the engine and the model: set DSCRIBE_TEST_ENGINE (a folder with whisper-server),
    /// DSCRIBE_TEST_MODEL and DSCRIBE_TEST_WAVS (a folder), then run with --ignored. Writes each
    /// text next to its WAV.
    #[tokio::test]
    #[ignore]
    async fn transcribes_a_folder_with_a_real_model() {
        let var = |k: &str| PathBuf::from(std::env::var_os(k).unwrap_or_else(|| panic!("{k} isn't set")));
        let engine = Engine { kind: EngineKind::Cuda, dir: var("DSCRIBE_TEST_ENGINE"), device: None };
        let wavs = var("DSCRIBE_TEST_WAVS");
        let server = WhisperServer::start(&engine, &var("DSCRIBE_TEST_MODEL"), &wavs.join("server.log")).await.unwrap();
        for entry in std::fs::read_dir(&wavs).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|e| e == "wav") {
                let text = server.transcribe(&path, "no").await.unwrap().text;
                assert!(!text.is_empty(), "{}", path.display());
                std::fs::write(path.with_extension("txt"), text).unwrap();
            }
        }
    }

    use super::*;

    thread_local! {
        /// The PATH `system_dir` searches in this test (each test runs on its own thread).
        pub static PATH: std::cell::RefCell<Option<std::ffi::OsString>> = const { std::cell::RefCell::new(None) };
    }

    fn ids(text: &str) -> Vec<(String, bool)> {
        parse_gpu_devices(text).into_iter().map(|d| (d.id, d.integrated)).collect()
    }

    #[test]
    fn parses_vulkan_devices() {
        let text = "ggml_vulkan: Found 2 Vulkan devices:
            ggml_vulkan: 0 = NVIDIA GeForce RTX 3080 (NVIDIA) | uma: 0 | fp16: 1
            ggml_vulkan: 1 = AMD Radeon(TM) Graphics (AMD proprietary driver) | uma: 1 | fp16: 1
            load_backend: loaded Vulkan backend from x.dll
";
        assert_eq!(
            ids(text),
            [("NVIDIA GeForce RTX 3080".to_string(), false), ("AMD Radeon(TM) Graphics".to_string(), true)]
        );
    }

    #[test]
    fn numbers_identical_cuda_devices() {
        let text = "ggml_cuda_init: found 3 CUDA devices:
              Device 0: NVIDIA GeForce RTX 3080, compute capability 8.6, VMM: yes
              Device 1: NVIDIA GeForce RTX 4090, compute capability 8.9, VMM: yes
              Device 2: NVIDIA GeForce RTX 3080, compute capability 8.6, VMM: yes
";
        let got: Vec<String> = ids(text).into_iter().map(|(id, _)| id).collect();
        assert_eq!(got, ["NVIDIA GeForce RTX 3080 #1", "NVIDIA GeForce RTX 4090", "NVIDIA GeForce RTX 3080 #2"]);
    }

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("d-scribe-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// An engine archive as this system downloads it, each file holding its own path.
    #[cfg(not(windows))]
    fn archive_with(path: &Path, files: &[&str]) {
        let gz = flate2::write::GzEncoder::new(std::fs::File::create(path).unwrap(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gz);
        for name in files {
            let mut header = tar::Header::new_gnu();
            header.set_mode(0o644);
            if let Some((name, target)) = name.split_once(" -> ") {
                header.set_entry_type(tar::EntryType::Symlink);
                header.set_size(0);
                tar.append_link(&mut header, name, target).unwrap();
            } else {
                header.set_size(name.len() as u64);
                tar.append_data(&mut header, name, name.as_bytes()).unwrap();
            }
        }
        tar.into_inner().unwrap().finish().unwrap();
    }

    #[cfg(windows)]
    fn archive_with(path: &Path, files: &[&str]) {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for name in files {
            zip.start_file(*name, options).unwrap();
            zip.write_all(name.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    fn install(root: &Path, kind: EngineKind) {
        let dir = engine_dir(root, kind);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(server_exe()), "").unwrap();
    }

    #[test]
    fn unpacks_only_the_engine_files_flat() {
        let root = temp_dir();
        let exe = server_exe();
        let lib = format!("ggml{}", std::env::consts::DLL_SUFFIX);
        archive_with(
            &root.join("e.zip"),
            &[&format!("Release/{exe}"), &format!("Release/{lib}"), "Release/README.md", "bench.txt"],
        );
        let dir = root.join("cpu.part");
        unpack_engine(&root.join("e.zip"), &dir).unwrap();
        let mut names: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        let mut want = vec![exe.clone(), lib];
        want.sort();
        assert_eq!(names, want);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(&exe)).unwrap().permissions().mode();
            assert!(mode & 0o111 != 0, "whisper-server is executable");
        }
    }

    #[test]
    fn an_archive_without_the_server_leaves_nothing() {
        let root = temp_dir();
        archive_with(&root.join("e.zip"), &["Release/ggml.dll", "Release/libggml.so"]);
        let dir = root.join("cpu.part");
        let err = unpack_engine(&root.join("e.zip"), &dir).unwrap_err();
        assert!(err.contains("has no whisper-server"), "{}", err);
        assert!(!dir.exists());
    }

    #[cfg(not(windows))]
    #[test]
    fn links_between_library_versions_are_kept() {
        let root = temp_dir();
        archive_with(
            &root.join("e.tar.gz"),
            &[
                "bin/whisper-server",
                "bin/libggml.so.0 -> libggml.so.0.9",
                "bin/libggml.so.0.9",
                "bin/libevil.so -> ../../etc/passwd",
                "bin/libabs.so -> /etc/passwd",
            ],
        );
        let dir = root.join("cpu.part");
        unpack_engine(&root.join("e.tar.gz"), &dir).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("libggml.so.0")).unwrap(), "bin/libggml.so.0.9");
        for name in ["libevil.so", "libabs.so"] {
            assert!(dir.join(name).symlink_metadata().is_err(), "{name} points outside the folder");
        }
    }

    #[test]
    fn engine_files_for_this_system() {
        assert!(is_engine_file(&server_exe()));
        assert!(!is_engine_file("readme.md"));
        #[cfg(windows)]
        {
            assert_eq!(server_exe(), "whisper-server.exe");
            assert!(is_engine_file("ggml-vulkan.dll"));
            assert!(!is_engine_file("whisper-server"));
        }
        #[cfg(target_os = "linux")]
        {
            assert_eq!(server_exe(), "whisper-server");
            assert!(is_engine_file("libggml.so"));
            assert!(is_engine_file("libggml.so.1"));
            assert!(!is_engine_file("ggml.dll"));
        }
    }

    #[test]
    fn engines_offered_on_this_system() {
        let available = EngineKind::available();
        #[cfg(windows)]
        assert_eq!(available, [EngineKind::Cuda, EngineKind::Vulkan, EngineKind::Cpu]);
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        assert_eq!(available, [EngineKind::Vulkan, EngineKind::Cpu]);
        // Every offered engine has a pinned checksum.
        for kind in available {
            let a = asset(kind).unwrap();
            assert_eq!(a.sha256.len(), 64, "{:?}", kind);
            assert!(a.url.contains(RELEASE), "{:?} url names the pinned build", kind);
        }
    }

    #[test]
    fn automatic_picks_the_fastest_installed_engine() {
        let root = temp_dir();
        assert!(chosen_engine(&root, "auto").unwrap().is_none());
        install(&root, EngineKind::Cpu);
        assert_eq!(chosen_engine(&root, "").unwrap().unwrap().0, EngineKind::Cpu);
        install(&root, EngineKind::Vulkan);
        assert_eq!(chosen_engine(&root, "auto").unwrap().unwrap().0, EngineKind::Vulkan);
        install(&root, EngineKind::Cuda);
        assert_eq!(chosen_engine(&root, "auto").unwrap().unwrap().0, EngineKind::Cuda);
        assert_eq!(chosen_engine(&root, "cpu").unwrap().unwrap().0, EngineKind::Cpu);
    }

    #[cfg(unix)]
    #[test]
    fn the_installed_whisper_server_comes_first() {
        let root = temp_dir();
        let bin = temp_dir();
        install(&root, EngineKind::Cuda);
        PATH.with(|p| *p.borrow_mut() = Some(bin.as_os_str().to_owned()));
        assert!(!is_installed(&root, EngineKind::System));
        let err = chosen_engine(&root, "system").unwrap_err();
        assert!(err.starts_with("whisper-server was not found."), "{}", err);

        std::fs::write(bin.join("whisper-server"), "").unwrap();
        assert_eq!(chosen_engine(&root, "auto").unwrap().unwrap(), (EngineKind::System, bin.clone()));
        assert_eq!(chosen_engine(&root, "cuda").unwrap().unwrap().0, EngineKind::Cuda);
        // It's not ours to delete.
        remove_old_engines(&root);
        assert!(bin.join("whisper-server").exists());
    }

    #[test]
    fn inference_fields_are_checked() {
        use serde_json::json;
        let seg = json!({ "text": " Hello.", "no_speech_prob": 0.01, "avg_logprob": -0.2 });
        let ok = json!({ "segments": [seg], "language_probabilities": { "en": 0.9 } });
        let got = inference(&ok, "auto").unwrap();
        assert_eq!((got.text.as_str(), got.english_prob), ("Hello.", 0.9));

        let no_probs = json!({ "segments": [seg] });
        assert!(inference(&no_probs, "no").is_ok(), "only needed for English turns");
        assert!(inference(&no_probs, "auto").unwrap_err().contains("language probabilities"));
        let old = json!({ "segments": [{ "text": "Hi" }], "language_probabilities": { "en": 0.9 } });
        assert!(inference(&old, "en").unwrap_err().contains("speech probabilities"));
        assert!(inference(&json!({ "text": "Hi" }), "en").unwrap_err().contains("no segments"));
        // Silence: no segments at all is fine.
        assert_eq!(inference(&json!({ "segments": [] }), "en").unwrap().text, "");
    }

    #[test]
    fn a_chosen_engine_that_is_missing_is_an_error() {
        let root = temp_dir();
        install(&root, EngineKind::Cpu);
        let err = chosen_engine(&root, "cuda").unwrap_err();
        assert!(err.starts_with("The NVIDIA GPU engine is not installed."), "{}", err);
        assert!(chosen_engine(&root, "metal").is_err());
    }

    #[test]
    fn cpu_engine_needs_no_gpu_lookup() {
        assert_eq!(device_index(EngineKind::Cpu, Path::new("nowhere"), "Some GPU").unwrap(), None);
        assert_eq!(device_index(EngineKind::Vulkan, Path::new("nowhere"), "").unwrap(), None);
    }

    #[test]
    fn removes_engines_from_older_builds() {
        let root = temp_dir();
        install(&root, EngineKind::Cpu);
        std::fs::create_dir_all(root.join("cpu-b1234")).unwrap();
        std::fs::write(root.join("cuda.zip"), "partial").unwrap();
        remove_old_engines(&root);
        let names: Vec<String> =
            std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, [format!("cpu-{RELEASE}")]);
    }

    fn install_old(root: &Path, kind: EngineKind) -> PathBuf {
        let dir = root.join(format!("{}-b1234", kind.name()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(server_exe()), "").unwrap();
        dir
    }

    #[test]
    fn an_engine_from_an_older_build_is_kept_until_the_new_one_is_installed() {
        let root = temp_dir();
        install(&root, EngineKind::Cpu);
        let old = install_old(&root, EngineKind::Vulkan);
        // Left by an update that stopped while unpacking.
        let half = root.join(format!("vulkan-{RELEASE}.part"));
        std::fs::create_dir_all(&half).unwrap();
        std::fs::write(half.join(server_exe()), "").unwrap();

        remove_old_engines(&root);
        assert!(old.exists());
        assert!(!half.exists());
        assert!(is_outdated(&root, EngineKind::Vulkan));
        assert!(!is_outdated(&root, EngineKind::Cpu));
        // Automatic waits for it rather than dropping to the slower engine, and never runs the old one.
        for choice in ["auto", "vulkan"] {
            let (kind, dir) = chosen_engine(&root, choice).unwrap().unwrap();
            assert_eq!((kind, is_installed(&root, kind)), (EngineKind::Vulkan, false));
            assert_ne!(dir, old);
        }

        install(&root, EngineKind::Vulkan);
        assert!(!is_outdated(&root, EngineKind::Vulkan));
        remove_old_engines(&root);
        assert!(!old.exists());
        assert!(is_installed(&root, EngineKind::Vulkan));
    }

    #[test]
    fn half_unpacked_and_unknown_folders_are_not_outdated_engines() {
        let root = temp_dir();
        for name in ["vulkan-b1234.part", "metal-b1234"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join(server_exe()), "").unwrap();
        }
        std::fs::create_dir_all(root.join("vulkan-b1")).unwrap(); // no server in it
        assert!(!EngineKind::ALL.iter().any(|k| is_outdated(&root, *k)));
        remove_old_engines(&root);
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
    }

    #[test]
    fn removing_an_engine_takes_its_old_build_too() {
        let root = temp_dir();
        install(&root, EngineKind::Cpu);
        install_old(&root, EngineKind::Vulkan);
        remove_engine(&root, EngineKind::Vulkan).unwrap();
        assert!(!is_outdated(&root, EngineKind::Vulkan));
        assert!(is_installed(&root, EngineKind::Cpu));
        remove_engine(&root, EngineKind::Cpu).unwrap();
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
    }
}

/// Removes a downloaded engine, whichever build it is.
pub fn remove_engine(engines_root: &Path, kind: EngineKind) -> Result<(), String> {
    let mut dirs = old_folders(engines_root, kind);
    dirs.extend(Some(engine_dir(engines_root, kind)).filter(|d| d.exists()));
    dirs.iter().try_for_each(|dir| std::fs::remove_dir_all(dir).map_err(|e| e.to_string()))
}

/// Deletes engines from older pinned builds and leftover downloads, but keeps an old build whose
/// new one isn't installed yet (`is_outdated`). Run at startup, before anything can be using an
/// engine.
pub fn remove_old_engines(engines_root: &Path) {
    let Ok(entries) = std::fs::read_dir(engines_root) else { return };
    let mut keep: Vec<PathBuf> = EngineKind::ALL.iter().map(|k| engine_dir(engines_root, *k)).collect();
    for kind in EngineKind::ALL.into_iter().filter(|k| is_outdated(engines_root, *k)) {
        keep.extend(old_folders(engines_root, kind));
    }
    // The system engine lives outside this folder.
    for entry in entries.flatten() {
        let path = entry.path();
        if keep.contains(&path) {
            continue;
        }
        let result = if path.is_dir() { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        match result {
            Ok(()) => log::info!("[engine] Removed old engine file {}", path.display()),
            Err(e) => log::warn!("[engine] Could not remove {}: {}", path.display(), e),
        }
    }
}

fn file_sha256(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher).map_err(|e| e.to_string())?;
    Ok(hasher.finalize().iter().map(|b| format!("{:02x}", b)).collect())
}

/// Downloads and unpacks an engine, in place of an older build. Returns its directory.
pub async fn download_engine<F>(engines_root: &Path, kind: EngineKind, on_progress: F) -> Result<PathBuf, String>
where
    F: FnMut(u64, Option<u64>) + Send,
{
    let dir = engine_dir(engines_root, kind);
    // One install per engine at a time; a second caller waits and then finds it installed.
    let _lock = super::download::lock_path(&dir).await;
    if is_installed(engines_root, kind) {
        return Ok(dir);
    }
    let asset = asset(kind).ok_or_else(|| format!("The {} engine isn't available on this system.", kind.label()))?;
    std::fs::create_dir_all(engines_root).map_err(|e| e.to_string())?;
    let archive = engines_root.join(format!("{}.{}", kind.name(), if cfg!(windows) { "zip" } else { "tar.gz" }));
    super::download::download_to_file(&asset.url, &archive, on_progress).await?;
    let hash = file_sha256(&archive);
    if hash.as_deref() != Ok(asset.sha256) {
        let _ = std::fs::remove_file(&archive);
        return Err(format!(
            "The downloaded {} engine doesn't match its checksum ({}). Try again.",
            kind.label(),
            hash.unwrap_or_else(|e| e)
        ));
    }

    let tmp_dir = dir.with_extension("part");
    let result = unpack_engine(&archive, &tmp_dir);
    let _ = std::fs::remove_file(&archive);
    result?;
    std::fs::rename(&tmp_dir, &dir).map_err(|e| e.to_string())?;
    for old in old_folders(engines_root, kind) {
        // What can't be deleted now goes at the next start.
        if let Err(e) = std::fs::remove_dir_all(&old) {
            log::warn!("[engine] Could not remove {}: {}", old.display(), e);
        }
    }
    Ok(dir)
}

/// The files of an engine zip, written straight into `dir`.
#[cfg(windows)]
fn unpack_files(archive: &Path, dir: &Path) -> std::io::Result<()> {
    let mut archive = zip::ZipArchive::new(std::fs::File::open(archive)?)?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)?;
        let Some(rel) = entry.enclosed_name() else { continue };
        let Some(name) = rel.file_name() else { continue };
        if entry.is_dir() || !is_engine_file(&name.to_string_lossy().to_lowercase()) {
            continue;
        }
        std::io::copy(&mut entry, &mut std::fs::File::create(dir.join(name))?)?;
    }
    Ok(())
}

/// The files of an engine tar.gz, written straight into `dir`. The libraries come with links
/// between their versioned names (libggml.so.0 -> libggml.so.0.9.4), which are kept.
#[cfg(not(windows))]
fn unpack_files(archive: &Path, dir: &Path) -> std::io::Result<()> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(std::fs::File::open(archive)?));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let Some(name) = entry.path()?.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
        if !is_engine_file(&name) {
            continue;
        }
        let kind = entry.header().entry_type();
        if kind.is_symlink() {
            // Only to a file next to it.
            let Some(target) = entry.link_name()?.map(|t| t.into_owned()) else { continue };
            if target.file_name() == Some(target.as_os_str()) {
                std::os::unix::fs::symlink(&target, dir.join(&name))?;
            }
        } else if kind.is_file() {
            use std::os::unix::fs::PermissionsExt;
            let path = dir.join(&name);
            std::io::copy(&mut entry, &mut std::fs::File::create(&path)?)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))?;
        }
    }
    Ok(())
}

/// Unpacks the executables and libraries of a downloaded engine into `dir`, without the
/// archive's folders. Fails (leaving no `dir`) if there's no whisper-server in it.
fn unpack_engine(archive: &Path, dir: &Path) -> Result<(), String> {
    let _ = std::fs::remove_dir_all(dir);
    let unpack = || -> Result<(), String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        unpack_files(archive, dir).map_err(|e| format!("Could not unpack the engine: {e}"))?;
        if !dir.join(server_exe()).exists() {
            return Err(format!("The downloaded engine has no {}", server_exe()));
        }
        Ok(())
    };
    let result = unpack();
    if result.is_err() {
        let _ = std::fs::remove_dir_all(dir);
    }
    result
}

#[derive(Debug)]
pub struct Inference {
    pub text: String,
    /// Probability that the audio is English, from whisper's language detection.
    /// Only meaningful when transcribed with language "auto".
    pub english_prob: f32,
}

/// Every whisper-server started, for `stop_servers`.
static SERVERS: Mutex<Vec<Weak<Mutex<Child>>>> = Mutex::new(Vec::new());

fn kill(child: &Mutex<Child>) {
    let mut child = child.lock().unwrap_or_else(|e| e.into_inner());
    let _ = child.kill();
    let _ = child.wait();
}

/// Stops every whisper-server still running, when the app exits.
pub fn stop_servers() {
    for child in SERVERS.lock().unwrap().drain(..).filter_map(|c| c.upgrade()) {
        kill(&child);
    }
}

/// A running whisper-server with one model loaded. Killed on drop.
pub struct WhisperServer {
    child: Arc<Mutex<Child>>,
    /// See `without_timestamps`.
    timestamps: bool,
    base_url: String,
    client: reqwest::Client,
}

impl WhisperServer {
    pub async fn start(engine: &Engine, model: &Path, log_path: &Path) -> Result<Self, String> {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .and_then(|l| l.local_addr())
            .map_err(|e| e.to_string())?
            .port();
        let log = std::fs::File::create(log_path).map_err(|e| e.to_string())?;
        let mut cmd = hidden_command(&engine.dir.join(server_exe()));
        cmd.current_dir(&engine.dir).args(["--host", "127.0.0.1", "--port", &port.to_string(), "-bs", "5"]);
        if let Some(device) = engine.device {
            cmd.args(["-dev", &device.to_string()]);
        }
        cmd.arg("-m")
            .arg(model)
            .stdin(Stdio::null())
            .stdout(log.try_clone().map_err(|e| e.to_string())?)
            .stderr(log);
        let child = cmd.spawn().map_err(|e| format!("Could not start whisper-server: {}", e))?;
        let child = Arc::new(Mutex::new(child));
        {
            let mut servers = SERVERS.lock().unwrap();
            servers.retain(|c| c.strong_count() > 0);
            servers.push(Arc::downgrade(&child));
        }
        let server = Self {
            child,
            timestamps: !without_timestamps(model),
            base_url: format!("http://127.0.0.1:{}", port),
            client: reqwest::Client::new(),
        };

        // Loading a large model can take a while on CPU.
        let deadline = Instant::now() + Duration::from_secs(300);
        loop {
            let exited = server.child.lock().unwrap().try_wait();
            if let Ok(Some(status)) = exited {
                let tail = std::fs::read_to_string(log_path).unwrap_or_default();
                let tail: String = tail.lines().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
                return Err(format!("whisper-server exited ({}) while loading {}:\n{}", status, model.display(), tail));
            }
            if server.client.get(&server.base_url).send().await.is_ok() {
                break;
            }
            if Instant::now() > deadline {
                return Err("whisper-server did not start within 5 minutes".into());
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        log::info!(
            "[transcribe] whisper-server ready on {} with {} ({} engine, GPU {})",
            server.base_url,
            model.display(),
            engine.kind.label(),
            engine.device.map_or("default".to_string(), |d| d.to_string())
        );
        Ok(server)
    }

    pub async fn transcribe(&self, wav: &Path, language: &str) -> Result<Inference, String> {
        if self.timestamps {
            let bytes = tokio::fs::read(wav).await.map_err(|e| e.to_string())?;
            return self.infer(bytes, language).await;
        }
        // Whisper hears 30 s at a time and uses its timestamps to choose where the next 30 s
        // start. Without them it cuts in the middle of words, so cut long turns in pauses here.
        let mut texts = Vec::new();
        let mut english_prob = None;
        for piece in split_wav(wav)? {
            let r = self.infer(piece, language).await?;
            english_prob.get_or_insert(r.english_prob);
            texts.push(r.text);
        }
        texts.retain(|t| !t.is_empty());
        Ok(Inference { text: texts.join(" "), english_prob: english_prob.unwrap_or(0.0) })
    }

    async fn infer(&self, wav: Vec<u8>, language: &str) -> Result<Inference, String> {
        let part = reqwest::multipart::Part::bytes(wav)
            .file_name("segment.wav")
            .mime_str("audio/wav")
            .map_err(|e| e.to_string())?;
        let form = reqwest::multipart::Form::new()
            .part("file", part)
            .text("language", language.to_string())
            .text("response_format", "verbose_json")
            .text("no_timestamps", (!self.timestamps).to_string());
        let resp = self
            .client
            .post(format!("{}/inference", self.base_url))
            .multipart(form)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
        if !status.is_success() || body.get("error").is_some() {
            return Err(format!("whisper-server: {}", body));
        }
        inference(&body, language)
    }
}

/// The text and English probability of a `/inference` answer. The fields we read are checked,
/// since an installed whisper.cpp can be a version that names them differently; reading them
/// as zero would quietly keep junk segments or stop English turns from being found.
/// A speech probability can be there but null: whisper.cpp sometimes works it out as infinity
/// (often without timestamps), which JSON can't hold. The text is fine, so it is kept.
fn inference(body: &serde_json::Value, language: &str) -> Result<Inference, String> {
    const UPDATE: &str = "Update whisper.cpp, or pick another engine in Settings > Models.";
    let segments = body["segments"].as_array().ok_or_else(|| format!("whisper-server sent no segments. {UPDATE}"))?;
    if segments.iter().any(|s| s.get("no_speech_prob").is_none() || !s["avg_logprob"].is_number()) {
        return Err(format!("whisper-server sent segments without speech probabilities. {UPDATE}"));
    }
    let english_prob = if language == "auto" {
        body["language_probabilities"]["en"]
            .as_f64()
            .ok_or_else(|| format!("whisper-server sent no language probabilities, needed to find English turns. {UPDATE}"))?
            as f32
    } else {
        0.0
    };
    Ok(Inference { text: speech_text(body), english_prob })
}

/// Text of the parts whisper thinks are speech. Uses whisper's own rule for dropping a
/// segment (no-speech probability > 0.6 with average log probability < -1) and removes special
/// tokens such as NB-Whisper's `<|nocaptions|>` and whisper.cpp's markers for no speech, such as
/// `[BLANK_AUDIO]` (square brackets around capitals).
fn speech_text(body: &serde_json::Value) -> String {
    let parts: Vec<&str> = match body["segments"].as_array() {
        Some(segs) => segs
            .iter()
            .filter(|s| {
                let no_speech = s["no_speech_prob"].as_f64().unwrap_or(0.0);
                let logprob = s["avg_logprob"].as_f64().unwrap_or(0.0);
                !(no_speech > 0.6 && logprob < -1.0)
            })
            .filter_map(|s| s["text"].as_str())
            .collect(),
        None => vec![body["text"].as_str().unwrap_or_default()],
    };
    // A word brings its own leading space, and a segment can end in the middle of a word.
    let mut text = parts.concat();
    while let Some(start) = text.find("<|") {
        match text[start..].find("|>") {
            Some(end) => text.replace_range(start..start + end + 2, " "),
            None => break,
        }
    }
    text.split_whitespace().filter(|w| !is_marker(w)).collect::<Vec<_>>().join(" ")
}

/// `[BLANK_AUDIO]`, `[MUSIC]` and the like: whisper.cpp's notes about the audio, not speech.
fn is_marker(word: &str) -> bool {
    word.len() > 2
        && word.starts_with('[')
        && word.ends_with(']')
        && word[1..word.len() - 1].chars().all(|c| c.is_ascii_uppercase() || c == '_')
}

impl Drop for WhisperServer {
    fn drop(&mut self) {
        kill(&self.child);
    }
}
