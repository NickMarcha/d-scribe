//! Discord RPC event types.

use serde::Deserialize;

/// Voice channel information from Discord RPC.
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct VoiceChannel {
    pub id: String,
    pub name: Option<String>,
    #[serde(rename = "guild_id")]
    pub guild_id: Option<String>,
    #[serde(rename = "voice_states")]
    pub voice_states: Option<Vec<VoiceState>>,
}

/// Voice state for a user in a voice channel.
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct VoiceState {
    pub user: Option<VoiceStateUser>,
    pub nick: Option<String>,
}

/// User info in a voice state.
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct VoiceStateUser {
    pub id: String,
    pub username: Option<String>,
}

/// Speaking event - either start or stop.
#[derive(Debug, Clone)]
pub enum SpeakingEvent {
    Start { user_id: String },
    Stop { user_id: String },
}

/// Authenticated user info from AUTHENTICATE response.
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct AuthenticatedUser {
    pub id: Option<String>,
    pub username: Option<String>,
}

/// Channel info from GET_SELECTED_VOICE_CHANNEL, stored for session start.
/// channel_type: Discord channel type (1=dm, 2=guild_voice, 3=group_dm)
#[derive(Debug, Clone)]
pub struct ChannelInfo {
    pub channel_id: String,
    pub channel_name: Option<String>,
    pub channel_type: Option<u8>,
    pub guild_id: Option<String>,
    pub guild_name: Option<String>,
    pub self_user_id: Option<String>,
    pub user_labels: std::collections::HashMap<String, String>,
    /// Everyone in the channel, by user id, with their Discord names.
    pub participants: std::collections::HashMap<String, crate::people::Participant>,
    /// Everyone in the channel, by user id, with their mute state.
    pub voice: std::collections::HashMap<String, crate::session::VoiceFlags>,
    /// The server's icon, from GET_GUILD.
    pub guild_icon_url: Option<String>,
}
