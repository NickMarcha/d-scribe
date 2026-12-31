mod ai;
mod audio;
mod auto_record;
mod discord_rpc;
mod export;
mod live;
#[cfg(any(target_os = "linux", test))]
mod media;
mod outside;
mod paths;
mod people;
mod images;
mod project;
mod queue;
mod search;
mod session;
mod transcription;
mod tray;

use audio::{start_audio_capture, stop_audio_capture, AudioCaptureHandle, AudioSources};
use discord_rpc::{get_channel_info, is_rpc_connected};
use export::{export_srt, export_vtt};
use log::warn;
use paths::{app_data_dir, discord_tokens_path, models_dir};
use project::{
    auto_save_project, delete_project, list_projects_with_meta,
    load_project, place_texts, purge_old_recent, save_project, SegmentText,
};
use queue::SegmentKey;
use session::{
    finished_segments, flush_pending_if_elapsed, record_speaking_event, start_session, stop_session,
    SessionAudioPaths, SessionSegment, SessionState,
};
use std::sync::Mutex;
use tauri::{Emitter, Manager};
use tokio::sync::mpsc;
use transcription::{
    chosen_engine, device_index, download_engine, download_model_with_progress, engine_dir, extract_segment, gpu_devices,
    is_installed, list_installed_model_names, list_models, resolve_model_path, transcribe_via_api,
    is_outdated, remove_engine, remove_old_engines, EngineKind, Engine, RemoteTranscriptionConfig, WhisperServer,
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
/// connection is dropped (its sender goes away), which also ends the turns still open.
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
        session::end_open_turns();
    });
}

/// How many times you are connecting from Settings right now (Discord may be showing its popup).
/// Reconnecting stays out of the way, since a new connection replaces the one before it.
static CONNECTING: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct Connecting;

impl Connecting {
    fn begin() -> Self {
        CONNECTING.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Connecting
    }
}

impl Drop for Connecting {
    fn drop(&mut self) {
        CONNECTING.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Nothing to reconnect: connected, connecting from Settings, or holding a connection for an
/// account without a login (it closes when you switch accounts, and then it's time to try).
fn discord_busy() -> bool {
    is_rpc_connected() || discord_rpc::account_without_login().is_some() || CONNECTING.load(std::sync::atomic::Ordering::SeqCst) > 0
}

#[tauri::command]
async fn discord_rpc_connect(
    app: tauri::AppHandle,
    client_id: String,
) -> Result<(), String> {
    let _connecting = Connecting::begin();
    let (tx, rx) = mpsc::unbounded_channel();
    spawn_speaking_forwarder(rx);
    discord_rpc::connect(&client_id, &discord_tokens_path(&app)?, tx).await
}

/// A Discord account d-scribe has a login for.
#[derive(serde::Serialize)]
struct SavedAccount {
    id: String,
    username: String,
    /// d-scribe is connected as this one now.
    connected: bool,
}

#[tauri::command]
fn discord_accounts(app: tauri::AppHandle) -> Result<Vec<SavedAccount>, String> {
    let now = discord_rpc::connected_account().map(|a| a.id);
    let logins = discord_rpc::load_logins(&discord_tokens_path(&app)?)?;
    Ok(logins
        .into_iter()
        .map(|(id, login)| SavedAccount { connected: now.as_ref() == Some(&id), username: login.username, id })
        .collect())
}

/// Forgets an account's login, and disconnects if it's the one in use.
#[tauri::command]
fn forget_discord_account(app: tauri::AppHandle, id: String) -> Result<(), String> {
    discord_rpc::forget_login(&discord_tokens_path(&app)?, &id)?;
    if discord_rpc::connected_account().is_some_and(|a| a.id == id) {
        discord_rpc::disconnect();
    }
    Ok(())
}

/// How often to look at whether Discord needs connecting to.
const RECONNECT_TICK: std::time::Duration = std::time::Duration::from_secs(2);
/// A Discord that is still starting may accept the connection and not answer.
const RECONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);

/// Keeps d-scribe connected with the saved login for the life of the app: at startup, when
/// Discord is started or restarted, after the connection drops, and when you switch accounts
/// in Discord.
fn spawn_discord_reconnect(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut retry = discord_rpc::Retry::default();
        let mut interval = tokio::time::interval(RECONNECT_TICK);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            if !retry.due(discord_busy(), discord_rpc::discord_running(), std::time::Instant::now()) {
                continue;
            }
            let attempt = tokio::time::timeout(RECONNECT_TIMEOUT, reconnect_discord(&app)).await;
            match attempt.unwrap_or_else(|_| Err("Discord did not answer".into())) {
                Ok(discord_rpc::Reconnected::Connected) => log::info!("[d-scribe] Reconnected to Discord"),
                // The top bar says so; see `discord_busy`.
                Ok(discord_rpc::Reconnected::NoLogin(_)) => {}
                Ok(discord_rpc::Reconnected::NoLogins) => retry.failed(std::time::Instant::now()),
                Err(e) => {
                    log::warn!("[d-scribe] Could not reconnect to Discord: {}", e);
                    retry.failed(std::time::Instant::now());
                }
            }
        }
    });
}

async fn reconnect_discord(app: &tauri::AppHandle) -> Result<discord_rpc::Reconnected, String> {
    let (tx, rx) = mpsc::unbounded_channel();
    spawn_speaking_forwarder(rx);
    discord_rpc::connect_saved(&discord_tokens_path(app)?, tx).await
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
        "discord_running": discord_running,
        // Discord is signed in as an account that hasn't been connected yet.
        "account_without_login": discord_rpc::account_without_login().map(|a| a.username),
    }))
}

static AUDIO_HANDLE: Mutex<Option<AudioCaptureHandle>> = Mutex::new(None);
static SESSION_AUDIO_PATHS: Mutex<Option<(String, String)>> = Mutex::new(None);
/// Who started the recording in progress: "you" or "auto".
static STARTED_BY: Mutex<Option<&'static str>> = Mutex::new(None);
/// Counts recordings, so the segment tick of a stopped one ends even if another starts.
static RECORDING_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub(crate) fn is_recording() -> bool {
    AUDIO_HANDLE.lock().map(|h| h.is_some()).unwrap_or(false)
}

/// Quits for real (closing the window only hides it to the tray).
#[tauri::command]
fn exit_app(app: tauri::AppHandle) {
    app.exit(0);
}

/// Shows the settings window at `section`, making it if it isn't open. Async on purpose: on
/// Windows, making a window inside a synchronous command freezes it (it stays white).
#[tauri::command]
async fn open_settings_window(app: tauri::AppHandle, section: Option<String>) -> Result<(), String> {
    tray::open_settings_window(&app, section).map_err(|e| e.to_string())
}

/// Logs a warning when Discord uses another microphone than the one d-scribe records, which
/// would leave your voice out of your track. Names are compared loosely ("Default" is the
/// system's default input): this is for reading bug reports, not a check that blocks anything.
fn warn_if_mic_differs(chosen: &str) {
    let Some(discord) = discord_rpc::discord_input() else { return };
    let Ok(devices) = audio::list_audio_devices() else { return };
    let name_of = |id: &str| devices.inputs.iter().find(|d| d.id == id).map(|d| d.name.clone());
    let default = devices.default_input.clone();
    let ours = if chosen.is_empty() { default.clone() } else { name_of(chosen) };
    let theirs = if discord.eq_ignore_ascii_case("default") { default } else { Some(discord.clone()) };
    let (Some(ours), Some(theirs)) = (ours, theirs) else { return };
    let (a, b) = (ours.to_lowercase(), theirs.to_lowercase());
    if a.contains(&b) || b.contains(&a) {
        log::info!("[recording] Recording the microphone Discord uses: {ours}");
    } else {
        log::warn!("[recording] Discord uses the microphone {theirs}, but d-scribe records {ours}; your track may miss your voice");
    }
}

/// Starts recording the call you're in (the Start button). Returns why transcription didn't
/// start with it, if it should have.
#[tauri::command]
fn start_recording(app: tauri::AppHandle) -> Result<Option<String>, String> {
    begin_recording(app, "you")
}

/// Starts recording the call you're in, with the recording settings from settings.json, and
/// switches transcription on when `transcribe_while_recording` is on and the call passes
/// `auto_transcribe_rules`. `started_by` is "you" or "auto". Ok holds why transcription didn't
/// start, if it should have; the recording runs either way.
fn begin_recording(app: tauri::AppHandle, started_by: &'static str) -> Result<Option<String>, String> {
    if is_recording() {
        return Err("Already recording.".into());
    }
    let channel_info =
        get_channel_info().ok_or("Not connected to Discord. Connect in Settings first.")?;
    let call = auto_record::Call::from_info(&channel_info);
    let user_labels: std::collections::HashMap<String, String> = channel_info.user_labels.clone();
    people::seen(&app, &channel_info.participants, channel_info.guild_id.as_deref(), channel_info.self_user_id.as_deref());
    images::fetch_avatars(&app, &channel_info.participants);
    if let (Some(gid), Some(icon)) = (&channel_info.guild_id, &channel_info.guild_icon_url) {
        images::fetch_guild(&app, gid, icon);
    }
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
    let output_path = dir.join(project::OTHERS_AUDIO);
    let mic_path = dir.join(project::YOU_AUDIO);
    let session_id = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();

    // One clock for the segments and both audio files: `ms * 16` is the same moment in each.
    let started = std::time::Instant::now();
    start_session(
        started,
        channel_info.guild_name,
        channel_info.guild_id,
        channel_info.channel_name,
        Some(channel_info.channel_id),
        channel_info.channel_type,
        self_user_id.clone(),
        user_labels,
        channel_info.participants,
        channel_info.voice,
        setting_json(&app, "segment_merge_buffer_ms").as_u64().unwrap_or(1000),
        session_id,
    );

    let audio_sources = AudioSources {
        mic_device_id: Some(setting_str(&app, "mic_device_id")),
        others_device_id: Some(setting_str(&app, "others_device_id")),
    };
    // On by default: while you're muted in Discord, your microphone is recorded as silence.
    let silence = setting_json(&app, "silence_mic_when_muted").as_bool().unwrap_or(true);
    let mic_silenced: audio::MicSilenced = if silence { discord_rpc::self_silenced } else { || false };
    SILENCE_WHEN_MUTED.store(silence, std::sync::atomic::Ordering::SeqCst);
    let handle = match start_audio_capture(&output_path, &mic_path, &audio_sources, started, mic_silenced) {
        Ok(h) => h,
        Err(e) => {
            stop_session(SessionAudioPaths::default());
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
    };
    live::recording_started(
        &app,
        live::Tracks {
            others: output_path.clone(),
            mic: mic_path.clone(),
            flushed: handle.flushed.clone(),
            self_user_id,
        },
    );
    *AUDIO_HANDLE.lock().unwrap() = Some(handle);
    *STARTED_BY.lock().unwrap() = Some(started_by);
    tray::set_recording(&app, true);
    *SESSION_AUDIO_PATHS.lock().unwrap() = Some((
        output_path.to_string_lossy().into_owned(),
        mic_path.to_string_lossy().into_owned(),
    ));
    spawn_segment_tick(app.clone());
    let chosen_mic = setting_str(&app, "mic_device_id");
    std::thread::spawn(move || warn_if_mic_differs(&chosen_mic));

    let allowed = auto_record::rule_matches(&auto_record::rules(&app, "auto_transcribe_rules"), &call);
    TRANSCRIBE_AFTER_ALLOWED.store(allowed, std::sync::atomic::Ordering::SeqCst);
    let transcribe = allowed && setting_json(&app, "transcribe_while_recording").as_bool().unwrap_or(false);
    if !transcribe {
        return Ok(None);
    }
    let (model, language) = live_model_choice(&app);
    let error = live::set(&app, true, &model, language).err();
    if let Some(e) = &error {
        log::warn!("[recording] Not transcribing while recording: {e}");
    }
    Ok(error)
}

/// The recording in progress passes `auto_transcribe_rules`, so "Transcribe after recording" applies.
static TRANSCRIBE_AFTER_ALLOWED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The recording in progress leaves out your microphone while you're muted.
static SILENCE_WHEN_MUTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Your microphone is being left out right now, because you're muted in Discord.
fn mic_silenced_now() -> bool {
    SILENCE_WHEN_MUTED.load(std::sync::atomic::Ordering::SeqCst) && discord_rpc::self_silenced()
}

/// While recording: finishes a lone speaker's turn once the merge buffer has passed, and tells
/// the window about each finished segment (`recording-segment`), so it shows who spoke, and when
/// muting yourself starts or stops leaving out your microphone (`mic-silenced`).
fn spawn_segment_tick(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    let id = RECORDING_ID.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn(async move {
        let mut sent = 0;
        let mut silenced = None;
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
        while is_recording() && RECORDING_ID.load(Ordering::SeqCst) == id {
            interval.tick().await;
            flush_pending_if_elapsed();
            if let Some(info) = get_channel_info() {
                session::observe_voice(&info.channel_id, &info.voice);
                let joined = session::merge_participants(&info.channel_id, &info.participants, &info.user_labels);
                people::seen(&app, &joined, info.guild_id.as_deref(), info.self_user_id.as_deref());
                images::fetch_avatars(&app, &joined);
                if let (Some(gid), Some(icon)) = (&info.guild_id, &info.guild_icon_url) {
                    images::fetch_guild(&app, gid, icon);
                }
            }
            let silenced_now = mic_silenced_now();
            if silenced.replace(silenced_now) != Some(silenced_now) {
                let _ = app.emit("mic-silenced", silenced_now);
            }
            let segments = finished_segments();
            for seg in segments.iter().skip(sent) {
                let _ = app.emit("recording-segment", seg);
            }
            sent = segments.len();
        }
    });
}

/// Switches transcription of the recording in progress on or off (see `live.rs`).
#[tauri::command]
fn set_live_transcription(
    app: tauri::AppHandle,
    on: bool,
    model_id: String,
    language_code: Option<String>,
) -> Result<live::LiveState, String> {
    live::set(&app, on, &model_id, language_code)
}

#[tauri::command]
fn live_transcription_state() -> live::LiveState {
    live::state()
}

/// The recording in progress, for a window that wasn't listening when it started (d-scribe
/// starts in the tray, and auto-record may start before the window has loaded).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct InProgress {
    started_by: &'static str,
    elapsed_ms: u64,
    segments: Vec<SessionSegment>,
    live: live::LiveState,
    place: Option<session::Place>,
    mic_silenced: bool,
}

#[tauri::command]
fn recording_in_progress() -> Option<InProgress> {
    if !is_recording() {
        return None;
    }
    Some(InProgress {
        started_by: STARTED_BY.lock().unwrap().unwrap_or("you"),
        elapsed_ms: session::elapsed_ms()?,
        segments: finished_segments(),
        live: live::state(),
        place: session::place(),
        mic_silenced: mic_silenced_now(),
    })
}

/// The language chosen in the window, from Settings. None without saved languages: then it's the
/// default English slot (as `DEFAULT_LANGUAGE_SLOTS` in `types.ts`).
fn chosen_language(app: &tauri::AppHandle) -> Option<serde_json::Value> {
    let slots = setting_json(app, "language_slots");
    let selected = setting_str(app, "selected_language_id");
    let list = slots.as_array().filter(|l| !l.is_empty())?;
    list.iter().find(|s| s["id"] == selected.as_str()).or(list.first()).cloned()
}

fn slot_text(slot: &serde_json::Value, key: &str) -> Option<String> {
    slot[key].as_str().filter(|s| !s.is_empty()).map(String::from)
}

/// The model and language to transcribe with while recording: the chosen language's smaller
/// model, or its regular one.
fn live_model_choice(app: &tauri::AppHandle) -> (String, Option<String>) {
    let Some(slot) = chosen_language(app) else { return ("medium.en".into(), Some("en".into())) };
    (slot_text(&slot, "liveModel").or(slot_text(&slot, "regularModel")).unwrap_or_default(), slot_text(&slot, "languageCode"))
}

/// The models and language to transcribe with after a recording, as the Transcribe button does.
fn regular_model_choice(app: &tauri::AppHandle) -> queue::AfterRecording {
    match chosen_language(app) {
        None => queue::AfterRecording { model_id: "medium.en".into(), english_model_id: None, language_code: Some("en".into()) },
        Some(slot) => queue::AfterRecording {
            model_id: slot_text(&slot, "regularModel").unwrap_or_default(),
            english_model_id: slot_text(&slot, "englishModel"),
            language_code: slot_text(&slot, "languageCode"),
        },
    }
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

/// Listens to a source for 5 seconds, for the Test buttons in Settings: sends the level to
/// `on_level` as it changes, and returns the loudest (0..1).
#[tauri::command]
async fn measure_audio_level_command(
    mic: bool,
    device_id: Option<String>,
    on_level: tauri::ipc::Channel<f32>,
) -> Result<f32, String> {
    let report = move |level: f32| {
        let _ = on_level.send(level);
    };
    tauri::async_runtime::spawn_blocking(move || audio::measure_level(mic, device_id, std::time::Duration::from_secs(5), &report))
        .await
        .map_err(|e| e.to_string())?
}

/// The recording just stopped, saved to `path`.
#[derive(serde::Serialize)]
struct StoppedRecording {
    path: String,
    state: SessionState,
}

/// Stops recording, waits for the audio files and saves `recording.json` next to them. What is
/// left to transcribe goes in the queue.
#[tauri::command]
async fn stop_recording(app: tauri::AppHandle) -> Result<Option<StoppedRecording>, String> {
    tauri::async_runtime::spawn_blocking(move || stop_and_save(&app))
        .await
        .map_err(|e| e.to_string())?
}

fn stop_and_save(app: &tauri::AppHandle) -> Result<Option<StoppedRecording>, String> {
    *STARTED_BY.lock().unwrap() = None;
    let live = live::recording_stopped(app);
    let paths = SESSION_AUDIO_PATHS.lock().unwrap().take();
    tray::set_recording(app, false);
    let handle = AUDIO_HANDLE.lock().unwrap().take();
    if let Some(handle) = handle {
        // Save the segments even if the audio didn't finish cleanly.
        if let Err(e) = stop_audio_capture(handle) {
            warn!("[audio] {}", e);
        }
    }
    let Some(mut state) = paths.and_then(|(loopback, microphone)| {
        stop_session(SessionAudioPaths {
            loopback: Some(loopback),
            microphone: Some(microphone),
        })
    }) else {
        return Ok(None);
    };
    let heard = |seg: &SessionSegment| live.texts.get(&(seg.start_ms, seg.end_ms));
    state.transcript_texts = state.segments.iter().map(|seg| heard(seg).map(|h| h.text.clone()).unwrap_or_default()).collect();
    for seg in &mut state.segments {
        seg.unsure = heard(seg).is_some_and(|h| h.unsure);
    }
    let missing = state
        .segments
        .iter()
        .filter(|seg| heard(seg).is_none())
        .map(|seg| SegmentKey { start_ms: seg.start_ms, end_ms: seg.end_ms })
        .collect();
    let after = (setting_json(app, "transcribe_after_recording").as_bool().unwrap_or(false)
        && TRANSCRIBE_AFTER_ALLOWED.load(std::sync::atomic::Ordering::SeqCst))
    .then(|| regular_model_choice(app));
    let job = queue::after_recording(
        state.segments.len(),
        queue::LiveResult { was_on: live.was_on, model: live.model.clone(), language_code: live.language.clone(), missing },
        after,
    );
    if live.was_on || !live.texts.is_empty() {
        state.live_model = live.model;
    }
    let path = auto_save_project(&state)?;
    if let Some(job) = job {
        if let Err(e) = queue::add(app, std::path::Path::new(&path), job) {
            warn!("[queue] {}", e);
        }
    }
    Ok(Some(StoppedRecording { path, state }))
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
            "participants": c.participants,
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
    let _ = queue::cancel(&app, std::path::Path::new(&path));
    delete_project(&app, std::path::Path::new(&path))
}

#[tauri::command]
fn purge_recent_command(
    app: tauri::AppHandle,
    retention_days: u64,
    max_bytes: u64,
    text_retention_days: u64,
    keep_paths: Vec<String>,
) -> Result<u32, String> {
    let limits = project::Limits { audio_days: retention_days, max_bytes, text_days: text_retention_days };
    purge_old_recent(&app, limits, &keep_paths)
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

/// Starts d-scribe again after an update that doesn't do it itself.
#[tauri::command]
fn restart_app(app: tauri::AppHandle) {
    app.request_restart();
}

#[tauri::command]
fn list_installed_model_names_command(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = models_dir(&app)?;
    Ok(list_installed_model_names(&dir))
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
/// Ok(None) when it has to be downloaded first: on Automatic with nothing installed, or when it's
/// from an older build.
fn configured_engine(app: &tauri::AppHandle) -> Result<Option<Engine>, String> {
    let root = paths::engines_dir(app)?;
    let Some((kind, dir)) = chosen_engine(&root, &setting_str(app, "engine"))? else {
        return Ok(None);
    };
    if !is_installed(&root, kind) {
        return Ok(None);
    }
    let device = device_index(kind, &dir, &setting_str(app, &format!("gpu_device_{}", kind.name())))?;
    Ok(Some(Engine { kind, dir, device }))
}

/// The configured engine. Downloads it first when it's from an older build (or waits for that
/// download, which the main window starts). On Automatic with nothing installed, downloads the
/// small CPU engine (where there is one to download).
async fn ensure_engine(app: &tauri::AppHandle) -> Result<Engine, String> {
    if let Some(engine) = configured_engine(app)? {
        return Ok(engine);
    }
    match chosen_engine(&paths::engines_dir(app)?, &setting_str(app, "engine"))? {
        Some((kind, _)) => {
            install_engine(app, kind).await.map_err(|e| format!("Could not update the {} engine: {}", kind.label(), e))?
        }
        None if EngineKind::available().contains(&EngineKind::Cpu) => install_engine(app, EngineKind::Cpu).await?,
        None => return Err(transcription::INSTALL_HINT.into()),
    }
    configured_engine(app)?.ok_or_else(|| "The transcription engine was removed.".into())
}

/// Downloads an engine, sending `engine-download-progress` on the way.
async fn install_engine(app: &tauri::AppHandle, kind: EngineKind) -> Result<(), String> {
    download_engine(&paths::engines_dir(app)?, kind, |done, total| {
        let _ = app.emit(
            "engine-download-progress",
            serde_json::json!({ "kind": kind.name(), "bytesDownloaded": done, "totalBytes": total }),
        );
    })
    .await
    .map(|_| ())
}

/// Waits for `work`, or gives it up and returns None once `stop` says so.
async fn unless_stopped<T>(stop: impl Fn() -> bool, work: impl std::future::Future<Output = T>) -> Option<T> {
    let stopped = async {
        while !stop() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        }
    };
    tokio::select! {
        done = work => Some(done),
        _ = stopped => None,
    }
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
        // From an older build: downloaded again before they run (`active` can be one of these).
        "outdated": EngineKind::ALL.iter().filter(|k| is_outdated(&root, **k)).map(|k| k.name()).collect::<Vec<_>>(),
        "nvidia": nvidia,
        "vulkanDriver": vulkan_driver,
        "available": EngineKind::available().iter().map(|k| k.name()).collect::<Vec<_>>(),
        "active": active,
    }))
}

#[tauri::command]
async fn download_engine_command(app: tauri::AppHandle, kind: String) -> Result<(), String> {
    install_engine(&app, EngineKind::parse(&kind)?).await
}

#[tauri::command]
fn remove_engine_command(app: tauri::AppHandle, kind: String) -> Result<(), String> {
    let kind = EngineKind::parse(&kind)?;
    if kind == EngineKind::System {
        return Err("whisper.cpp is installed on the system; remove it with your package manager.".into());
    }
    remove_engine(&paths::engines_dir(&app)?, kind)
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

/// Why a transcription can't run, and what the window offers to fix it (by `code`).
#[derive(Debug, Clone, serde::Serialize)]
struct Blocker {
    /// "no-model", "model-missing", "remote-source", "engine", "no-engine"
    code: &'static str,
    message: String,
    /// The model to download, for "model-missing".
    model: Option<String>,
}

impl Blocker {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), model: None }
    }
}

impl From<Blocker> for String {
    fn from(b: Blocker) -> String {
        b.message
    }
}

/// Finds a model by its id in Settings' model registry. Models not in the registry are looked
/// for among the downloaded ones.
fn resolve_model(app: &tauri::AppHandle, id: &str) -> Result<ModelChoice, Blocker> {
    if id.trim().is_empty() {
        return Err(Blocker::new("no-model", "No model is chosen for this language."));
    }
    let registry = setting_json(app, "model_registry");
    let entry = registry.as_array().into_iter().flatten().find(|m| m["id"].as_str() == Some(id));
    let str_of = |v: &serde_json::Value, k: &str| v[k].as_str().map(str::trim).unwrap_or("").to_string();
    if let Some(entry) = entry.filter(|e| e["type"].as_str() == Some("remote")) {
        let no_source = || Blocker::new("remote-source", format!("The remote source for {id} has no address."));
        let sources = setting_json(app, "remote_sources");
        let source = sources
            .as_array()
            .into_iter()
            .flatten()
            .find(|s| s["id"] == entry["sourceId"])
            .filter(|s| !str_of(s, "host").is_empty())
            .ok_or_else(no_source)?;
        let model = str_of(entry, "modelName");
        if model.is_empty() {
            return Err(no_source());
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
    let dir = models_dir(app).map_err(|e| Blocker::new("model-missing", e))?;
    resolve_model_path(&dir, id).map(ModelChoice::Local).ok_or_else(|| Blocker {
        code: "model-missing",
        message: format!("The {id} model isn't downloaded."),
        model: Some(id.to_string()),
    })
}

/// What stops transcription with these models, if anything: the same checks a transcription
/// makes before it starts, so the buttons and the job can't disagree.
#[tauri::command]
fn transcription_blocker(app: tauri::AppHandle, model_ids: Vec<String>) -> Option<Blocker> {
    let mut local = false;
    for id in &model_ids {
        match resolve_model(&app, id) {
            Err(b) => return Some(b),
            Ok(ModelChoice::Local(_)) => local = true,
            Ok(ModelChoice::Remote(_)) => {}
        }
    }
    if !local {
        return None;
    }
    match configured_engine(&app) {
        Err(e) => Some(Blocker::new("engine", e)),
        // Automatic with nothing installed downloads the CPU engine where there is one. (An
        // outdated engine means this system has downloads, the CPU engine among them.)
        Ok(None) if !EngineKind::available().contains(&EngineKind::Cpu) => {
            Some(Blocker::new("no-engine", transcription::INSTALL_HINT))
        }
        Ok(_) => None,
    }
}

/// Lines in every transcript that hold all the words of `query`, newest recording first.
#[tauri::command]
async fn search_recordings(app: tauri::AppHandle, query: String, per_recording: usize) -> Result<Vec<search::Hit>, String> {
    tauri::async_runtime::spawn_blocking(move || search::search(&app, &query, per_recording))
        .await
        .map_err(|e| e.to_string())?
}

/// Puts the whole recording in the transcription queue.
#[tauri::command]
fn enqueue_transcription(
    app: tauri::AppHandle,
    path: String,
    model_id: String,
    english_model_id: Option<String>,
    language_code: Option<String>,
) -> Result<(), String> {
    queue::add(&app, std::path::Path::new(&path), queue::Job::new(model_id, english_model_id, language_code, None))
}

#[tauri::command]
fn retry_transcription(app: tauri::AppHandle, path: String) -> Result<(), String> {
    queue::retry(&app, std::path::Path::new(&path))
}

/// Takes a recording out of the queue, stops it when it's running, or dismisses its error.
#[tauri::command]
fn cancel_transcription(app: tauri::AppHandle, path: String) -> Result<(), String> {
    queue::cancel(&app, std::path::Path::new(&path))
}

#[tauri::command]
fn transcription_queue() -> queue::View {
    queue::view()
}

/// Transcribes one turn again, now. Not while a queued recording is being transcribed.
#[tauri::command]
async fn transcribe_segment(
    app: tauri::AppHandle,
    path: String,
    model_id: String,
    language_code: Option<String>,
    segment: SegmentKey,
) -> Result<(), String> {
    let _whisper = queue::WHISPER.try_lock().map_err(|_| "A transcription is already running.")?;
    let mut job = queue::Job::new(model_id, None, language_code, Some(vec![segment]));
    transcribe_turns(&app, std::path::Path::new(&path), &mut job, |_| Ok(()), || false).await.map(|_| ())
}

/// Runs a queued job. What is left of it is saved with each batch of texts, so it can go on
/// after a restart.
async fn run_job(
    app: &tauri::AppHandle,
    path: &std::path::Path,
    job: &mut queue::Job,
    stop: impl Fn() -> bool,
) -> Result<queue::Outcome, String> {
    let outcome = transcribe_turns(app, path, job, |job| project::set_job(path, Some(job)), stop).await?;
    if job.full && outcome == queue::Outcome::Finished {
        // A full run replaces what the smaller model wrote while recording.
        project::clear_live_model(path)?;
        let _ = app.emit("recording-changed", serde_json::json!({ "path": path, "texts": [], "full": true }));
    }
    Ok(outcome)
}

/// "medium.en", or the model's name on its remote source.
fn model_label(app: &tauri::AppHandle, id: &str) -> String {
    let registry = setting_json(app, "model_registry");
    let entry = registry.as_array().into_iter().flatten().find(|m| m["id"] == id && m["type"] == "remote");
    entry.and_then(|e| slot_text(e, "modelName")).unwrap_or_else(|| id.to_string())
}

/// Texts are written to the recording this often, so a long job shows progress on disk.
const WRITE_EVERY: usize = 20;

/// Transcribes the turns `job` has left and writes the texts into the recording's
/// `recording.json`, matched to segments by time, so edits made meanwhile are kept. Each write is
/// announced with `recording-changed`, takes those turns off `job.only` and calls `written`.
/// `stop` is asked before each turn.
async fn transcribe_turns(
    app: &tauri::AppHandle,
    project: &std::path::Path,
    job: &mut queue::Job,
    written: impl Fn(&queue::Job) -> Result<(), String>,
    stop: impl Fn() -> bool,
) -> Result<queue::Outcome, String> {
    let state = load_project(project)?;
    if state.audio_removed {
        return Err("The audio of this recording was deleted, so it can't be transcribed.".into());
    }
    let loopback_path = state.audio_paths.loopback.clone().ok_or("No loopback audio")?;
    let mic_path = state.audio_paths.microphone.clone().ok_or("No microphone audio")?;
    let language = job.language_code.clone().unwrap_or_else(|| "auto".into());

    let model = resolve_model(app, &job.model_id)?;
    let english = match job.english_model_id.as_ref().filter(|e| !e.is_empty() && language != "en" && **e != job.model_id) {
        Some(e) => match (&model, resolve_model(app, e)?) {
            (ModelChoice::Local(_), ModelChoice::Local(p)) => Some(p),
            _ => None,
        },
        None => None,
    };

    // Local: one server per model, started once for the whole recording.
    let (remote_config, main_server, english_server) = match model {
        ModelChoice::Remote(config) => (Some(config), None, None),
        ModelChoice::Local(model) => {
            // The download can take minutes; Stop, or a call to transcribe live, ends the wait.
            let Some(engine) = unless_stopped(&stop, ensure_engine(app)).await else {
                return Ok(queue::Outcome::Stopped);
            };
            let engine = engine?;
            let logs = paths::log_file_path(app)?;
            let main = WhisperServer::start(&engine, &model, &logs.with_file_name("whisper-server.log")).await?;
            let english = match english {
                Some(p) => Some(WhisperServer::start(&engine, &p, &logs.with_file_name("whisper-server-en.log")).await?),
                None => None,
            };
            (None, Some(main), english)
        }
    };

    let temp_dir = app_data_dir(app)?.join("transcribe_temp");
    std::fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;

    let mut left = job.only.clone().unwrap_or_else(|| project::segment_keys(&state));
    let todo: Vec<&SessionSegment> = state
        .segments
        .iter()
        .filter(|seg| left.iter().any(|k| k.start_ms == seg.start_ms && k.end_ms == seg.end_ms))
        .collect();
    log::info!(
        "[transcribe] {} segments, mode={}, language={}, english routing={}",
        todo.len(),
        if remote_config.is_some() { "remote" } else { "local" },
        language,
        english_server.is_some()
    );

    let mut batch: Vec<SegmentText> = Vec::new();
    let mut write = |batch: &mut Vec<SegmentText>| -> Result<(), String> {
        if batch.is_empty() {
            return Ok(());
        }
        let done = place_texts(project, batch)?;
        let _ = app.emit("recording-changed", serde_json::json!({ "path": project, "texts": done }));
        left.retain(|k| !batch.iter().any(|t| t.start_ms == k.start_ms && t.end_ms == k.end_ms));
        batch.clear();
        job.only = Some(left.clone());
        written(job)
    };

    let mut outcome = queue::Outcome::Finished;
    let mut failed = None;
    for (n, seg) in todo.iter().enumerate() {
        if stop() {
            outcome = queue::Outcome::Stopped;
            break;
        }
        let _ = app.emit("transcribe-progress", serde_json::json!({ "done": n, "total": todo.len() }));
        let result = transcribe_one(
            seg,
            if state.self_user_id.as_deref() == Some(seg.user_id.as_str()) { &mic_path } else { &loopback_path },
            &temp_dir.join(format!("seg_{}.wav", n)),
            &language,
            remote_config.as_ref(),
            main_server.as_ref(),
            english_server.as_ref(),
        )
        .await;
        match result {
            Ok(Heard { text, unsure }) => batch.push(SegmentText { start_ms: seg.start_ms, end_ms: seg.end_ms, text, unsure }),
            // Keep what was done before it.
            Err(e) => {
                failed = Some(e);
                break;
            }
        }
        if batch.len() >= WRITE_EVERY {
            write(&mut batch)?;
        }
    }
    write(&mut batch)?;
    match failed {
        Some(e) => Err(e),
        None => Ok(outcome),
    }
}

/// What was heard in one turn.
#[derive(Debug, Clone, Default)]
struct Heard {
    text: String,
    /// The text may be wrong.
    unsure: bool,
}

impl From<transcription::Inference> for Heard {
    fn from(r: transcription::Inference) -> Self {
        Self { text: r.text, unsure: r.unsure }
    }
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
) -> Result<Heard, String> {
    if seg.end_ms < seg.start_ms + MIN_SEGMENT_MS {
        return Ok(Heard::default());
    }
    let (level, samples) = extract_segment(std::path::Path::new(source), segment_path, seg.start_ms, seg.end_ms)?;
    if samples < (MIN_SEGMENT_MS * 16) as usize || level < SILENCE_RMS {
        let _ = std::fs::remove_file(segment_path);
        return Ok(Heard::default());
    }
    let result = match (remote, main) {
        // Remote models don't say how sure they are.
        (Some(config), _) => transcribe_via_api(config, segment_path).await.map(|text| Heard { text, unsure: false }),
        (None, Some(main)) => match english {
            Some(en) => match en.transcribe(segment_path, "auto").await {
                Ok(r) if r.english_prob >= ENGLISH_THRESHOLD => Ok(r.into()),
                Ok(_) => main.transcribe(segment_path, language).await.map(Heard::from),
                Err(e) => Err(e),
            },
            None => main.transcribe(segment_path, language).await.map(Heard::from),
        },
        (None, None) => Err("No model".into()),
    };
    let _ = std::fs::remove_file(segment_path);
    Ok(result.unwrap_or_else(|e| {
        warn!("[transcribe] {}..{} ms: {}", seg.start_ms, seg.end_ms, e);
        Heard { text: format!("[Transcription error: {}]", e), unsure: false }
    }))
}

/// Runs the configured AI command with `input` on stdin and returns its stdout.
#[tauri::command]
async fn run_ai_command(app: tauri::AppHandle, command: String, input: String) -> Result<String, String> {
    let work_dir = paths::app_data_dir(&app)?.join("ai_workdir");
    ai::run_command(&command, &input, &work_dir).await
}

/// Writes the recording at `recording` (its `recording.json`) as subtitles to `path`, with
/// names resolved here rather than taken from the window.
#[tauri::command]
fn export_transcript(app: tauri::AppHandle, recording: String, path: String, format: String) -> Result<(), String> {
    let state = load_project(std::path::Path::new(&recording))?;
    let people = people::load(&app);
    let names: Vec<String> = state.segments.iter().map(|s| people::display_name(&s.user_id, &state, &people)).collect();
    let p = std::path::Path::new(&path);
    match format.as_str() {
        "srt" => export_srt(p, &state.segments, &state.transcript_texts, &names),
        "vtt" => export_vtt(p, &state.segments, &state.transcript_texts, &names),
        _ => Err(format!("Unsupported format: {}", format)),
    }
}

#[tauri::command]
fn list_people(app: tauri::AppHandle) -> people::People {
    people::load(&app)
}

/// Sets the name you gave someone; empty clears it.
#[tauri::command]
fn set_alias(app: tauri::AppHandle, user_id: String, alias: String) -> Result<(), String> {
    people::set_alias(&app, &user_id, &alias)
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

    let builder = tauri::Builder::default()
        // Must be first: a second launch (e.g. from the Start menu while in the tray) shows this
        // window instead of starting another copy with its own Discord connection.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| tray::show_main_window(app)))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![tray::MINIMIZED_ARG]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Size and position come back after a restart. Not visibility: the window is shown in
        // setup unless started minimized, and the plugin would otherwise undo `--minimized`.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(tauri_plugin_window_state::StateFlags::all() & !tauri_plugin_window_state::StateFlags::VISIBLE)
                .build(),
        )
        .plugin(tauri_plugin_log::Builder::default().skip_logger().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_store::Builder::default().build());
    #[cfg(target_os = "linux")]
    let builder = builder.plugin(media::plugin());
    builder
        .setup(|app| {
            paths::ensure_directories(app.handle())?;
            remove_old_engines(&paths::engines_dir(app.handle())?);
            tray::create(app.handle())?;
            auto_record::spawn(app.handle().clone());
            queue::start(app.handle().clone());
            // The window starts hidden (tauri.conf.json); show it unless started with Windows.
            if !std::env::args().any(|a| a == tray::MINIMIZED_ARG) {
                tray::show_main_window(app.handle());
            }
            spawn_discord_reconnect(app.handle().clone());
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
            recording_in_progress,
            search_recordings,
            open_settings_window,
            run_ai_command,
            get_app_data_dir,
            get_log_file_path,
            get_recordings_dir,
            get_models_dir,
            get_engines_dir,
            storage_usage_command,
            discord_rpc_connect,
            discord_rpc_connection_state,
            discord_accounts,
            forget_discord_account,
            get_channel_info_command,
            outside::open_outside,
            outside::updated_by_package_manager,
            restart_app,
            auto_record::auto_record_skipped,
            start_recording,
            stop_recording,
            set_live_transcription,
            live_transcription_state,
            transcription_blocker,
            save_project_command,
            load_project_command,
            list_projects_with_meta_command,
            delete_project_command,
            purge_recent_command,
            set_project_saved_command,
            export_transcript,
            list_people,
            set_alias,
            list_models_command,
            download_model_command,
            list_installed_model_names_command,
            list_remote_models_command,
            enqueue_transcription,
            retry_transcription,
            cancel_transcription,
            transcription_queue,
            transcribe_segment,
            engine_status_command,
            gpu_devices_command,
            list_audio_devices_command,
            measure_audio_level_command,
            download_engine_command,
            remove_engine_command,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, event| {
            // A whisper-server would outlive the app. A job it was on goes on at the next start.
            if let tauri::RunEvent::Exit = event {
                transcription::stop_servers();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::unless_stopped;
    use std::time::{Duration, Instant};

    #[tokio::test]
    async fn stopping_ends_the_wait_for_a_download() {
        assert_eq!(unless_stopped(|| false, async { 1 }).await, Some(1));
        let start = Instant::now();
        let stop = || start.elapsed() > Duration::from_millis(300);
        assert_eq!(unless_stopped(stop, tokio::time::sleep(Duration::from_secs(60))).await, None);
        assert!(start.elapsed() < Duration::from_secs(10));
    }
}
