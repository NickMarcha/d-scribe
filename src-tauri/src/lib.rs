mod ai;
mod audio;
mod discord_rpc;
mod export;
mod paths;
mod project;
mod session;
mod transcription;
mod tray;

use audio::{start_audio_capture, stop_audio_capture, AudioCaptureHandle, AudioSources};
use discord_rpc::{get_channel_info, is_rpc_connected, load_tokens, save_tokens, DiscordRpcClient};
use export::{export_srt, export_vtt};
use log::{debug, warn};
use paths::{app_data_dir, discord_tokens_path, models_dir};
use project::{
    auto_save_project, delete_project, list_projects_with_meta,
    load_project, place_texts, purge_old_recent, save_project, SegmentText,
};
use session::{
    clear_live_segment_tx, flush_pending_if_elapsed, record_speaking_event, set_live_segment_tx,
    start_session, stop_session, SessionAudioPaths, SessionSegment, SessionState,
};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use tokio::sync::mpsc;
use transcription::{
    chosen_engine, device_index, download_engine, download_model_with_progress, engine_dir, extract_segment, gpu_devices,
    is_installed, list_installed_model_names, list_models, resolve_model_path, transcribe_via_api,
    remove_old_engines, write_wav_from_samples, EngineKind, Engine, RemoteTranscriptionConfig, WhisperServer,
};

#[tauri::command]
fn get_app_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    app_data_dir(&app).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn get_log_file_path(app: tauri::AppHandle) -> Result<String, String> {
    paths::log_file_path(&app).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn get_recordings_dir(app: tauri::AppHandle) -> Result<String, String> {
    paths::recordings_dir(&app).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
fn get_engines_dir(app: tauri::AppHandle) -> Result<String, String> {
    let dir = paths::engines_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn get_models_dir(app: tauri::AppHandle) -> Result<String, String> {
    models_dir(&app).map(|p| p.to_string_lossy().into_owned())
}

/// Forward speaking events from the Discord connection to the recorder. Ends when the
/// connection is dropped (its sender goes away).
fn spawn_speaking_forwarder(mut rx: mpsc::UnboundedReceiver<discord_rpc::SpeakingEvent>) {
    tokio::spawn(async move {
        while let Some(evt) = rx.recv().await {
            match evt {
                discord_rpc::SpeakingEvent::Start { user_id } => {
                    record_speaking_event(true, user_id);
                }
                discord_rpc::SpeakingEvent::Stop { user_id } => {
                    record_speaking_event(false, user_id);
                }
            }
        }
    });
}

#[tauri::command]
async fn discord_rpc_connect(
    app: tauri::AppHandle,
    client_id: String,
) -> Result<(), String> {
    let client = DiscordRpcClient::new(client_id.clone());
    let (tx, rx) = mpsc::unbounded_channel();
    spawn_speaking_forwarder(rx);
    let refresh_token = client.connect(tx).await?;
    if let Some(refresh) = refresh_token {
        let path = discord_tokens_path(&app)?;
        save_tokens(
            &path,
            &discord_rpc::DiscordTokens {
                client_id,
                refresh_token: refresh,
            },
        )?;
    }
    Ok(())
}

#[tauri::command]
async fn discord_rpc_auto_reconnect(app: tauri::AppHandle) -> Result<bool, String> {
    let path = discord_tokens_path(&app)?;
    let tokens = match load_tokens(&path)? {
        Some(t) => t,
        None => return Ok(false),
    };
    let client = DiscordRpcClient::new(tokens.client_id.clone());
    // Discord rotates refresh tokens: save the new one before anything else can fail.
    let (access_token, refresh) = client.refresh_tokens(&tokens.refresh_token).await?;
    save_tokens(
        &path,
        &discord_rpc::DiscordTokens {
            client_id: tokens.client_id,
            refresh_token: refresh,
        },
    )?;
    let (tx, rx) = mpsc::unbounded_channel();
    spawn_speaking_forwarder(rx);
    client.connect_with_access_token(tx, access_token).await?;
    Ok(true)
}

#[tauri::command]
async fn discord_rpc_connection_state() -> Result<serde_json::Value, String> {
    let state = if get_channel_info().is_some() {
        "InVoice"
    } else if is_rpc_connected() {
        "Idle"
    } else {
        "Disconnected"
    };
    let discord_running = discord_rpc::discord_running();
    Ok(serde_json::json!({
        "state": state,
        "discord_running": discord_running
    }))
}

static AUDIO_HANDLE: Mutex<Option<AudioCaptureHandle>> = Mutex::new(None);
static SESSION_AUDIO_PATHS: Mutex<Option<(String, String)>> = Mutex::new(None);
static LIVE_TRANSCRIPT_TEXTS: Mutex<Vec<String>> = Mutex::new(Vec::new());
static WAS_LIVE_RECORDING: Mutex<bool> = Mutex::new(false);

pub(crate) fn is_recording() -> bool {
    AUDIO_HANDLE.lock().map(|h| h.is_some()).unwrap_or(false)
}

/// Quits for real (closing the window only hides it to the tray).
#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

#[tauri::command]
fn start_recording(
    app: tauri::AppHandle,
    segment_merge_buffer_ms: Option<u64>,
    live_realtime: Option<bool>,
    live_model_id: Option<String>,
    live_language_code: Option<String>,
    audio_sources: Option<AudioSources>,
) -> Result<(), String> {
    let live_model = match (live_realtime.unwrap_or(false), &live_model_id) {
        (true, Some(id)) => Some(resolve_model(&app, id)?),
        (true, None) => return Err("Select a model in Settings for live transcription.".into()),
        _ => None,
    };
    let channel_info =
        get_channel_info().ok_or("Not connected to Discord. Connect in Settings first.")?;
    let user_labels: std::collections::HashMap<String, String> = channel_info.user_labels.clone();
    let buffer_ms = segment_merge_buffer_ms.unwrap_or(1000);
    let live = live_realtime.unwrap_or(false);
    let self_user_id = channel_info.self_user_id.clone();
    let dir = project::create_recording_dir(
        &app,
        &project::place_name(
            channel_info.guild_name.as_deref(),
            channel_info.channel_name.as_deref(),
            channel_info.channel_type,
            &user_labels,
            self_user_id.as_deref(),
        ),
    )?;
    let output_path = dir.join(project::OTHERS_AUDIO).to_string_lossy().into_owned();
    let mic_path = dir.join(project::YOU_AUDIO).to_string_lossy().into_owned();
    let session_id = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

    start_session(
        channel_info.guild_name,
        channel_info.guild_id,
        channel_info.channel_name,
        Some(channel_info.channel_id),
        channel_info.channel_type,
        self_user_id.clone(),
        user_labels.clone(),
        buffer_ms,
        session_id,
        live,
    );

    let (loopback_buf, mic_buf, loopback_path, mic_path_buf) = if live {
        *WAS_LIVE_RECORDING.lock().unwrap() = true;
        let lb = Arc::new(Mutex::new(audio::AudioBuffer::new()));
        let mb = Arc::new(Mutex::new(audio::AudioBuffer::new()));
        let lb_task = lb.clone();
        let mb_task = mb.clone();
        let (tx, mut rx) = mpsc::unbounded_channel();
        set_live_segment_tx(tx);
        *LIVE_TRANSCRIPT_TEXTS.lock().unwrap() = Vec::new();

        let app_handle = app.clone();
        let (model_path, remote_config) = match live_model {
            Some(ModelChoice::Local(p)) => (Some(p.to_string_lossy().into_owned()), None),
            Some(ModelChoice::Remote(c)) => (None, Some(c)),
            None => (None, None),
        };
        let use_remote = remote_config.is_some();
        let language_code = live_language_code.clone();
        let app_live = app.clone();
        let server_log = paths::log_file_path(&app)?.with_file_name("whisper-server-live.log");
        let temp_dir = app_data_dir(&app).map(|d| d.join("transcribe_temp")).ok();

        // Spawn periodic flush so solo speakers get segments (pending is flushed after buffer_ms)
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
            loop {
                interval.tick().await;
                if !*WAS_LIVE_RECORDING.lock().unwrap() {
                    break;
                }
                flush_pending_if_elapsed();
            }
        });

        tauri::async_runtime::spawn(async move {
            let server = if use_remote {
                None
            } else {
                let model = model_path.as_ref().filter(|p| std::path::Path::new(p).exists());
                match (configured_engine(&app_live), model) {
                    (Err(e), _) => {
                        warn!("[live] {}", e);
                        None
                    }
                    (Ok(Some(engine)), Some(m)) => {
                        match WhisperServer::start(&engine, std::path::Path::new(m), &server_log).await {
                            Ok(s) => Some(s),
                            Err(e) => {
                                warn!("[live] {}", e);
                                None
                            }
                        }
                    }
                    (Ok(None), _) => {
                        warn!("[live] No transcription engine installed. Transcribe once or download it in Settings.");
                        None
                    }
                    (_, None) => {
                        warn!("[live] Live model is missing: {:?}", model_path);
                        None
                    }
                }
            };
            let lang = language_code.clone().unwrap_or_else(|| "auto".into());
            while let Some(seg) = rx.recv().await {
                debug!(
                    "[live] segment received: {}..{} ms, user={}",
                    seg.start_ms, seg.end_ms, seg.user_id
                );
                if seg.end_ms <= seg.start_ms {
                    debug!("[live] skipping invalid segment (end <= start)");
                    continue;
                }
                // Small delay so the capture buffer has time to receive samples (session and buffer
                // can have a slight time offset since capture starts after session).
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                let is_local = self_user_id.as_ref().map_or(false, |id| id == &seg.user_id);
                let buf = if is_local { &mb_task } else { &lb_task };
                let samples = {
                    let guard = buf.lock().unwrap();
                    guard.extract(seg.start_ms, seg.end_ms)
                };
                if samples.is_empty() {
                    warn!("[live] extract returned empty for {}..{} ms (buffer may not have samples yet)", seg.start_ms, seg.end_ms);
                    continue;
                }
                if transcription::rms(&samples) < SILENCE_RMS {
                    continue;
                }
                let temp_dir = match &temp_dir {
                    Some(d) => d.clone(),
                    None => {
                        warn!("[live] no temp_dir configured, skipping segment");
                        continue;
                    }
                };
                let _ = std::fs::create_dir_all(&temp_dir);
                let seg_path = temp_dir.join(format!(
                    "live_seg_{}.wav",
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_millis()
                ));
                if write_wav_from_samples(&seg_path, &samples).is_err() {
                    warn!(
                        "[live] failed to write WAV for segment {}..{} ms",
                        seg.start_ms, seg.end_ms
                    );
                    continue;
                }
                let text = if use_remote {
                    match &remote_config {
                        Some(cfg) => transcribe_via_api(cfg, &seg_path).await.unwrap_or_default(),
                        None => String::new(),
                    }
                } else if let Some(ref server) = server {
                    match server.transcribe(&seg_path, &lang).await {
                        Ok(r) => r.text,
                        Err(e) => {
                            warn!("[live] {}", e);
                            String::new()
                        }
                    }
                } else {
                    String::new()
                };
                let idx = LIVE_TRANSCRIPT_TEXTS.lock().unwrap().len();
                LIVE_TRANSCRIPT_TEXTS.lock().unwrap().push(text.clone());
                debug!(
                    "[live] emitted transcript-segment idx={} len={} preview={:?}",
                    idx,
                    text.len(),
                    text.chars().take(50).collect::<String>()
                );
                let _ = app_handle.emit(
                    "transcript-segment",
                    serde_json::json!({ "segment": seg, "text": text, "index": idx }),
                );
                let _ = std::fs::remove_file(&seg_path);
            }
        });

        (Some(lb), Some(mb), output_path.clone(), mic_path.clone())
    } else {
        (None, None, output_path.clone(), mic_path.clone())
    };

    let handle = match start_audio_capture(
        std::path::Path::new(&loopback_path),
        std::path::Path::new(&mic_path_buf),
        &audio_sources.unwrap_or_default(),
        loopback_buf,
        mic_buf,
    ) {
        Ok(h) => h,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
    };
    *AUDIO_HANDLE.lock().unwrap() = Some(handle);
    tray::set_recording(&app, true);
    *SESSION_AUDIO_PATHS.lock().unwrap() = Some((output_path, mic_path));
    if !live {
        *WAS_LIVE_RECORDING.lock().unwrap() = false;
    }
    Ok(())
}

fn dir_size(dir: &std::path::Path) -> u64 {
    std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| match e.metadata() {
                    Ok(m) if m.is_dir() => dir_size(&e.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}

/// Disk use for the summaries in Settings, in bytes.
#[tauri::command]
async fn storage_usage_command(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let recordings = list_projects_with_meta(&app)?;
        let unsaved: u64 = recordings.iter().filter(|p| !p.saved).map(|p| p.size_bytes).sum();
        Ok(serde_json::json!({
            "recordingCount": recordings.len(),
            "recordings": recordings.iter().map(|p| p.size_bytes).sum::<u64>(),
            "unsaved": unsaved,
            "models": dir_size(&models_dir(&app)?),
            "engines": dir_size(&paths::engines_dir(&app)?),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_audio_devices_command() -> Result<audio::AudioDevices, String> {
    tauri::async_runtime::spawn_blocking(audio::list_audio_devices)
        .await
        .map_err(|e| e.to_string())?
}

/// Peak level (0..1) of a source over 3 seconds, for the Test buttons in Settings.
#[tauri::command]
async fn measure_audio_level_command(mic: bool, device_id: Option<String>) -> Result<f32, String> {
    tauri::async_runtime::spawn_blocking(move || audio::measure_level(mic, device_id, std::time::Duration::from_secs(3)))
        .await
        .map_err(|e| e.to_string())?
}

/// The recording just stopped, saved to `path`.
#[derive(serde::Serialize)]
struct StoppedRecording {
    path: String,
    state: SessionState,
}

/// Stops recording, waits for the audio files and saves `recording.json` next to them.
#[tauri::command]
async fn stop_recording(app: tauri::AppHandle) -> Result<Option<StoppedRecording>, String> {
    tauri::async_runtime::spawn_blocking(move || stop_and_save(&app))
        .await
        .map_err(|e| e.to_string())?
}

fn stop_and_save(app: &tauri::AppHandle) -> Result<Option<StoppedRecording>, String> {
    let paths = SESSION_AUDIO_PATHS.lock().unwrap().take();
    tray::set_recording(app, false);
    let handle = AUDIO_HANDLE.lock().unwrap().take();
    if let Some(handle) = handle {
        // Save the segments even if the audio didn't finish cleanly.
        if let Err(e) = stop_audio_capture(handle) {
            warn!("[audio] {}", e);
        }
    }
    clear_live_segment_tx();
    let was_live = *WAS_LIVE_RECORDING.lock().unwrap();
    *WAS_LIVE_RECORDING.lock().unwrap() = false;
    let mut state = paths.and_then(|(loopback, microphone)| {
        stop_session(SessionAudioPaths {
            loopback: Some(loopback),
            microphone: Some(microphone),
        })
    });
    if was_live {
        let texts = std::mem::take(&mut *LIVE_TRANSCRIPT_TEXTS.lock().unwrap());
        if let Some(ref mut s) = state {
            let mut texts = texts;
            while texts.len() < s.segments.len() {
                texts.push(String::new());
            }
            s.live_transcript_texts = Some(texts.clone());
            s.transcript_texts = texts;
        }
    }
    match state {
        Some(state) => {
            let path = auto_save_project(&state)?;
            Ok(Some(StoppedRecording { path, state }))
        }
        None => Ok(None),
    }
}

#[tauri::command]
fn get_channel_info_command() -> Result<Option<serde_json::Value>, String> {
    Ok(get_channel_info().map(|c| {
        let self_username = c
            .self_user_id
            .as_ref()
            .and_then(|id| c.user_labels.get(id))
            .cloned();
        serde_json::json!({
            "channel_id": c.channel_id,
            "channel_name": c.channel_name,
            "guild_id": c.guild_id,
            "guild_name": c.guild_name,
            "self_user_id": c.self_user_id,
            "self_username": self_username,
            // Everyone in the voice channel, including you.
            "member_count": c.user_labels.len(),
        })
    }))
}

#[tauri::command]
fn save_project_command(path: String, state: SessionState) -> Result<(), String> {
    save_project(std::path::Path::new(&path), &state)
}

#[tauri::command]
fn load_project_command(path: String) -> Result<SessionState, String> {
    load_project(std::path::Path::new(&path))
}

#[tauri::command]
fn list_projects_with_meta_command(
    app: tauri::AppHandle,
) -> Result<Vec<project::ProjectMeta>, String> {
    list_projects_with_meta(&app)
}

/// Deletes the recording's folder (transcript and audio).
#[tauri::command]
fn delete_project_command(app: tauri::AppHandle, path: String) -> Result<(), String> {
    delete_project(&app, std::path::Path::new(&path))
}

#[tauri::command]
fn purge_recent_command(
    app: tauri::AppHandle,
    retention_days: u64,
    max_bytes: u64,
    keep_paths: Vec<String>,
) -> Result<u32, String> {
    purge_old_recent(&app, retention_days, max_bytes, &keep_paths)
}

#[tauri::command]
fn set_project_saved_command(path: String, saved: bool) -> Result<(), String> {
    project::set_project_saved(std::path::Path::new(&path), saved)
}

#[tauri::command]
fn list_models_command(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = models_dir(&app)?;
    let mut paths = Vec::new();
    if dir.exists() {
        for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let path = entry.path();
            if path.extension().map_or(false, |e| e == "bin") {
                paths.push(path.to_string_lossy().into_owned());
            }
        }
    }
    Ok(paths)
}

#[tauri::command]
async fn download_model_command(
    app: tauri::AppHandle,
    model_name: String,
) -> Result<String, String> {
    let models_dir = models_dir(&app)?;
    let app_emit = app.clone();
    let model_name_emit = model_name.clone();
    download_model_with_progress(&models_dir, &model_name, move |downloaded, total| {
        let _ = app_emit.emit(
            "download-progress",
            serde_json::json!({
                "modelName": model_name_emit,
                "bytesDownloaded": downloaded,
                "totalBytes": total,
            }),
        );
    })
    .await
    .map_err(|e| {
        log::error!("[models] Downloading {} failed: {}", model_name, e);
        e
    })
}

#[tauri::command]
fn list_installed_model_names_command(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = models_dir(&app)?;
    Ok(list_installed_model_names(&dir))
}

#[tauri::command]
fn open_models_dir_command(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = models_dir(&app)?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_remote_models_command(
    host: String,
    models_path: Option<String>,
    api_key: Option<String>,
) -> Result<Vec<String>, String> {
    list_models(&host, models_path.as_deref(), api_key.as_deref()).await
}

/// Segments shorter than this are skipped: whisper mostly hallucinates on them.
const MIN_SEGMENT_MS: u64 = 250;
/// Segments quieter than this (RMS of 16-bit samples) are treated as silence and not sent to
/// whisper, which invents text like "Thank you." for silent audio.
const SILENCE_RMS: f32 = 100.0;
/// With an English model set, turns it detects as English at least this confidently keep its text.
const ENGLISH_THRESHOLD: f32 = 0.5;

/// A string setting from settings.json, empty if unset.
fn setting_str(app: &tauri::AppHandle, key: &str) -> String {
    use tauri_plugin_store::StoreExt;
    app.store("settings.json")
        .ok()
        .and_then(|s| s.get(key))
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

/// The engine from the "engine" setting ("auto", "system", "cpu", "cuda" or "vulkan") with the GPU from
/// "gpu_device_<engine>" (a device name; empty = the engine's default GPU).
/// Ok(None) on Automatic with nothing installed.
fn configured_engine(app: &tauri::AppHandle) -> Result<Option<Engine>, String> {
    let root = paths::engines_dir(app)?;
    let Some((kind, dir)) = chosen_engine(&root, &setting_str(app, "engine"))? else {
        return Ok(None);
    };
    let device = device_index(kind, &dir, &setting_str(app, &format!("gpu_device_{}", kind.name())))?;
    Ok(Some(Engine { kind, dir, device }))
}

/// The configured engine. On Automatic with nothing installed, downloads the small CPU engine
/// (where there is one to download).
async fn ensure_engine(app: &tauri::AppHandle) -> Result<Engine, String> {
    if let Some(engine) = configured_engine(app)? {
        return Ok(engine);
    }
    if !EngineKind::available().contains(&EngineKind::Cpu) {
        return Err(transcription::INSTALL_HINT.into());
    }
    let app_emit = app.clone();
    let dir = download_engine(&paths::engines_dir(app)?, EngineKind::Cpu, move |done, total| {
        let _ = app_emit.emit(
            "engine-download-progress",
            serde_json::json!({ "kind": "cpu", "bytesDownloaded": done, "totalBytes": total }),
        );
    })
    .await?;
    Ok(Engine { kind: EngineKind::Cpu, dir, device: None })
}

/// GPUs an installed engine can use, for the graphics card choice in Settings.
#[tauri::command]
async fn gpu_devices_command(app: tauri::AppHandle, kind: String) -> Result<Vec<transcription::GpuDevice>, String> {
    let kind = EngineKind::parse(&kind)?;
    let dir = engine_dir(&paths::engines_dir(&app)?, kind);
    tauri::async_runtime::spawn_blocking(move || gpu_devices(&dir)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
fn engine_status_command(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let root = paths::engines_dir(&app)?;
    let (nvidia, vulkan_driver) = transcription::gpu_drivers();
    let active = chosen_engine(&root, &setting_str(&app, "engine")).ok().flatten().map(|(k, _)| k.name());
    Ok(serde_json::json!({
        "system": is_installed(&root, EngineKind::System),
        // Whether an installed whisper.cpp is looked for (not on Windows).
        "systemSupported": cfg!(not(windows)),
        "systemDir": is_installed(&root, EngineKind::System).then(|| engine_dir(&root, EngineKind::System)),
        "cpu": is_installed(&root, EngineKind::Cpu),
        "cuda": is_installed(&root, EngineKind::Cuda),
        "vulkan": is_installed(&root, EngineKind::Vulkan),
        "nvidia": nvidia,
        "vulkanDriver": vulkan_driver,
        "available": EngineKind::available().iter().map(|k| k.name()).collect::<Vec<_>>(),
        "active": active,
    }))
}

#[tauri::command]
async fn download_engine_command(app: tauri::AppHandle, kind: String) -> Result<(), String> {
    let kind = EngineKind::parse(&kind)?;
    let root = paths::engines_dir(&app)?;
    let app_emit = app.clone();
    let kind_name = kind.name();
    download_engine(&root, kind, move |done, total| {
        let _ = app_emit.emit(
            "engine-download-progress",
            serde_json::json!({ "kind": kind_name, "bytesDownloaded": done, "totalBytes": total }),
        );
    })
    .await?;
    Ok(())
}

#[tauri::command]
fn remove_engine_command(app: tauri::AppHandle, kind: String) -> Result<(), String> {
    let kind = EngineKind::parse(&kind)?;
    if kind == EngineKind::System {
        return Err("whisper.cpp is installed on the system; remove it with your package manager.".into());
    }
    let dir = engine_dir(&paths::engines_dir(&app)?, kind);
    std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())
}

/// A model from the registry in Settings: a downloaded Whisper model or one on a remote API.
enum ModelChoice {
    Local(std::path::PathBuf),
    Remote(RemoteTranscriptionConfig),
}

/// A setting from settings.json as JSON, `Null` if unset.
fn setting_json(app: &tauri::AppHandle, key: &str) -> serde_json::Value {
    use tauri_plugin_store::StoreExt;
    app.store("settings.json").ok().and_then(|s| s.get(key)).unwrap_or_default()
}

/// Finds a model by its id in Settings' model registry. Models not in the registry are looked
/// for among the downloaded ones.
fn resolve_model(app: &tauri::AppHandle, id: &str) -> Result<ModelChoice, String> {
    if id.trim().is_empty() {
        return Err("Select a model in Settings for transcription.".into());
    }
    let registry = setting_json(app, "model_registry");
    let entry = registry.as_array().into_iter().flatten().find(|m| m["id"].as_str() == Some(id));
    let str_of = |v: &serde_json::Value, k: &str| v[k].as_str().map(str::trim).unwrap_or("").to_string();
    if let Some(entry) = entry.filter(|e| e["type"].as_str() == Some("remote")) {
        let sources = setting_json(app, "remote_sources");
        let source = sources
            .as_array()
            .into_iter()
            .flatten()
            .find(|s| s["id"] == entry["sourceId"])
            .filter(|s| !str_of(s, "host").is_empty())
            .ok_or("Set up a remote API source in Settings.")?;
        let model = str_of(entry, "modelName");
        if model.is_empty() {
            return Err("Set up a remote API source in Settings.".into());
        }
        let host = str_of(source, "host").trim_end_matches('/').to_string();
        let path = match str_of(source, "transcriptionPath") {
            p if p.is_empty() => "/v1/audio/transcriptions".to_string(),
            p if p.starts_with('/') => p,
            p => format!("/{p}"),
        };
        let key = Some(str_of(source, "apiKey")).filter(|k| !k.is_empty());
        return Ok(ModelChoice::Remote(RemoteTranscriptionConfig::new(format!("{host}{path}"), model, key)));
    }
    resolve_model_path(&models_dir(app)?, id)
        .map(ModelChoice::Local)
        .ok_or_else(|| format!("Download the {id} model in Settings, or pick a remote model for this language."))
}

/// A segment picked by its start and end time.
#[derive(serde::Deserialize)]
struct SegmentKey {
    start_ms: u64,
    end_ms: u64,
}

/// Texts are written to the recording this often, so a long job shows progress on disk.
const WRITE_EVERY: usize = 20;

/// Transcribes the recording at `path` (all segments, or `only` those) and writes the texts
/// into its `recording.json`, matched to segments by time, so edits made meanwhile are kept.
/// Each write is announced with `recording-changed`. Returns the texts placed.
#[tauri::command]
async fn transcribe_recording(
    app: tauri::AppHandle,
    path: String,
    model_id: String,
    english_model_id: Option<String>,
    language_code: Option<String>,
    only: Option<Vec<SegmentKey>>,
) -> Result<Vec<SegmentText>, String> {
    let project = std::path::PathBuf::from(&path);
    let state = load_project(&project)?;
    let loopback_path = state.audio_paths.loopback.clone().ok_or("No loopback audio")?;
    let mic_path = state.audio_paths.microphone.clone().ok_or("No microphone audio")?;
    let language = language_code.unwrap_or_else(|| "auto".into());

    let model = resolve_model(&app, &model_id)?;
    let english = match english_model_id.filter(|e| !e.is_empty() && language != "en" && *e != model_id) {
        Some(e) => match (&model, resolve_model(&app, &e)?) {
            (ModelChoice::Local(_), ModelChoice::Local(p)) => Some(p),
            _ => None,
        },
        None => None,
    };

    // Local: one server per model, started once for the whole recording.
    let (remote_config, main_server, english_server) = match model {
        ModelChoice::Remote(config) => (Some(config), None, None),
        ModelChoice::Local(model) => {
            let engine = ensure_engine(&app).await?;
            let logs = paths::log_file_path(&app)?;
            let main = WhisperServer::start(&engine, &model, &logs.with_file_name("whisper-server.log")).await?;
            let english = match english {
                Some(p) => Some(WhisperServer::start(&engine, &p, &logs.with_file_name("whisper-server-en.log")).await?),
                None => None,
            };
            (None, Some(main), english)
        }
    };

    let temp_dir = app_data_dir(&app)?.join("transcribe_temp");
    std::fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;

    let todo: Vec<&SessionSegment> = state
        .segments
        .iter()
        .filter(|seg| {
            only.as_ref()
                .map_or(true, |keys| keys.iter().any(|k| k.start_ms == seg.start_ms && k.end_ms == seg.end_ms))
        })
        .collect();
    log::info!(
        "[transcribe] {} segments, mode={}, language={}, english routing={}",
        todo.len(),
        if remote_config.is_some() { "remote" } else { "local" },
        language,
        english_server.is_some()
    );

    let mut placed = Vec::new();
    let mut batch = Vec::new();
    let write = |batch: &mut Vec<SegmentText>, placed: &mut Vec<SegmentText>| -> Result<(), String> {
        if batch.is_empty() {
            return Ok(());
        }
        let done = place_texts(&project, batch)?;
        batch.clear();
        let _ = app.emit("recording-changed", serde_json::json!({ "path": path, "texts": done }));
        placed.extend(done);
        Ok(())
    };

    for (n, seg) in todo.iter().enumerate() {
        let _ = app.emit("transcribe-progress", serde_json::json!({ "done": n, "total": todo.len() }));
        let text = transcribe_one(
            seg,
            if state.self_user_id.as_deref() == Some(seg.user_id.as_str()) { &mic_path } else { &loopback_path },
            &temp_dir.join(format!("seg_{}.wav", n)),
            &language,
            remote_config.as_ref(),
            main_server.as_ref(),
            english_server.as_ref(),
        )
        .await?;
        batch.push(SegmentText { start_ms: seg.start_ms, end_ms: seg.end_ms, text });
        if batch.len() >= WRITE_EVERY {
            write(&mut batch, &mut placed)?;
        }
    }
    write(&mut batch, &mut placed)?;
    let _ = app.emit("transcribe-progress", serde_json::json!({ "done": todo.len(), "total": todo.len() }));
    Ok(placed)
}

/// Text for one segment: empty for short or silent ones (whisper invents text there), an
/// error note if whisper fails on it.
async fn transcribe_one(
    seg: &SessionSegment,
    source: &str,
    segment_path: &std::path::Path,
    language: &str,
    remote: Option<&RemoteTranscriptionConfig>,
    main: Option<&WhisperServer>,
    english: Option<&WhisperServer>,
) -> Result<String, String> {
    if seg.end_ms < seg.start_ms + MIN_SEGMENT_MS {
        return Ok(String::new());
    }
    let (level, samples) = extract_segment(std::path::Path::new(source), segment_path, seg.start_ms, seg.end_ms)?;
    if samples < (MIN_SEGMENT_MS * 16) as usize || level < SILENCE_RMS {
        let _ = std::fs::remove_file(segment_path);
        return Ok(String::new());
    }
    let result = match (remote, main) {
        (Some(config), _) => transcribe_via_api(config, segment_path).await,
        (None, Some(main)) => match english {
            Some(en) => match en.transcribe(segment_path, "auto").await {
                Ok(r) if r.english_prob >= ENGLISH_THRESHOLD => Ok(r.text),
                Ok(_) => main.transcribe(segment_path, language).await.map(|r| r.text),
                Err(e) => Err(e),
            },
            None => main.transcribe(segment_path, language).await.map(|r| r.text),
        },
        (None, None) => Err("No model".into()),
    };
    let _ = std::fs::remove_file(segment_path);
    Ok(result.unwrap_or_else(|e| {
        warn!("[transcribe] {}..{} ms: {}", seg.start_ms, seg.end_ms, e);
        format!("[Transcription error: {}]", e)
    }))
}

/// Runs the configured AI command with `input` on stdin and returns its stdout.
#[tauri::command]
async fn run_ai_command(app: tauri::AppHandle, command: String, input: String) -> Result<String, String> {
    let work_dir = paths::app_data_dir(&app)?.join("ai_workdir");
    ai::run_command(&command, &input, &work_dir).await
}

#[tauri::command]
fn export_transcript(
    path: String,
    format: String,
    segments: Vec<SessionSegment>,
    texts: Vec<String>,
) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    match format.as_str() {
        "srt" => export_srt(p, &segments, &texts),
        "vtt" => export_vtt(p, &segments, &texts),
        _ => Err(format!("Unsupported format: {}", format)),
    }
}

/// Log directory next to the recordings (the app data folder: %APPDATA%\d-scribe on Windows,
/// ~/.local/share/d-scribe on Linux). Resolved without AppHandle.
fn log_dir_path() -> std::path::PathBuf {
    dirs::data_dir()
        .map(|d| d.join("d-scribe").join("logs"))
        .unwrap_or_else(|| std::path::PathBuf::from(".").join("logs"))
}

fn init_logger() -> Result<std::path::PathBuf, fern::InitError> {
    let log_dir = log_dir_path();
    std::fs::create_dir_all(&log_dir).ok();
    let log_file = log_dir.join("d-scribe.log");

    let format =
        |out: fern::FormatCallback<'_>, message: &std::fmt::Arguments<'_>, record: &log::Record| {
            out.finish(format_args!(
                "[{}][{}][{}][{:?}] {}",
                chrono::Local::now().format("%Y-%m-%d"),
                chrono::Local::now().format("%H:%M:%S"),
                record.target(),
                record.level(),
                message
            ))
        };

    fern::Dispatch::new()
        .format(format)
        .level(log::LevelFilter::Debug)
        .chain(
            fern::Dispatch::new()
                .filter(|m| !m.target().starts_with("wasapi"))
                .chain(std::io::stdout()),
        )
        .chain(fern::log_file(&log_file)?)
        .apply()?;

    Ok(log_file)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _log_path = init_logger().ok();
    discord_rpc::fake::log_if_active();

    tauri::Builder::default()
        // Must be first: a second launch (e.g. from the Start menu while in the tray) shows this
        // window instead of starting another copy with its own Discord connection.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| tray::show_main_window(app)))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![tray::MINIMIZED_ARG]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_log::Builder::default().skip_logger().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .setup(|app| {
            paths::ensure_directories(app.handle())?;
            remove_old_engines(&paths::engines_dir(app.handle())?);
            tray::create(app.handle())?;
            // The window starts hidden (tauri.conf.json); show it unless started with Windows.
            if !std::env::args().any(|a| a == tray::MINIMIZED_ARG) {
                tray::show_main_window(app.handle());
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                match discord_rpc_auto_reconnect(handle).await {
                    Ok(true) => log::info!("[d-scribe] Auto-reconnected to Discord"),
                    Ok(false) => log::info!("[d-scribe] No saved Discord login"),
                    Err(e) => log::warn!("[d-scribe] Discord auto-reconnect failed: {}", e),
                }
            });
            // Set window icon explicitly (helps in dev mode when PE icon may not show)
            let handle = app.handle().clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(win) = handle.get_webview_window("main") {
                    let icon_path = std::env::current_exe()
                        .ok()
                        .and_then(|exe| exe.parent().map(|p| p.to_path_buf()))
                        .and_then(|target_dir| target_dir.parent().map(|p| p.to_path_buf()))
                        .map(|src_tauri| src_tauri.join("icons").join("icon.ico"));
                    if let Some(path) = icon_path.filter(|p| p.exists()) {
                        if let Ok(icon) = tauri::image::Image::from_path(&path) {
                            let _ = win.set_icon(icon.to_owned());
                        }
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps d-scribe running in the tray.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            exit_app,
            run_ai_command,
            get_app_data_dir,
            get_log_file_path,
            get_recordings_dir,
            get_models_dir,
            get_engines_dir,
            storage_usage_command,
            discord_rpc_connect,
            discord_rpc_auto_reconnect,
            discord_rpc_connection_state,
            get_channel_info_command,
            start_recording,
            stop_recording,
            save_project_command,
            load_project_command,
            list_projects_with_meta_command,
            delete_project_command,
            purge_recent_command,
            set_project_saved_command,
            export_transcript,
            list_models_command,
            download_model_command,
            list_installed_model_names_command,
            open_models_dir_command,
            list_remote_models_command,
            transcribe_recording,
            engine_status_command,
            gpu_devices_command,
            list_audio_devices_command,
            measure_audio_level_command,
            download_engine_command,
            remove_engine_command,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
