//! Auto-record: starts a recording when you are in a call with someone, stops it when you leave
//! or have been alone for a while, and decides with the rules which calls that applies to.
//!
//! The decisions are a small state machine (`AutoRecord::step`) that only looks at what it is
//! given, so it is tested without Discord or audio. `spawn` runs it every `TICK` against the
//! channel info the Discord connection keeps current, and starts and stops recordings the same
//! way the Start and Stop buttons do.

use crate::discord_rpc::{get_channel_info, ChannelInfo};
use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Emitter;

/// How often auto-record looks at the call.
const TICK: Duration = Duration::from_secs(1);
/// How long you can be alone in the channel before an automatic recording stops.
pub const ALONE_GRACE: Duration = Duration::from_secs(60);

/// Which calls an automatic switch applies to (`auto_record_rules`, `auto_transcribe_rules`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Rules {
    #[serde(default)]
    pub mode: RuleMode,
    #[serde(default)]
    pub items: Vec<RuleItem>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleMode {
    /// Every call except the ones on the list (an empty list means every call).
    #[default]
    Except,
    /// Only the calls on the list.
    Only,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuleItem {
    pub kind: RuleKind,
    pub id: String,
    /// For showing the list; never matched on.
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleKind {
    Server,
    Channel,
    /// Your 1:1 calls with this person, not every call they are in.
    Person,
}

/// The call you are in, as the rules see it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Call {
    pub channel_id: String,
    pub guild_id: Option<String>,
    /// The other person in a 1:1 call (a DM call); None for server and group calls.
    pub other_person: Option<String>,
    /// Everyone in the channel, you included.
    pub members: usize,
}

impl Call {
    pub fn from_info(info: &ChannelInfo) -> Self {
        let mut others: Vec<&String> =
            info.voice.keys().chain(info.user_labels.keys()).filter(|id| Some(*id) != info.self_user_id.as_ref()).collect();
        others.sort();
        others.dedup();
        Call {
            channel_id: info.channel_id.clone(),
            guild_id: info.guild_id.clone(),
            other_person: (info.channel_type == Some(1)).then(|| others.first().map(|id| id.to_string())).flatten(),
            members: info.voice.len().max(info.user_labels.len()),
        }
    }
}

/// The first item on the list this call falls under.
fn listed<'a>(rules: &'a Rules, call: &Call) -> Option<&'a RuleItem> {
    rules.items.iter().find(|item| match item.kind {
        RuleKind::Server => call.guild_id.as_deref() == Some(item.id.as_str()),
        RuleKind::Channel => call.channel_id == item.id,
        RuleKind::Person => call.other_person.as_deref() == Some(item.id.as_str()),
    })
}

/// Whether the switch these rules belong to applies to this call.
pub fn rule_matches(rules: &Rules, call: &Call) -> bool {
    match rules.mode {
        RuleMode::Except => listed(rules, call).is_none(),
        RuleMode::Only => listed(rules, call).is_some(),
    }
}

/// Why the rules keep auto-record out of the call you are in, for the sidebar.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Skipped {
    /// The exception the call falls under; None when it isn't on an "only these calls" list.
    pub item: Option<RuleItem>,
}

/// Set while auto-record would be recording this call if it weren't for the rules.
pub fn skipped(input: &Input) -> Option<Skipped> {
    let call = input.call.filter(|c| c.members >= 2)?;
    if !input.on || input.recording || rule_matches(input.rules, call) {
        return None;
    }
    Some(Skipped { item: listed(input.rules, call).cloned() })
}

static SKIPPED: Mutex<Option<Skipped>> = Mutex::new(None);

/// What `auto-record-skipped` said last, for a window that loads later.
#[tauri::command]
pub fn auto_record_skipped() -> Option<Skipped> {
    SKIPPED.lock().unwrap().clone()
}

/// What auto-record sees on one tick.
pub struct Input<'a> {
    /// The Auto-record switch.
    pub on: bool,
    pub rules: &'a Rules,
    /// The call you are in, if any.
    pub call: Option<&'a Call>,
    /// Something is being recorded (by auto-record or by you).
    pub recording: bool,
}

#[derive(Debug, PartialEq)]
pub enum Action {
    Nothing,
    Start,
    Stop,
}

/// Auto-record's memory between ticks.
#[derive(Debug, Default)]
pub struct AutoRecord {
    /// The channel of the recording auto-record started; None when it has none running.
    channel: Option<String>,
    alone_since: Option<Instant>,
    /// After you stop an automatic recording, it waits until you leave that channel.
    skip_channel: Option<String>,
}

impl AutoRecord {
    pub fn step(&mut self, input: Input, now: Instant) -> Action {
        let channel_id = input.call.map(|c| c.channel_id.as_str());
        let with_others = input.call.is_some_and(|c| c.members >= 2);
        if self.skip_channel.is_some() && self.skip_channel.as_deref() != channel_id {
            self.skip_channel = None;
        }

        if let Some(ours) = self.channel.clone() {
            if !input.recording {
                // You stopped it: don't start again in this channel until you leave it.
                self.skip_channel = Some(ours);
                self.channel = None;
                return Action::Nothing;
            }
            if channel_id != Some(ours.as_str()) {
                self.channel = None;
                return Action::Stop;
            }
            if with_others {
                self.alone_since = None;
            } else {
                let since = *self.alone_since.get_or_insert(now);
                if now.duration_since(since) >= ALONE_GRACE {
                    self.channel = None;
                    return Action::Stop;
                }
            }
            return Action::Nothing;
        }

        let Some(call) = input.call else { return Action::Nothing };
        if !input.on || input.recording || !with_others || self.skip_channel.as_deref() == Some(call.channel_id.as_str()) {
            return Action::Nothing;
        }
        if !rule_matches(input.rules, call) {
            return Action::Nothing;
        }
        Action::Start
    }

    /// The start went through: this recording is auto-record's to stop.
    pub fn started(&mut self, channel_id: &str) {
        self.channel = Some(channel_id.to_string());
        self.alone_since = None;
    }
}

/// Told to the window when auto-record starts a recording.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    pub channel_name: Option<String>,
    /// Transcription should have started with it but couldn't (no model downloaded, say).
    pub transcribe_error: Option<String>,
}

pub fn rules(app: &tauri::AppHandle, key: &str) -> Rules {
    serde_json::from_value(crate::setting_json(app, key)).unwrap_or_default()
}

/// Runs auto-record for the life of the app.
pub fn spawn(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut auto = AutoRecord::default();
        let mut interval = tokio::time::interval(TICK);
        loop {
            interval.tick().await;
            let info = get_channel_info();
            let call = info.as_ref().map(Call::from_info);
            let record_rules = rules(&app, "auto_record_rules");
            let input = Input {
                on: crate::setting_json(&app, "auto_record").as_bool().unwrap_or(false),
                rules: &record_rules,
                call: call.as_ref(),
                recording: crate::is_recording(),
            };
            let skip = skipped(&input);
            if *SKIPPED.lock().unwrap() != skip {
                if skip.is_some() {
                    log::info!("[auto-record] Not recording this call because of the auto-record rules");
                }
                *SKIPPED.lock().unwrap() = skip.clone();
                let _ = app.emit("auto-record-skipped", skip);
            }
            match auto.step(input, Instant::now()) {
                Action::Nothing => {}
                Action::Start => {
                    let (Some(info), Some(call)) = (info, call) else { continue };
                    match crate::begin_recording(app.clone(), "auto") {
                        Ok(transcribe_error) => {
                            log::info!("[auto-record] Started in {}", info.channel_name.as_deref().filter(|n| !n.is_empty()).unwrap_or("a call"));
                            auto.started(&call.channel_id);
                            let _ = app.emit("recording-started", Started { channel_name: info.channel_name, transcribe_error });
                        }
                        Err(e) => log::warn!("[auto-record] Could not start: {e}"),
                    }
                }
                Action::Stop => {
                    log::info!("[auto-record] Stopping");
                    let app = app.clone();
                    let stopped = tauri::async_runtime::spawn_blocking(move || {
                        let stopped = crate::stop_and_save(&app);
                        if let Ok(Some(s)) = &stopped {
                            let _ = app.emit("recording-stopped", s);
                        }
                        stopped
                    })
                    .await;
                    if let Ok(Err(e)) = stopped {
                        log::warn!("[auto-record] Could not stop: {e}");
                    }
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(channel: &str, members: usize) -> Call {
        Call { channel_id: channel.into(), guild_id: Some("g1".into()), other_person: None, members }
    }

    fn dm(person: &str) -> Call {
        Call { channel_id: "dm1".into(), guild_id: None, other_person: Some(person.into()), members: 2 }
    }

    fn item(kind: RuleKind, id: &str) -> RuleItem {
        RuleItem { kind, id: id.into(), name: String::new() }
    }

    struct World {
        auto: AutoRecord,
        on: bool,
        rules: Rules,
        recording: bool,
        now: Instant,
    }

    impl World {
        fn new() -> Self {
            World { auto: AutoRecord::default(), on: true, rules: Rules::default(), recording: false, now: Instant::now() }
        }

        /// One tick; applies Start and Stop like the loop does.
        fn tick(&mut self, call: Option<&Call>) -> Action {
            let action = self.auto.step(Input { on: self.on, rules: &self.rules, call, recording: self.recording }, self.now);
            match action {
                Action::Start => {
                    self.recording = true;
                    self.auto.started(&call.unwrap().channel_id);
                }
                Action::Stop => self.recording = false,
                Action::Nothing => {}
            }
            action
        }
    }

    #[test]
    fn starts_with_someone_else_and_stops_when_you_leave() {
        let mut w = World::new();
        assert_eq!(w.tick(Some(&call("c1", 1))), Action::Nothing, "alone");
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Start);
        assert_eq!(w.tick(Some(&call("c1", 3))), Action::Nothing);
        assert_eq!(w.tick(None), Action::Stop, "you left");
        w.on = false;
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Nothing, "switched off");
    }

    #[test]
    fn switching_channel_stops_and_starts_again_in_the_new_one() {
        let mut w = World::new();
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Start);
        assert_eq!(w.tick(Some(&call("c2", 2))), Action::Stop);
        assert_eq!(w.tick(Some(&call("c2", 2))), Action::Start);
    }

    #[test]
    fn stops_after_a_minute_alone_but_not_before() {
        let mut w = World::new();
        w.tick(Some(&call("c1", 2)));
        assert_eq!(w.tick(Some(&call("c1", 1))), Action::Nothing);
        w.now += ALONE_GRACE - Duration::from_secs(1);
        assert_eq!(w.tick(Some(&call("c1", 1))), Action::Nothing);
        // Someone came back: the minute starts over.
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Nothing);
        w.now += Duration::from_secs(5);
        assert_eq!(w.tick(Some(&call("c1", 1))), Action::Nothing);
        w.now += ALONE_GRACE;
        assert_eq!(w.tick(Some(&call("c1", 1))), Action::Stop);
    }

    #[test]
    fn after_you_stop_it_waits_until_you_leave_that_channel() {
        let mut w = World::new();
        w.tick(Some(&call("c1", 2)));
        w.recording = false; // you clicked Stop
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Nothing);
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Nothing);
        assert_eq!(w.tick(None), Action::Nothing);
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Start, "back after leaving");
    }

    #[test]
    fn never_stops_a_recording_you_started() {
        let mut w = World::new();
        w.recording = true;
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Nothing);
        assert_eq!(w.tick(None), Action::Nothing);
        assert!(w.recording);
    }

    #[test]
    fn rules_pick_the_calls() {
        let everything = Rules::default();
        assert!(rule_matches(&everything, &call("c1", 2)));

        let not_sam = Rules { mode: RuleMode::Except, items: vec![item(RuleKind::Person, "sam")] };
        assert!(!rule_matches(&not_sam, &dm("sam")));
        assert!(rule_matches(&not_sam, &dm("alex")));
        // A person stands for 1:1 calls only: Sam in a server call doesn't count.
        assert!(rule_matches(&not_sam, &call("c1", 3)));

        let only = Rules { mode: RuleMode::Only, items: vec![item(RuleKind::Person, "alex"), item(RuleKind::Server, "g1")] };
        assert!(rule_matches(&only, &dm("alex")));
        assert!(rule_matches(&only, &call("c1", 2)), "any channel on that server");
        assert!(!rule_matches(&only, &dm("sam")));

        let not_here = Rules { mode: RuleMode::Except, items: vec![item(RuleKind::Channel, "c2")] };
        assert!(rule_matches(&not_here, &call("c1", 2)));
        assert!(!rule_matches(&not_here, &call("c2", 2)));
    }

    #[test]
    fn rules_decide_whether_a_call_starts() {
        let mut w = World::new();
        w.rules = Rules { mode: RuleMode::Except, items: vec![item(RuleKind::Channel, "c1")] };
        assert_eq!(w.tick(Some(&call("c1", 2))), Action::Nothing);
        assert_eq!(w.tick(Some(&call("c2", 2))), Action::Start);
        // Rules are checked at the start only: who joins later never stops it.
        w.rules.mode = RuleMode::Only;
        assert_eq!(w.tick(Some(&call("c2", 3))), Action::Nothing);
    }

    #[test]
    fn says_which_rule_keeps_a_call_out() {
        let sam = item(RuleKind::Person, "sam");
        let mut rules = Rules { mode: RuleMode::Except, items: vec![item(RuleKind::Server, "g9"), sam.clone()] };
        let check = |rules: &Rules, on, recording, call: Option<&Call>| skipped(&Input { on, rules, call, recording });
        assert_eq!(check(&rules, true, false, Some(&dm("sam"))), Some(Skipped { item: Some(sam) }));
        assert_eq!(check(&rules, true, false, Some(&dm("alex"))), None, "not on the list");
        assert_eq!(check(&rules, false, false, Some(&dm("sam"))), None, "auto-record is off");
        assert_eq!(check(&rules, true, true, Some(&dm("sam"))), None, "you record it yourself");
        assert_eq!(check(&rules, true, false, None), None, "no call");
        let alone = Call { members: 1, ..dm("sam") };
        assert_eq!(check(&rules, true, false, Some(&alone)), None, "nobody else is there");
        rules.mode = RuleMode::Only;
        assert_eq!(check(&rules, true, false, Some(&dm("alex"))), Some(Skipped { item: None }));
        assert_eq!(check(&rules, true, false, Some(&dm("sam"))), None);
    }

    #[test]
    fn rules_read_the_stored_format() {
        let rules: Rules = serde_json::from_value(serde_json::json!({
            "mode": "only", "items": [{ "kind": "person", "id": "201", "name": "Alex" }]
        }))
        .unwrap();
        assert_eq!(rules.mode, RuleMode::Only);
        assert_eq!(rules.items[0].kind, RuleKind::Person);
        assert_eq!(serde_json::from_value::<Rules>(serde_json::Value::Null).unwrap_or_default(), Rules::default());
    }
}
