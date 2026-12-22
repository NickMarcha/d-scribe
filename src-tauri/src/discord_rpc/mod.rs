//! Discord RPC client for connecting to the local Discord client and subscribing to voice events.

mod client;
mod events;
pub mod fake;
mod reconnect;
mod token_store;

mod ipc;

pub use token_store::{forget_login, load_logins};

pub use client::{connect, connect_saved, disconnect, Reconnected};
pub use reconnect::Retry;
pub use ipc::discord_running;
pub use events::{ChannelInfo, SpeakingEvent};

use lazy_static::lazy_static;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

lazy_static! {
    /// The microphone Discord uses, by name, from its voice settings.
    static ref DISCORD_INPUT: Mutex<Option<String>> = Mutex::new(None);
}

pub fn set_discord_input(name: Option<String>) {
    *DISCORD_INPUT.lock().unwrap() = name;
}

/// The microphone Discord uses, by name ("Default" when it follows the system), if known.
pub fn discord_input() -> Option<String> {
    DISCORD_INPUT.lock().unwrap().clone()
}

/// You are muted or deafened in the channel, so your voice doesn't reach the call.
static SELF_SILENCED: AtomicBool = AtomicBool::new(false);

lazy_static! {
    static ref CHANNEL_INFO: Mutex<Option<ChannelInfo>> = Mutex::new(None);
    static ref RPC_CONNECTED: Mutex<bool> = Mutex::new(false);
}

/// The account Discord is signed in as. You can switch between several in Discord.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Account {
    pub id: String,
    pub username: String,
}

/// The account of the connection, and whether d-scribe can use it.
static ACCOUNT: Mutex<Option<(Account, bool)>> = Mutex::new(None);

/// `has_login: false` means d-scribe holds a connection it can't use: it waits there until you
/// connect this account in Settings, or switch accounts in Discord (which closes it).
fn set_account(account: Option<(Account, bool)>) {
    *ACCOUNT.lock().unwrap() = account;
}

/// The account d-scribe is connected as.
pub fn connected_account() -> Option<Account> {
    ACCOUNT.lock().unwrap().clone().filter(|(_, has_login)| *has_login).map(|(a, _)| a)
}

/// The account Discord is signed in as, when d-scribe has no login for it.
pub fn account_without_login() -> Option<Account> {
    ACCOUNT.lock().unwrap().clone().filter(|(_, has_login)| !*has_login).map(|(a, _)| a)
}

pub fn set_rpc_connected(connected: bool) {
    *RPC_CONNECTED.lock().unwrap() = connected;
}

pub fn is_rpc_connected() -> bool {
    *RPC_CONNECTED.lock().unwrap()
}

pub fn set_channel_info(info: ChannelInfo) {
    let silenced = info.self_user_id.as_ref().and_then(|id| info.voice.get(id)).is_some_and(|f| f.silenced());
    set_self_silenced(silenced);
    *CHANNEL_INFO.lock().unwrap() = Some(info);
}

pub fn clear_channel_info() {
    set_self_silenced(false);
    *CHANNEL_INFO.lock().unwrap() = None;
}

fn set_self_silenced(silenced: bool) {
    if SELF_SILENCED.swap(silenced, Ordering::SeqCst) != silenced {
        log::info!("[discord-rpc] You are {} in Discord", if silenced { "muted" } else { "no longer muted" });
    }
}

/// You are muted or deafened in your voice channel. Cheap; read for every block of mic audio.
pub fn self_silenced() -> bool {
    SELF_SILENCED.load(Ordering::SeqCst)
}

pub fn get_channel_info() -> Option<ChannelInfo> {
    CHANNEL_INFO.lock().unwrap().clone()
}
