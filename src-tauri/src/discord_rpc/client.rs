//! Discord RPC client over IPC (see `ipc` for the per-system transport).
//!
//! Auth uses the OAuth2 public client flow with PKCE, so the user only needs a Client ID
//! (no Client Secret, no RPC Origin). Channel changes are detected by polling
//! GET_SELECTED_VOICE_CHANNEL.
//!
//! Discord answers as the account that is active in it, named in READY, and refuses another
//! account's token. So a saved login is looked up only once READY has said who it is
//! (`token_store.rs`). Switching accounts in Discord closes the connection.
//!
//! Only one connection is active at a time: starting a new one aborts the previous one, and
//! only the current connection (by generation) may write the global channel/connected state.

use crate::discord_rpc::events::SpeakingEvent;
use crate::discord_rpc::ipc::{IpcReader, IpcWriter};
use crate::discord_rpc::token_store::{forget_login, load_logins, save_login, Login};
use crate::discord_rpc::Account;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::sync::mpsc;

/// OAuth2 scopes requested in AUTHORIZE.
///
/// - `identify`: user id from AUTHENTICATE
/// - `rpc`: GET_SELECTED_VOICE_CHANNEL, SPEAKING_START/SPEAKING_STOP and GET_GUILD
///
/// The narrower `["identify", "rpc.voice.read", "guilds"]` fails: Discord returns an empty
/// OAuth2 error after the user approves. With `guilds`, guild names come from the REST
/// endpoint `GET /users/@me/guilds` instead of GET_GUILD (see `has_scope("guilds")`).
pub const OAUTH_SCOPES: &[&str] = &["rpc", "identify"];

/// Sent as `redirect_uri` in the code exchange. Must be listed under OAuth2 Redirects
/// in the Discord app.
pub const OAUTH_REDIRECT_URI: &str = "https://localhost";


fn has_scope(scope: &str) -> bool {
    OAUTH_SCOPES.contains(&scope)
}

/// User-facing message for when Discord refuses the requested scopes.
fn scope_rejected_message(detail: &str) -> String {
    format!(
        "This Discord account is not allowed to use the permissions d-scribe asks for ({}). \
         Only accounts on the app's App Testers list can use them, and that includes the app's \
         owner. In the Discord Developer Portal, add this account under App Testers, or ask the \
         app owner to add you. If you switch between accounts in Discord, check which one is \
         active. Discord said: {}",
        OAUTH_SCOPES.join(", "),
        detail
    )
}

struct TokenSet {
    access_token: String,
    refresh_token: Option<String>,
}

/// PKCE verifier and S256 challenge, generated fresh for each authorization.
struct Pkce {
    verifier: String,
    challenge: String,
}

impl Pkce {
    fn generate() -> Self {
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut bytes);
        let verifier = URL_SAFE_NO_PAD.encode(bytes);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        Self { verifier, challenge }
    }
}

async fn post_token(form: &[(&str, &str)]) -> Result<TokenSet, String> {
    let response = reqwest::Client::new()
        .post(format!("{}/oauth2/token", crate::discord_rpc::fake::api_base()))
        .form(form)
        .send()
        .await
        .map_err(|e| format!("Could not reach Discord: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if body.contains("invalid_scope") {
            return Err(scope_rejected_message(&body));
        }
        let mut msg = format!("Discord token request failed ({}): {}", status, body);
        if body.contains("invalid_client") {
            msg.push_str(". Turn on Public Client in the OAuth2 page of your Discord app.");
        } else if body.contains("redirect_uri") {
            msg.push_str(&format!(
                ". Add {} under Redirects in the OAuth2 page of your Discord app.",
                OAUTH_REDIRECT_URI
            ));
        }
        return Err(msg);
    }

    let data: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
    let access_token = data
        .get("access_token")
        .and_then(|v| v.as_str())
        .ok_or("No access_token in Discord token response")?
        .to_string();
    let refresh_token = data
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(String::from);
    Ok(TokenSet {
        access_token,
        refresh_token,
    })
}

/// Exchange an RPC authorization code for tokens (public client: no secret, PKCE verifier).
async fn exchange_code(client_id: &str, code: &str, code_verifier: &str) -> Result<TokenSet, String> {
    post_token(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("client_id", client_id),
        ("code_verifier", code_verifier),
        ("redirect_uri", OAUTH_REDIRECT_URI),
    ])
    .await
}

/// Exchange a saved login's refresh token for an access token. Discord rotates refresh tokens,
/// so the new one is saved right away. In its own task: an attempt that is given up on must not
/// lose the new token. None when Discord no longer accepts the login, which is then forgotten.
async fn renew(logins: &Path, account: &Account, login: Login) -> Result<Option<String>, String> {
    let (path, account) = (logins.to_path_buf(), account.clone());
    tokio::spawn(async move {
        let tokens = post_token(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", login.refresh_token.as_str()),
            ("client_id", login.client_id.as_str()),
        ])
        .await;
        let tokens = match tokens {
            Ok(t) => t,
            Err(e) if e.contains("invalid_grant") => {
                log::warn!("[discord-rpc] Discord no longer accepts the login of {}: {}", account.username, e);
                forget_login(&path, &account.id)?;
                return Ok(None);
            }
            Err(e) => return Err(e),
        };
        let refresh_token = tokens.refresh_token.unwrap_or(login.refresh_token);
        save_login(&path, &account.id, Login { client_id: login.client_id, refresh_token, username: account.username })?;
        Ok(Some(tokens.access_token))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// How to sign in.
#[derive(Clone, Copy, PartialEq)]
enum SignIn {
    /// Discord asks you to approve d-scribe.
    Popup,
    /// With the login saved for the active account.
    Saved,
}

#[derive(Debug, PartialEq)]
enum ConnectError {
    /// No saved login for the active account. The connection stays open, unused, until you
    /// switch accounts.
    NoLogin(Account),
    /// The active account's login was made with this other Discord app, and an app is chosen
    /// when the connection opens.
    OtherApp(String),
    Failed(String),
}

impl From<String> for ConnectError {
    fn from(e: String) -> Self {
        ConnectError::Failed(e)
    }
}

/// Connect as the active account, asking you to approve it in Discord, and save the login.
pub async fn connect(client_id: &str, logins: &Path, tx: mpsc::UnboundedSender<SpeakingEvent>) -> Result<(), String> {
    match start(client_id, SignIn::Popup, logins, tx).await {
        Ok(()) => Ok(()),
        Err(ConnectError::Failed(e)) => Err(e),
        Err(e) => Err(format!("{e:?}")),
    }
}

/// What came of `connect_saved`.
#[derive(Debug, PartialEq)]
pub enum Reconnected {
    Connected,
    /// d-scribe has logins, but not for the account Discord is signed in as.
    NoLogin(Account),
    /// Nothing is saved: connect in Settings first.
    NoLogins,
}

/// Connect as whichever account is active in Discord, with its saved login and without a popup.
pub async fn connect_saved(logins: &Path, tx: mpsc::UnboundedSender<SpeakingEvent>) -> Result<Reconnected, String> {
    let Some(mut app) = load_logins(logins)?.into_values().next().map(|l| l.client_id) else {
        return Ok(Reconnected::NoLogins);
    };
    // Twice at most: which app the login needs is known once Discord has named the account.
    for _ in 0..2 {
        match start(&app, SignIn::Saved, logins, tx.clone()).await {
            Ok(()) => return Ok(Reconnected::Connected),
            Err(ConnectError::NoLogin(account)) => return Ok(Reconnected::NoLogin(account)),
            Err(ConnectError::OtherApp(id)) => app = id,
            Err(ConnectError::Failed(e)) => return Err(e),
        }
    }
    Err("The account in Discord changed while connecting".into())
}

/// Close the connection, if there is one.
pub fn disconnect() {
    connection::begin_generation();
}

async fn start(
    client_id: &str,
    sign_in: SignIn,
    logins: &Path,
    tx: mpsc::UnboundedSender<SpeakingEvent>,
) -> Result<(), ConnectError> {
    let generation = connection::begin_generation();
    let (reader, writer) = crate::discord_rpc::ipc::connect_ipc(client_id).await?;
    run_on(generation, reader, writer, tx, client_id, sign_in, logins).await
}

async fn run_on(
    generation: u64,
    reader: IpcReader,
    writer: IpcWriter,
    tx: mpsc::UnboundedSender<SpeakingEvent>,
    client_id: &str,
    sign_in: SignIn,
    logins: &Path,
) -> Result<(), ConnectError> {
    let conn = connection::Conn::new(reader, writer, tx);
    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
    let handle = tokio::spawn(connection::run(
        conn,
        generation,
        client_id.to_string(),
        sign_in,
        PathBuf::from(logins),
        ready_tx,
    ));
    connection::register_task(generation, handle.abort_handle());
    ready_rx.await.map_err(|_| "Discord connection was stopped".to_string())?
}

mod connection {
    use super::*;
    use crate::discord_rpc::events::ChannelInfo;
    use crate::discord_rpc::ipc::{OPCODE_CLOSE, OPCODE_FRAME, OPCODE_PING};
    use crate::discord_rpc::{clear_channel_info, set_account, set_channel_info, set_rpc_connected};
    use crate::session::VoiceFlags;
    use log::{debug, error, info, warn};
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use tokio::task::AbortHandle;
    use tokio::time::MissedTickBehavior;
    use uuid::Uuid;

    const CHANNEL_POLL_INTERVAL: Duration = Duration::from_secs(2);
    const GUILD_RETRY_DELAY: Duration = Duration::from_secs(30);
    const SPEAKING_EVENTS: [&str; 2] = ["SPEAKING_START", "SPEAKING_STOP"];
    /// Joins, leaves and mute changes in the channel. A failure here is logged, not fatal:
    /// the channel poll still sees who is there.
    const VOICE_STATE_EVENTS: [&str; 3] = ["VOICE_STATE_CREATE", "VOICE_STATE_UPDATE", "VOICE_STATE_DELETE"];
    /// Events without a channel: channel switches (read the channel at once instead of at the
    /// next poll), and Discord's devices and voice connection, logged for bug reports.
    const GLOBAL_EVENTS: [&str; 3] = ["VOICE_CHANNEL_SELECT", "VOICE_SETTINGS_UPDATE", "VOICE_CONNECTION_STATUS"];
    /// The voice connection's ping is logged at most this often.
    const PING_LOG_EVERY: Duration = Duration::from_secs(60);
    const RPC_ERROR_OAUTH2: i64 = 5000;

    // ---- Single active connection ----

    static GENERATION: AtomicU64 = AtomicU64::new(0);
    static ACTIVE_TASK: Mutex<Option<AbortHandle>> = Mutex::new(None);

    fn is_current(generation: u64) -> bool {
        GENERATION.load(Ordering::SeqCst) == generation
    }

    /// Stop the previous connection, reset global state and return the new generation.
    pub(super) fn begin_generation() -> u64 {
        let mut active = ACTIVE_TASK.lock().unwrap();
        let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(old) = active.take() {
            old.abort();
        }
        set_rpc_connected(false);
        clear_channel_info();
        set_account(None);
        generation
    }

    /// Track the task for `generation`, or abort it if a newer connection already started.
    pub(super) fn register_task(generation: u64, handle: AbortHandle) {
        let mut active = ACTIVE_TASK.lock().unwrap();
        if is_current(generation) {
            if let Some(old) = active.replace(handle) {
                old.abort();
            }
        } else {
            handle.abort();
        }
    }

    // ---- Protocol helpers ----

    type Frame = Result<(u32, String), String>;

    fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
        v.get(key).and_then(|v| v.as_str())
    }

    #[derive(Debug)]
    enum RpcError {
        /// Discord answered the command with an ERROR event.
        Command { code: Option<i64>, message: String },
        /// The pipe failed or closed. The connection is gone.
        Transport(String),
    }

    impl RpcError {
        fn from_data(data: &Value) -> Self {
            RpcError::Command {
                code: data.get("code").and_then(|v| v.as_i64()),
                message: str_field(data, "message")
                    .unwrap_or("Unknown error")
                    .to_string(),
            }
        }
    }

    impl From<RpcError> for String {
        fn from(e: RpcError) -> String {
            match e {
                RpcError::Command {
                    code: Some(code),
                    message,
                } => format!("{} (code {})", message, code),
                RpcError::Command { code: None, message } => message,
                RpcError::Transport(message) => message,
            }
        }
    }

    /// Map an AUTHORIZE error to a user-facing message.
    fn authorize_error(err: RpcError) -> String {
        let (code, message) = match err {
            RpcError::Command { code, message } => (code, message),
            RpcError::Transport(message) => return message,
        };
        let lower = message.to_lowercase();
        let denied = lower.contains("denied") || lower.contains("cancel");
        let scope_rejected = lower.contains("invalid_scope")
            || lower.contains("scope")
            || (code == Some(RPC_ERROR_OAUTH2) && !denied);
        if scope_rejected {
            scope_rejected_message(&message)
        } else if denied {
            "Authorization was cancelled. Click Connect and approve the request in the Discord popup."
                .to_string()
        } else {
            format!("Discord authorization failed: {}", message)
        }
    }

    fn close_message(text: &str) -> String {
        let reason = serde_json::from_str::<Value>(text)
            .ok()
            .and_then(|v| str_field(&v, "message").map(String::from))
            .unwrap_or_else(|| "no reason given".into());
        format!("Discord closed the connection: {}", reason)
    }

    /// One IPC connection. A reader task forwards frames into a channel so the main loop can
    /// wait on frames, the poll timer and background lookups at the same time (pipe reads are
    /// not cancel-safe).
    pub(super) struct Conn {
        writer: IpcWriter,
        frames: mpsc::UnboundedReceiver<Frame>,
        reader_task: tokio::task::JoinHandle<()>,
        speaking_tx: mpsc::UnboundedSender<SpeakingEvent>,
        /// VOICE_STATE_* events (name, data) waiting for the channel tracker.
        voice_events: Vec<(String, Value)>,
        /// VOICE_CHANNEL_SELECT arrived: read the selected channel now.
        channel_selected: bool,
        /// Last VOICE_CONNECTION_STATUS state, and when the ping was last logged.
        connection_state: Option<String>,
        ping_logged: Option<Instant>,
    }

    impl Drop for Conn {
        fn drop(&mut self) {
            // Dropping the read half (with the writer) closes the pipe.
            self.reader_task.abort();
        }
    }

    impl Conn {
        pub(super) fn new(
            mut reader: IpcReader,
            writer: IpcWriter,
            speaking_tx: mpsc::UnboundedSender<SpeakingEvent>,
        ) -> Self {
            let (frame_tx, frames) = mpsc::unbounded_channel();
            let reader_task = tokio::spawn(async move {
                loop {
                    match reader.recv_frame().await {
                        Ok(Some(frame)) => {
                            if frame_tx.send(Ok(frame)).is_err() {
                                break;
                            }
                        }
                        Ok(None) => break,
                        Err(e) => {
                            let _ = frame_tx.send(Err(e));
                            break;
                        }
                    }
                }
            });
            Self {
                writer,
                frames,
                reader_task,
                speaking_tx,
                voice_events: Vec::new(),
                channel_selected: false,
                connection_state: None,
                ping_logged: None,
            }
        }

        /// Handle a raw frame (answers PING). Returns the JSON payload for FRAME opcodes.
        async fn process_frame(&mut self, frame: Frame) -> Result<Option<Value>, String> {
            let (opcode, text) = frame?;
            match opcode {
                OPCODE_FRAME => match serde_json::from_str::<Value>(&text) {
                    Ok(v) => Ok(Some(v)),
                    Err(e) => {
                        debug!("[discord-rpc] Ignoring unparsable frame: {}", e);
                        Ok(None)
                    }
                },
                OPCODE_CLOSE => Err(close_message(&text)),
                OPCODE_PING => {
                    self.writer.send_pong(&text).await?;
                    Ok(None)
                }
                _ => Ok(None),
            }
        }

        async fn next_payload(&mut self) -> Result<Value, String> {
            loop {
                let frame = self
                    .frames
                    .recv()
                    .await
                    .ok_or_else(|| "Discord closed the connection".to_string())?;
                if let Some(payload) = self.process_frame(frame).await? {
                    return Ok(payload);
                }
            }
        }

        /// Send a command and wait for its response. Events that arrive meanwhile are dispatched.
        async fn request(
            &mut self,
            cmd: &str,
            args: Value,
            evt: Option<&str>,
        ) -> Result<Value, RpcError> {
            let nonce = Uuid::new_v4().to_string();
            let mut payload = json!({ "cmd": cmd, "nonce": nonce, "args": args });
            if let Some(evt) = evt {
                payload["evt"] = json!(evt);
            }
            self.writer
                .send_json(&payload.to_string())
                .await
                .map_err(RpcError::Transport)?;
            loop {
                let p = self.next_payload().await.map_err(RpcError::Transport)?;
                if str_field(&p, "nonce") == Some(nonce.as_str()) {
                    let data = p.get("data").cloned().unwrap_or(Value::Null);
                    if str_field(&p, "evt") == Some("ERROR") {
                        return Err(RpcError::from_data(&data));
                    }
                    return Ok(data);
                }
                self.dispatch_event(&p).map_err(RpcError::Transport)?;
            }
        }

        /// Handle an unsolicited payload: forward speaking events, fail on connection errors.
        fn dispatch_event(&mut self, p: &Value) -> Result<(), String> {
            let data = p.get("data").unwrap_or(&Value::Null);
            match str_field(p, "evt") {
                Some(evt @ ("SPEAKING_START" | "SPEAKING_STOP")) => {
                    if let Some(user_id) = str_field(data, "user_id") {
                        debug!("[discord-rpc] {} user_id={}", evt, user_id);
                        let user_id = user_id.to_string();
                        let event = if evt == "SPEAKING_START" {
                            SpeakingEvent::Start { user_id }
                        } else {
                            SpeakingEvent::Stop { user_id }
                        };
                        let _ = self.speaking_tx.send(event);
                    }
                    Ok(())
                }
                Some(evt @ ("VOICE_STATE_CREATE" | "VOICE_STATE_UPDATE" | "VOICE_STATE_DELETE")) => {
                    self.voice_events.push((evt.to_string(), data.clone()));
                    Ok(())
                }
                Some("VOICE_CHANNEL_SELECT") => {
                    debug!("[discord-rpc] VOICE_CHANNEL_SELECT {}", data);
                    self.channel_selected = true;
                    Ok(())
                }
                Some("VOICE_SETTINGS_UPDATE") => {
                    log_voice_settings(data);
                    Ok(())
                }
                Some("VOICE_CONNECTION_STATUS") => {
                    self.log_connection(data);
                    Ok(())
                }
                Some("ERROR") => {
                    let err = RpcError::from_data(data);
                    if str_field(p, "nonce").is_some() {
                        warn!(
                            "[discord-rpc] Error for an earlier command: {}",
                            String::from(err)
                        );
                        Ok(())
                    } else {
                        Err(err.into())
                    }
                }
                _ => Ok(()),
            }
        }

        /// Waits until Discord is ready, and returns the account that is active in it.
        async fn wait_ready(&mut self) -> Result<Account, String> {
            loop {
                let p = self.next_payload().await?;
                match str_field(&p, "evt") {
                    Some("READY") => {
                        let user = p.pointer("/data/user").unwrap_or(&Value::Null);
                        let id = str_field(user, "id").ok_or("Discord isn't signed in to an account")?;
                        let username = str_field(user, "username").unwrap_or(id);
                        info!("[discord-rpc] READY, Discord is signed in as {}", username);
                        return Ok(Account { id: id.to_string(), username: username.to_string() });
                    }
                    Some("ERROR") => {
                        return Err(RpcError::from_data(p.get("data").unwrap_or(&Value::Null)).into())
                    }
                    _ => {}
                }
            }
        }

        /// State changes of Discord's voice connection, and its ping at most once a minute.
        fn log_connection(&mut self, data: &Value) {
            let state = str_field(data, "state").unwrap_or("?").to_string();
            let ping = data.get("average_ping").and_then(Value::as_f64).filter(|p| *p > 0.0);
            let host = str_field(data, "hostname").filter(|h| !h.is_empty());
            let ping_due = self.ping_logged.is_none_or(|at| at.elapsed() >= PING_LOG_EVERY);
            if self.connection_state.as_deref() != Some(state.as_str()) || (ping_due && ping.is_some()) {
                let details = match (host, ping) {
                    (Some(h), Some(p)) => format!(" (server {h}, average ping {p:.0} ms)"),
                    (Some(h), None) => format!(" (server {h})"),
                    (None, Some(p)) => format!(" (average ping {p:.0} ms)"),
                    (None, None) => String::new(),
                };
                info!("[discord-rpc] Voice connection {state}{details}");
                self.ping_logged = Some(Instant::now());
            }
            self.connection_state = Some(state);
        }

        /// Subscribes to the events that aren't tied to a channel and logs Discord's devices.
        /// Failures are logged: none of this is needed to record.
        async fn subscribe_global(&mut self) -> Result<(), RpcError> {
            for evt in GLOBAL_EVENTS {
                match self.request("SUBSCRIBE", json!({}), Some(evt)).await {
                    Err(RpcError::Transport(e)) => return Err(RpcError::Transport(e)),
                    Err(e) => warn!("[discord-rpc] SUBSCRIBE {} failed: {}", evt, String::from(e)),
                    Ok(_) => {}
                }
            }
            match self.request("GET_VOICE_SETTINGS", json!({}), None).await {
                Err(RpcError::Transport(e)) => return Err(RpcError::Transport(e)),
                Err(e) => warn!("[discord-rpc] GET_VOICE_SETTINGS failed: {}", String::from(e)),
                Ok(data) => log_voice_settings(&data),
            }
            Ok(())
        }

        /// (UN)SUBSCRIBE to the channel's speaking and voice-state events.
        async fn set_channel_subscriptions(
            &mut self,
            cmd: &str,
            channel_id: &str,
        ) -> Result<(), RpcError> {
            for evt in VOICE_STATE_EVENTS {
                match self.request(cmd, json!({ "channel_id": channel_id }), Some(evt)).await {
                    Err(RpcError::Transport(e)) => return Err(RpcError::Transport(e)),
                    Err(e) => warn!("[discord-rpc] {} {} failed: {}", cmd, evt, String::from(e)),
                    Ok(_) => {}
                }
            }
            for evt in SPEAKING_EVENTS {
                self.request(cmd, json!({ "channel_id": channel_id }), Some(evt))
                    .await
                    .map_err(|e| match e {
                        RpcError::Command { code, message } => RpcError::Command {
                            code,
                            message: format!("{} {} failed: {}", cmd, evt, message),
                        },
                        transport => transport,
                    })?;
            }
            Ok(())
        }
    }

    /// The name of the device Discord uses for `input` or `output` in a voice settings object.
    fn device_name(settings: &Value, which: &str) -> Option<String> {
        let side = settings.get(which)?;
        let id = str_field(side, "device_id")?;
        let name = side
            .get("available_devices")
            .and_then(Value::as_array)
            .and_then(|list| list.iter().find(|d| str_field(d, "id") == Some(id)))
            .and_then(|d| str_field(d, "name"))
            .unwrap_or(id);
        Some(name.to_string())
    }

    /// Logs Discord's microphone and speakers by name, and keeps the microphone for the check at
    /// recording start (`discord_rpc::discord_input`).
    fn log_voice_settings(settings: &Value) {
        static LOGGED: std::sync::Mutex<Option<(Option<String>, Option<String>)>> = std::sync::Mutex::new(None);
        let input = device_name(settings, "input");
        let output = device_name(settings, "output");
        // Discord sends its settings again right after the subscribe; log changes only.
        let devices = Some((input.clone(), output.clone()));
        if *LOGGED.lock().unwrap() == devices {
            return;
        }
        *LOGGED.lock().unwrap() = devices;
        info!(
            "[discord-rpc] Discord's microphone: {}, speakers: {}",
            input.as_deref().unwrap_or("?"),
            output.as_deref().unwrap_or("?")
        );
        crate::discord_rpc::set_discord_input(input);
    }

    async fn fetch_user_guilds(access_token: &str) -> Result<HashMap<String, String>, String> {
        let response = reqwest::Client::new()
            .get(format!("{}/v10/users/@me/guilds", crate::discord_rpc::fake::api_base()))
            .bearer_auth(access_token)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            return Err(format!("({}) {}", status, body));
        }
        let guilds: Vec<Value> = response.json().await.map_err(|e| e.to_string())?;
        Ok(guilds
            .iter()
            .filter_map(|g| Some((str_field(g, "id")?.to_string(), str_field(g, "name")?.to_string())))
            .collect())
    }

    fn user_labels(channel: &Value, self_user_id: Option<&str>) -> HashMap<String, String> {
        let mut labels = HashMap::new();
        if let Some(states) = channel.get("voice_states").and_then(|v| v.as_array()) {
            for vs in states {
                let user = vs.get("user").unwrap_or(&Value::Null);
                if let Some(uid) = str_field(user, "id") {
                    let label = str_field(vs, "nick")
                        .or_else(|| str_field(user, "username"))
                        .unwrap_or(uid);
                    labels.insert(uid.to_string(), label.to_string());
                }
            }
        }
        if let Some(uid) = self_user_id {
            labels
                .entry(uid.to_string())
                .or_insert_with(|| uid.to_string());
        }
        labels
    }

    fn voice(channel: &Value) -> HashMap<String, VoiceFlags> {
        let mut out = HashMap::new();
        for vs in channel.get("voice_states").and_then(|v| v.as_array()).into_iter().flatten() {
            let Some(uid) = vs.pointer("/user/id").and_then(Value::as_str) else { continue };
            let flags = vs
                .get("voice_state")
                .and_then(|v| serde_json::from_value::<VoiceFlags>(v.clone()).ok())
                .unwrap_or_default();
            out.insert(uid.to_string(), flags);
        }
        out
    }

    fn participants(channel: &Value) -> HashMap<String, crate::people::Participant> {
        let mut out = HashMap::new();
        for vs in channel.get("voice_states").and_then(|v| v.as_array()).into_iter().flatten() {
            let user = vs.get("user").unwrap_or(&Value::Null);
            let Some(uid) = str_field(user, "id") else { continue };
            out.insert(
                uid.to_string(),
                crate::people::Participant {
                    username: str_field(user, "username").map(String::from),
                    global_name: str_field(user, "global_name").map(String::from),
                    nick: str_field(vs, "nick").map(String::from),
                    avatar: str_field(user, "avatar").map(String::from),
                },
            );
        }
        out
    }

    type GuildFetchResult = Result<HashMap<String, String>, String>;

    /// Tracks the selected voice channel and keeps speaking subscriptions and ChannelInfo in sync.
    struct ChannelTracker {
        generation: u64,
        self_user_id: Option<String>,
        access_token: String,
        /// Last GET_SELECTED_VOICE_CHANNEL response, if in a channel.
        current_channel: Option<Value>,
        /// Channel we hold SPEAKING subscriptions for. None means (re)subscribe on next apply.
        subscribed_channel_id: Option<String>,
        /// Guild id -> name. Only successful lookups are stored.
        guild_names: HashMap<String, String>,
        /// Guild id -> icon URL, from GET_GUILD.
        guild_icons: HashMap<String, String>,
        guild_fetch_in_flight: bool,
        guild_retry_after: Option<Instant>,
        guild_tx: mpsc::UnboundedSender<GuildFetchResult>,
        guild_rx: mpsc::UnboundedReceiver<GuildFetchResult>,
    }

    impl ChannelTracker {
        fn new(generation: u64, self_user_id: Option<String>, access_token: String) -> Self {
            let (guild_tx, guild_rx) = mpsc::unbounded_channel();
            Self {
                generation,
                self_user_id,
                access_token,
                current_channel: None,
                subscribed_channel_id: None,
                guild_names: HashMap::new(),
                guild_icons: HashMap::new(),
                guild_fetch_in_flight: false,
                guild_retry_after: None,
                guild_tx,
                guild_rx,
            }
        }

        fn current_channel_id(&self) -> Option<&str> {
            self.current_channel.as_ref().and_then(|c| str_field(c, "id"))
        }

        fn current_guild_id(&self) -> Option<&str> {
            self.current_channel
                .as_ref()
                .and_then(|c| str_field(c, "guild_id"))
        }

        /// Write ChannelInfo for the current channel (only if this is the active connection).
        fn publish(&self) {
            if !is_current(self.generation) {
                return;
            }
            let Some(channel) = &self.current_channel else {
                clear_channel_info();
                return;
            };
            let Some(channel_id) = str_field(channel, "id") else {
                return;
            };
            let guild_id = str_field(channel, "guild_id").map(String::from);
            let guild_name = guild_id
                .as_ref()
                .and_then(|gid| self.guild_names.get(gid).cloned());
            let guild_icon_url = guild_id.as_ref().and_then(|gid| self.guild_icons.get(gid).cloned());
            set_channel_info(ChannelInfo {
                channel_id: channel_id.to_string(),
                channel_name: str_field(channel, "name").map(String::from),
                channel_type: channel.get("type").and_then(|v| v.as_u64()).map(|n| n as u8),
                guild_id,
                guild_name,
                self_user_id: self.self_user_id.clone(),
                user_labels: user_labels(channel, self.self_user_id.as_deref()),
                participants: participants(channel),
                voice: voice(channel),
                guild_icon_url,
            });
        }

        /// Make sure the guild name is known or being looked up. The REST lookup runs in the
        /// background so speaking events are not held up; its result arrives on `guild_rx`.
        async fn ensure_guild_name(&mut self, conn: &mut Conn, guild_id: &str) -> Result<(), RpcError> {
            if self.guild_names.contains_key(guild_id) || self.guild_fetch_in_flight {
                return Ok(());
            }
            if let Some(after) = self.guild_retry_after {
                if Instant::now() < after {
                    return Ok(());
                }
            }
            if has_scope("guilds") {
                self.guild_fetch_in_flight = true;
                let token = self.access_token.clone();
                let tx = self.guild_tx.clone();
                tokio::spawn(async move {
                    let _ = tx.send(fetch_user_guilds(&token).await);
                });
            } else {
                // Full `rpc` scope: GET_GUILD. request() keeps dispatching speaking events.
                match conn
                    .request("GET_GUILD", json!({ "guild_id": guild_id }), None)
                    .await
                {
                    Ok(d) => match str_field(&d, "name") {
                        Some(name) => {
                            self.guild_names.insert(guild_id.to_string(), name.to_string());
                            if let Some(icon) = str_field(&d, "icon_url") {
                                self.guild_icons.insert(guild_id.to_string(), icon.to_string());
                            }
                        }
                        None => self.guild_retry_after = Some(Instant::now() + GUILD_RETRY_DELAY),
                    },
                    Err(RpcError::Transport(e)) => return Err(RpcError::Transport(e)),
                    Err(e) => {
                        warn!("[discord-rpc] GET_GUILD failed: {}", String::from(e));
                        self.guild_retry_after = Some(Instant::now() + GUILD_RETRY_DELAY);
                    }
                }
            }
            Ok(())
        }

        fn on_guilds_fetched(&mut self, result: GuildFetchResult) {
            self.guild_fetch_in_flight = false;
            match result {
                Ok(map) => {
                    self.guild_names = map;
                    let missing = self
                        .current_guild_id()
                        .is_some_and(|gid| !self.guild_names.contains_key(gid));
                    self.guild_retry_after =
                        missing.then(|| Instant::now() + GUILD_RETRY_DELAY);
                    self.publish();
                }
                Err(e) => {
                    warn!("[discord-rpc] Could not load guild names: {}", e);
                    self.guild_retry_after = Some(Instant::now() + GUILD_RETRY_DELAY);
                }
            }
        }

        /// Apply a GET_SELECTED_VOICE_CHANNEL response (channel object or null).
        /// Command errors (e.g. a failed SUBSCRIBE) are returned after state is updated, so
        /// the next poll retries them.
        async fn apply(&mut self, conn: &mut Conn, channel: &Value) -> Result<(), RpcError> {
            let new_id = str_field(channel, "id").map(String::from);

            if self.subscribed_channel_id.is_some() && self.subscribed_channel_id != new_id {
                let old = self.subscribed_channel_id.take().unwrap_or_default();
                match conn.set_channel_subscriptions("UNSUBSCRIBE", &old).await {
                    Err(RpcError::Transport(e)) => return Err(RpcError::Transport(e)),
                    Err(e) => warn!("[discord-rpc] {}", String::from(e)),
                    Ok(()) => {}
                }
            }

            let Some(new_id) = new_id else {
                if self.current_channel.take().is_some() {
                    info!("[discord-rpc] User left voice channel");
                    self.publish();
                }
                return Ok(());
            };

            if self.current_channel_id() != Some(new_id.as_str()) {
                // Voice states from the channel we left don't belong to this one.
                conn.voice_events.clear();
                info!(
                    "[discord-rpc] Voice channel: {} ({})",
                    str_field(channel, "name").unwrap_or("?"),
                    new_id
                );
            }
            self.current_channel = Some(channel.clone());
            if let Some(gid) = str_field(channel, "guild_id") {
                self.ensure_guild_name(conn, gid).await?;
            }
            self.publish();

            if self.subscribed_channel_id.is_none() {
                conn.set_channel_subscriptions("SUBSCRIBE", &new_id).await?;
                self.subscribed_channel_id = Some(new_id);
            }
            Ok(())
        }

        /// Applies the voice-state events that arrived to the channel's member list.
        fn apply_voice_events(&mut self, conn: &mut Conn) {
            if conn.voice_events.is_empty() {
                return;
            }
            let events: Vec<(String, Value)> = conn.voice_events.drain(..).collect();
            let Some(channel) = self.current_channel.as_mut() else { return };
            if !channel.get("voice_states").is_some_and(Value::is_array) {
                channel["voice_states"] = json!([]);
            }
            let states = channel["voice_states"].as_array_mut().unwrap();
            for (evt, data) in events {
                let Some(uid) = data.pointer("/user/id").and_then(Value::as_str) else { continue };
                let known = states.iter().any(|vs| vs.pointer("/user/id").and_then(Value::as_str) == Some(uid));
                let name = data.pointer("/user/username").and_then(Value::as_str).unwrap_or(uid);
                match evt.as_str() {
                    "VOICE_STATE_DELETE" if known => info!("[discord-rpc] {} left the channel", name),
                    "VOICE_STATE_CREATE" | "VOICE_STATE_UPDATE" if !known => info!("[discord-rpc] {} joined the channel", name),
                    _ => debug!("[discord-rpc] {} for {}", evt, name),
                }
                states.retain(|vs| vs.pointer("/user/id").and_then(Value::as_str) != Some(uid));
                if evt != "VOICE_STATE_DELETE" {
                    states.push(data);
                }
            }
            self.publish();
        }

        async fn poll_selected_channel(&mut self, conn: &mut Conn) -> Result<(), RpcError> {
            let channel = conn
                .request("GET_SELECTED_VOICE_CHANNEL", json!({}), None)
                .await?;
            self.apply(conn, &channel).await
        }

        async fn run_loop(&mut self, conn: &mut Conn) -> Result<(), String> {
            let mut interval = tokio::time::interval(CHANNEL_POLL_INTERVAL);
            interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
            interval.tick().await; // first tick fires immediately
            loop {
                tokio::select! {
                    frame = conn.frames.recv() => {
                        let Some(frame) = frame else { return Ok(()) };
                        if let Some(p) = conn.process_frame(frame).await? {
                            conn.dispatch_event(&p)?;
                        }
                    }
                    Some(result) = self.guild_rx.recv() => {
                        self.on_guilds_fetched(result);
                    }
                    _ = interval.tick() => {
                        match self.poll_selected_channel(conn).await {
                            Ok(()) => {}
                            Err(RpcError::Transport(e)) => return Err(e),
                            Err(e) => warn!(
                                "[discord-rpc] Channel poll failed, retrying: {}",
                                String::from(e)
                            ),
                        }
                    }
                }
                self.apply_voice_events(conn);
                if std::mem::take(&mut conn.channel_selected) {
                    match self.poll_selected_channel(conn).await {
                        Ok(()) => {}
                        Err(RpcError::Transport(e)) => return Err(e),
                        Err(e) => warn!("[discord-rpc] Reading the new channel failed: {}", String::from(e)),
                    }
                }
            }
        }
    }

    async fn authorize(conn: &mut Conn, client_id: &str) -> Result<TokenSet, String> {
        info!("[discord-rpc] Sending AUTHORIZE for app {} (approve in Discord popup)...", client_id);
        let pkce = Pkce::generate();
        let data = conn
            .request(
                "AUTHORIZE",
                json!({
                    "client_id": client_id,
                    "scopes": OAUTH_SCOPES,
                    "code_challenge": pkce.challenge,
                    "code_challenge_method": "S256",
                }),
                None,
            )
            .await
            .map_err(|e| {
                warn!("[discord-rpc] AUTHORIZE refused: {:?}", e);
                authorize_error(e)
            })?;
        let code = str_field(&data, "code").ok_or_else(|| {
            "Discord did not return an authorization code. Approve the request in the Discord popup."
                .to_string()
        })?;
        debug!("[discord-rpc] Got auth code, exchanging for token...");
        exchange_code(client_id, code, &pkce.verifier).await
    }

    /// READY, sign in as the account it names, AUTHENTICATE, then read the selected voice
    /// channel. Not being in a voice channel is fine: polling picks it up.
    async fn setup(
        conn: &mut Conn,
        generation: u64,
        client_id: &str,
        sign_in: SignIn,
        logins: &Path,
    ) -> Result<(ChannelTracker, Account), ConnectError> {
        info!("[discord-rpc] Waiting for READY...");
        let account = conn.wait_ready().await?;

        // The new login after a popup, saved once Discord has accepted it.
        let mut new_login = None;
        let access_token = match sign_in {
            SignIn::Popup => {
                let tokens = authorize(conn, client_id).await?;
                new_login = tokens.refresh_token;
                tokens.access_token
            }
            SignIn::Saved => {
                let Some(login) = load_logins(logins)?.remove(&account.id) else {
                    return Err(ConnectError::NoLogin(account));
                };
                if login.client_id != client_id {
                    return Err(ConnectError::OtherApp(login.client_id));
                }
                match renew(logins, &account, login).await? {
                    Some(token) => token,
                    None => return Err(ConnectError::NoLogin(account)),
                }
            }
        };

        let auth = conn
            .request(
                "AUTHENTICATE",
                json!({ "access_token": access_token.as_str() }),
                None,
            )
            .await
            .map_err(|e| format!("Discord rejected the access token: {}", String::from(e)))?;
        let self_user_id = auth
            .get("user")
            .and_then(|u| str_field(u, "id"))
            .map(String::from);
        if let Some(refresh_token) = new_login {
            let login = Login { client_id: client_id.to_string(), refresh_token, username: account.username.clone() };
            save_login(logins, &account.id, login)?;
        }

        conn.subscribe_global()
            .await
            .map_err(|e| format!("Could not subscribe to Discord's events: {}", String::from(e)))?;
        let mut tracker = ChannelTracker::new(generation, self_user_id, access_token);
        tracker
            .poll_selected_channel(conn)
            .await
            .map_err(|e| format!("Could not read the voice channel: {}", String::from(e)))?;
        Ok((tracker, account))
    }

    pub(super) async fn run(
        mut conn: Conn,
        generation: u64,
        client_id: String,
        sign_in: SignIn,
        logins: PathBuf,
        ready_tx: tokio::sync::oneshot::Sender<Result<(), ConnectError>>,
    ) {
        let mut tracker = match setup(&mut conn, generation, &client_id, sign_in, &logins).await {
            Ok((tracker, account)) => {
                info!("[discord-rpc] Connected as {}", account.username);
                if is_current(generation) {
                    set_account(Some((account, true)));
                    set_rpc_connected(true);
                }
                let _ = ready_tx.send(Ok(()));
                tracker
            }
            Err(ConnectError::NoLogin(account)) => {
                info!("[discord-rpc] No login saved for {}; waiting until you connect it or switch accounts", account.username);
                if is_current(generation) {
                    set_account(Some((account.clone(), false)));
                }
                let _ = ready_tx.send(Err(ConnectError::NoLogin(account)));
                // Discord closes the connection when you switch accounts.
                while conn.next_payload().await.is_ok() {}
                if is_current(generation) {
                    set_account(None);
                }
                return;
            }
            Err(e) => {
                if let ConnectError::Failed(e) = &e {
                    error!("[discord-rpc] Connect failed: {}", e);
                }
                let _ = ready_tx.send(Err(e));
                return;
            }
        };

        match tracker.run_loop(&mut conn).await {
            Ok(()) => info!("[discord-rpc] Discord closed the connection"),
            Err(e) => error!("[discord-rpc] Connection error: {}", e),
        }
        if is_current(generation) {
            set_rpc_connected(false);
            clear_channel_info();
            set_account(None);
        }
    }
}

#[cfg(test)]
mod tests {
    //! Runs the real connection against tools/fake-discord on an in-memory stream, with the
    //! token exchange going to the fake's HTTP endpoint.

    use super::*;
    use crate::discord_rpc::ipc::handshake;
    use crate::discord_rpc::{account_without_login, connected_account, get_channel_info, is_rpc_connected};
    use fake_discord::scenario::{Action, Channel, Member, Scenario, User};
    use fake_discord::FakeDiscord;
    use std::sync::Arc;
    use std::time::Duration;

    async fn connect(
        fake: &Arc<FakeDiscord>,
        sign_in: SignIn,
        client_id: &str,
        logins: &Path,
    ) -> (Result<(), ConnectError>, mpsc::UnboundedReceiver<SpeakingEvent>) {
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        tokio::spawn(fake.clone().serve(theirs));
        let (tx, rx) = mpsc::unbounded_channel();
        let generation = connection::begin_generation();
        let (reader, writer) = handshake(Box::new(ours), client_id).await.unwrap();
        let result = run_on(generation, reader, writer, tx, client_id, sign_in, logins).await;
        (result, rx)
    }

    async fn next_event(rx: &mut mpsc::UnboundedReceiver<SpeakingEvent>) -> SpeakingEvent {
        tokio::time::timeout(Duration::from_secs(5), rx.recv()).await.expect("no speaking event").unwrap()
    }

    // One test, since the connection state and the API override are global.
    #[tokio::test]
    async fn signs_in_tracks_the_channel_and_forwards_speaking() {
        let fake = FakeDiscord::new(Scenario {
            guilds: [("300".to_string(), "Fake server".to_string())].into(),
            ..Scenario::default()
        });
        let http = fake.serve_http("127.0.0.1:0").unwrap();
        std::env::set_var("DSCRIBE_DISCORD_API", format!("http://{}", http));
        fake.apply(Action::Join {
            channel: Channel {
                id: "301".into(),
                name: Some("General".into()),
                guild_id: Some("300".into()),
                kind: 2,
                members: vec![
                    Member { id: "201".into(), username: "alice".into(), nick: Some("Alice".into()), avatar: Some("a1b2".into()) },
                    Member { id: "202".into(), username: "bob".into(), nick: None, avatar: None },
                ],
            },
        });

        // First connect: popup approval, code exchange with PKCE, AUTHENTICATE.
        let dir = std::env::temp_dir().join(format!("d-scribe-logins-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let logins = dir.join("discord_tokens.json");
        let (result, mut rx) = connect(&fake, SignIn::Popup, "42", &logins).await;
        result.unwrap();
        let first = load_logins(&logins).unwrap()["100"].clone();
        assert_eq!((first.client_id.as_str(), first.username.as_str()), ("42", "you"));
        assert_eq!(connected_account().unwrap().id, "100");
        assert!(is_rpc_connected());
        let info = get_channel_info().expect("channel info is published");
        assert_eq!(info.channel_id, "301");
        assert_eq!(info.channel_name.as_deref(), Some("General"));
        assert_eq!(info.guild_name.as_deref(), Some("Fake server"));
        assert_eq!(info.guild_icon_url, Some(format!("{}/icons/300/icon.webp", std::env::var("DSCRIBE_DISCORD_API").unwrap())));
        assert_eq!(info.channel_type, Some(2));
        assert_eq!(info.self_user_id.as_deref(), Some("100"));
        assert_eq!(info.user_labels.len(), 3, "everyone in the call, including you");
        assert_eq!(info.user_labels.get("201").map(String::as_str), Some("Alice"));
        assert_eq!(info.user_labels.get("202").map(String::as_str), Some("bob"));
        let alice = &info.participants["201"];
        assert_eq!((alice.username.as_deref(), alice.global_name.as_deref()), (Some("alice"), Some("Alice")));
        assert_eq!(info.participants.len(), 3, "everyone in the call, including you");
        assert_eq!(alice.avatar.as_deref(), Some("a1b2"));
        assert_eq!(crate::discord_rpc::discord_input().as_deref(), Some("Default"), "Discord's microphone, for the log");

        fake.apply(Action::Speak { user: "201".into(), seconds: Some(0.05), wav: None });
        assert!(matches!(next_event(&mut rx).await, SpeakingEvent::Start { ref user_id } if user_id == "201"));
        assert!(matches!(next_event(&mut rx).await, SpeakingEvent::Stop { ref user_id } if user_id == "201"));

        // Joins, mutes and leaves reach the channel info without waiting for the 2 s poll.
        let carol = Member { id: "203".into(), username: "carol".into(), nick: None, avatar: None };
        fake.apply(Action::AddMember { member: carol });
        fake.apply(Action::Voice { user: "201".into(), self_mute: true, self_deaf: false, mute: false, deaf: false });
        fake.apply(Action::RemoveMember { id: "202".into() });
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        let info = loop {
            let info = get_channel_info().unwrap();
            if info.voice.len() == 3 && info.voice.get("201").is_some_and(|f| f.self_mute) || std::time::Instant::now() > deadline {
                break info;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let mut ids: Vec<&String> = info.voice.keys().collect();
        ids.sort();
        assert_eq!(ids, ["100", "201", "203"]);
        assert!(info.voice["201"].self_mute);
        assert!(info.participants.contains_key("203"));

        // Auto-reconnect: renews the login (Discord rotates the token), then connects without a popup.
        let (result, _rx) = connect(&fake, SignIn::Saved, "42", &logins).await;
        assert_eq!(result, Ok(()));
        assert!(is_rpc_connected());
        let renewed = load_logins(&logins).unwrap()["100"].clone();
        assert_ne!(renewed.refresh_token, first.refresh_token);

        // You switch accounts in Discord. The other account has no login: d-scribe says so and
        // waits, without trying the first account's token.
        let other = Account { id: "500".into(), username: "alt".into() };
        let switch = |id: &str, name: &str| fake.apply(Action::SwitchAccount { user: User { id: id.into(), username: name.into() } });
        let until = |what: &'static str, done: fn() -> bool| async move {
            for _ in 0..250 {
                if done() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            panic!("{what}");
        };
        switch("500", "alt");
        until("the switch closes the connection", || !is_rpc_connected()).await;
        assert_eq!(connected_account(), None);
        let (result, _rx) = connect(&fake, SignIn::Saved, "42", &logins).await;
        assert_eq!(result, Err(ConnectError::NoLogin(other.clone())));
        assert_eq!(account_without_login(), Some(other.clone()));
        assert!(!is_rpc_connected());
        assert_eq!(load_logins(&logins).unwrap()["100"], renewed, "the first login is left alone");

        // Switching back ends the wait, and the first account connects by itself.
        switch("100", "you");
        until("switching ends the wait", || account_without_login().is_none()).await;
        assert_eq!(connect(&fake, SignIn::Saved, "42", &logins).await.0, Ok(()));
        assert_eq!(connected_account().unwrap().id, "100");

        // Connect the other account once, here with another Discord app. Then each account
        // connects with its own login and app.
        switch("500", "alt");
        until("the switch closes the connection", || !is_rpc_connected()).await;
        assert_eq!(connect(&fake, SignIn::Popup, "43", &logins).await.0, Ok(()));
        assert_eq!(load_logins(&logins).unwrap().len(), 2);
        assert_eq!(connect(&fake, SignIn::Saved, "42", &logins).await.0, Err(ConnectError::OtherApp("43".into())));
        assert_eq!(connect(&fake, SignIn::Saved, "43", &logins).await.0, Ok(()));
        assert_eq!(connected_account(), Some(other));
        switch("100", "you");
        until("the switch closes the connection", || !is_rpc_connected()).await;
        assert_eq!(connect(&fake, SignIn::Saved, "42", &logins).await.0, Ok(()));
        assert_eq!(connected_account().unwrap().id, "100");

        // A cancelled popup fails with a message the user can act on.
        fake.set_deny_authorize(true);
        let Err(ConnectError::Failed(err)) = connect(&fake, SignIn::Popup, "42", &logins).await.0 else { panic!("no error") };
        assert!(err.starts_with("Authorization was cancelled."), "{}", err);
        assert!(!is_rpc_connected());
        assert!(get_channel_info().is_none());

        // A login Discord refuses for good is forgotten, so d-scribe asks you to connect again.
        fake.set_reject_tokens(true);
        let result = connect(&fake, SignIn::Saved, "42", &logins).await.0;
        assert!(matches!(result, Err(ConnectError::NoLogin(ref a)) if a.id == "100"), "{:?}", result);
        let left: Vec<String> = load_logins(&logins).unwrap().into_keys().collect();
        assert_eq!(left, ["500"]);
        connection::begin_generation();
        let _ = std::fs::remove_dir_all(&dir);

        let commands = fake.commands();
        assert_eq!(
            commands[..13],
            [
                "AUTHORIZE",
                "AUTHENTICATE",
                "SUBSCRIBE VOICE_CHANNEL_SELECT",
                "SUBSCRIBE VOICE_SETTINGS_UPDATE",
                "SUBSCRIBE VOICE_CONNECTION_STATUS",
                "GET_VOICE_SETTINGS",
                "GET_SELECTED_VOICE_CHANNEL",
                "GET_GUILD",
                "SUBSCRIBE VOICE_STATE_CREATE",
                "SUBSCRIBE VOICE_STATE_UPDATE",
                "SUBSCRIBE VOICE_STATE_DELETE",
                "SUBSCRIBE SPEAKING_START",
                "SUBSCRIBE SPEAKING_STOP",
            ]
        );
        std::env::remove_var("DSCRIBE_DISCORD_API");
    }
}
