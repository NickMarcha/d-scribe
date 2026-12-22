//! Discord RPC client for connecting to the local Discord client and subscribing to voice events.

mod client;
mod events;
pub mod fake;
mod reconnect;
mod token_store;

mod ipc;

pub use token_store::{load_tokens, save_tokens, DiscordTokens};

pub use client::DiscordRpcClient;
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
