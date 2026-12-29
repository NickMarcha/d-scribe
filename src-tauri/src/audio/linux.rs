//! Linux audio backend (PipeWire), through its command-line tools so the build needs no system
//! library: `pw-dump` reads the graph, `pw-record` captures 16 kHz mono 16-bit to stdout and
//! `pw-link` connects Discord's streams to our recorder.
//!
//! Device ids are PipeWire node names (`node.name`), which stay the same across restarts.
//! - Mic: the default input, or a chosen `Audio/Source` node.
//! - A chosen output: the monitor of an `Audio/Sink` node (everything it plays).
//! - Discord: a recorder that links to nothing on its own; every `LINK_CHECK` the output ports of
//!   Discord's playback streams are linked to it, so new streams (a restart, a new call) are
//!   picked up. With no Discord stream nothing arrives and the gaps are padded with silence.
//!   It records in stereo, linked channel to channel, and averages the two: links into one
//!   mono port would add left and right together and clip.

use super::wav::SAMPLE_RATE;
use super::{AudioDevice, AudioDevices, Source, Track, GAP_MS};
use serde_json::Value;
use std::collections::HashSet;
use std::io::Read;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

/// How often Discord's streams are linked to the recorder.
const LINK_CHECK: Duration = Duration::from_secs(2);
/// How long `pw-record` gets to show up in the graph.
const OPEN_TIMEOUT: Duration = Duration::from_secs(5);

const NO_PIPEWIRE: &str = "Recording on Linux needs PipeWire and its tools (pw-dump, pw-record, pw-link).";

pub fn list_devices() -> Result<AudioDevices, String> {
    Ok(devices(&dump()?))
}

pub fn capture(source: &Source, stop: &AtomicBool, track: &mut dyn Track) -> Result<(), String> {
    let graph = dump()?;
    let name = recorder_name();
    let target = match source {
        Source::Mic(None) => Target::Default,
        Source::Mic(Some(id)) => {
            find_node(&graph, id, is_input).ok_or("The microphone chosen in Settings was not found. Is it plugged in?")?;
            log::info!("[audio] Capturing microphone {}", id);
            Target::Node(id.clone())
        }
        Source::Others(Some(id)) => {
            find_node(&graph, id, is_output).ok_or("The output device chosen in Settings was not found. Is it plugged in?")?;
            log::info!("[audio] Capturing output device {}", id);
            Target::Monitor(id.clone())
        }
        Source::Others(None) => Target::Unlinked,
    };
    let mut recorder = Recorder::start(&name, &target)?;
    let result = recorder.wait_until_open(&name).and_then(|()| {
        track.opened()?;
        if target == Target::Unlinked {
            record_discord(&mut recorder, &name, stop, track)
        } else {
            recorder.run(stop, || Ok(()), |audio| track.audio(audio))
        }
    });
    recorder.kill();
    result
}

/// Records only Discord's audio. If Discord isn't running, waits for it with silence.
fn record_discord(recorder: &mut Recorder, name: &str, stop: &AtomicBool, track: &mut dyn Track) -> Result<(), String> {
    let missing = std::cell::Cell::new(false);
    let check = || -> Result<(), String> {
        let running = crate::discord_rpc::discord_running();
        if !running && !missing.get() {
            log::warn!("[audio] Discord is not running; recording silence until it starts");
        }
        missing.set(!running);
        if running {
            for (out, inp) in links_to_make(&dump()?, name) {
                log::info!("[audio] Linking Discord port {} to the recorder", out);
                link(out, inp);
            }
        }
        Ok(())
    };
    check()?;
    recorder.run(stop, check, |audio| match audio {
        None if missing.get() => track.discord_missing(),
        _ => track.audio(audio),
    })
}

#[derive(Debug, PartialEq)]
enum Target {
    /// The default input.
    Default,
    /// An input node.
    Node(String),
    /// What an output node plays.
    Monitor(String),
    /// Nothing; we link ports ourselves.
    Unlinked,
}

/// A unique node name for each recorder, so we can find its ports.
fn recorder_name() -> String {
    static N: AtomicU32 = AtomicU32::new(0);
    format!("d-scribe-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst))
}

struct Recorder {
    child: Child,
    data: mpsc::Receiver<Vec<u8>>,
    channels: usize,
}

impl Recorder {
    fn start(name: &str, target: &Target) -> Result<Self, String> {
        let channels = if *target == Target::Unlinked { 2 } else { 1 };
        let mut props = format!("{{ node.name = \"{name}\" node.description = \"d-scribe\" application.name = \"d-scribe\"");
        let target = match target {
            Target::Default => "auto".to_string(),
            Target::Node(id) => id.clone(),
            Target::Monitor(id) => {
                props.push_str(" stream.capture.sink = true");
                id.clone()
            }
            Target::Unlinked => {
                props.push_str(" node.autoconnect = false");
                "0".to_string()
            }
        };
        props.push_str(" }");
        let mut child = crate::outside::command("pw-record")
            .args(["--raw", "--format", "s16", "--rate"])
            .arg(SAMPLE_RATE.to_string())
            .arg("--channels")
            .arg(channels.to_string())
            .args(["--target", &target, "-P", &props, "-"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| NO_PIPEWIRE.to_string())?;
        let mut stdout = child.stdout.take().ok_or("pw-record has no output")?;
        let (tx, data) = mpsc::channel();
        thread::spawn(move || {
            let mut buf = vec![0u8; 4096];
            while let Ok(n) = stdout.read(&mut buf) {
                if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                    break;
                }
            }
        });
        Ok(Self { child, data, channels })
    }

    /// Waits until the recorder's node is in the graph, or `pw-record` exits.
    fn wait_until_open(&mut self, name: &str) -> Result<(), String> {
        let deadline = Instant::now() + OPEN_TIMEOUT;
        loop {
            if let Ok(Some(status)) = self.child.try_wait() {
                return Err(format!("Could not start recording (pw-record exited: {status})"));
            }
            if find_node(&dump()?, name, |_| true).is_some() {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("PipeWire did not start the recording".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// Reads samples until `stop` is set. `every_check` runs every `LINK_CHECK`; `on_audio` gets
    /// samples, or `None` after `GAP_MS` without any.
    fn run(
        &mut self,
        stop: &AtomicBool,
        mut every_check: impl FnMut() -> Result<(), String>,
        mut on_audio: impl FnMut(Option<&[i16]>) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut last_check = Instant::now();
        let mut pending: Vec<u8> = Vec::new();
        let mut samples = Vec::new();
        while !stop.load(Ordering::SeqCst) {
            if last_check.elapsed() >= LINK_CHECK {
                last_check = Instant::now();
                every_check()?;
            }
            match self.data.recv_timeout(Duration::from_millis(GAP_MS as u64)) {
                Ok(bytes) => {
                    pending.extend_from_slice(&bytes);
                    let whole = pending.len() - pending.len() % (2 * self.channels);
                    samples.clear();
                    samples.extend(pending[..whole].chunks_exact(2 * self.channels).map(mono));
                    pending.drain(..whole);
                    on_audio(Some(&samples))?;
                }
                Err(RecvTimeoutError::Timeout) => on_audio(None)?,
                Err(RecvTimeoutError::Disconnected) => {
                    let status = self.child.wait().map(|s| s.to_string()).unwrap_or_default();
                    return Err(format!("The recording stopped (pw-record exited: {status})"));
                }
            }
        }
        Ok(())
    }

    fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// One frame of 16-bit little-endian samples, averaged to mono.
fn mono(frame: &[u8]) -> i16 {
    let sum: i32 = frame.chunks_exact(2).map(|s| i16::from_le_bytes([s[0], s[1]]) as i32).sum();
    (sum / (frame.len() / 2) as i32) as i16
}

fn dump() -> Result<Vec<Value>, String> {
    let out = crate::outside::command("pw-dump")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| NO_PIPEWIRE.to_string())?;
    if !out.status.success() {
        return Err("Could not read the PipeWire graph. Is PipeWire running?".into());
    }
    serde_json::from_slice(&out.stdout).map_err(|e| format!("Could not read the PipeWire graph: {e}"))
}

fn link(out: u64, inp: u64) {
    // Fails harmlessly when the link already exists.
    let _ = crate::outside::command("pw-link")
        .args([out.to_string(), inp.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn props(o: &Value) -> Option<&serde_json::Map<String, Value>> {
    o.pointer("/info/props")?.as_object()
}

fn prop<'a>(o: &'a Value, key: &str) -> Option<&'a str> {
    props(o)?.get(key)?.as_str()
}

fn is_type(o: &Value, kind: &str) -> bool {
    o["type"].as_str() == Some(kind)
}

fn nodes(graph: &[Value]) -> impl Iterator<Item = &Value> {
    graph.iter().filter(|o| is_type(o, "PipeWire:Interface:Node"))
}

fn media_class(node: &Value) -> &str {
    prop(node, "media.class").unwrap_or("")
}

fn is_input(node: &Value) -> bool {
    matches!(media_class(node), "Audio/Source" | "Audio/Source/Virtual")
}

fn is_output(node: &Value) -> bool {
    media_class(node) == "Audio/Sink"
}

fn find_node<'a>(graph: &'a [Value], name: &str, kind: impl Fn(&Value) -> bool) -> Option<&'a Value> {
    nodes(graph).find(|n| prop(n, "node.name") == Some(name) && kind(n))
}

fn device(node: &Value) -> Option<AudioDevice> {
    let id = prop(node, "node.name")?.to_string();
    let name = prop(node, "node.description").or(prop(node, "node.nick")).unwrap_or(&id).to_string();
    Some(AudioDevice { id, name })
}

fn devices(graph: &[Value]) -> AudioDevices {
    let default = |key: &str| -> Option<String> {
        let name = graph
            .iter()
            .filter(|o| is_type(o, "PipeWire:Interface:Metadata") && o.pointer("/props/metadata.name").and_then(Value::as_str) == Some("default"))
            .flat_map(|o| o["metadata"].as_array().into_iter().flatten())
            .find(|m| m["key"].as_str() == Some(key))?
            .pointer("/value/name")?
            .as_str()?;
        nodes(graph).find(|n| prop(n, "node.name") == Some(name)).and_then(device).map(|d| d.name)
    };
    AudioDevices {
        inputs: nodes(graph).filter(|n| is_input(n)).filter_map(device).collect(),
        outputs: nodes(graph).filter(|n| is_output(n)).filter_map(device).collect(),
        default_input: default("default.audio.source"),
        default_output: default("default.audio.sink"),
    }
}

/// A playback stream from the Discord app (also Flatpak and Snap, PTB and Canary).
fn is_discord_stream(node: &Value) -> bool {
    media_class(node) == "Stream/Output/Audio"
        && ["application.process.binary", "application.name", "pipewire.access.portal.app_id"]
            .iter()
            .filter_map(|k| prop(node, k))
            .any(|v| v.to_lowercase().contains("discord"))
}

fn node_id(o: &Value) -> Option<u64> {
    o["id"].as_u64()
}

/// (Port id, channel) of the ports going in `direction` on the nodes `keep` picks.
fn ports<'a>(graph: &'a [Value], direction: &'a str, keep: impl Fn(&Value) -> bool) -> Vec<(u64, &'a str)> {
    let ids: HashSet<u64> = nodes(graph).filter(|n| keep(n)).filter_map(node_id).collect();
    graph
        .iter()
        .filter(|o| is_type(o, "PipeWire:Interface:Port") && prop(o, "port.direction") == Some(direction))
        .filter_map(|p| {
            let node = props(p)?.get("node.id")?.as_u64()?;
            ids.contains(&node).then_some((node_id(p)?, prop(p, "audio.channel").unwrap_or("")))
        })
        .collect()
}

/// Links still missing from Discord's output ports to our recorder's FL and FR: left to left,
/// right to right, any other channel (mono) to both.
fn links_to_make(graph: &[Value], recorder: &str) -> Vec<(u64, u64)> {
    let existing: HashSet<(u64, u64)> = graph
        .iter()
        .filter(|o| is_type(o, "PipeWire:Interface:Link"))
        .filter_map(|l| Some((l.pointer("/info/output-port-id")?.as_u64()?, l.pointer("/info/input-port-id")?.as_u64()?)))
        .collect();
    let outs = ports(graph, "out", is_discord_stream);
    let ins = ports(graph, "in", |n| prop(n, "node.name") == Some(recorder));
    let mut pairs = Vec::new();
    for &(o, from) in &outs {
        for &(i, to) in &ins {
            let matches = from == to || !matches!(from, "FL" | "FR");
            if matches && !existing.contains(&(o, i)) {
                pairs.push((o, i));
            }
        }
    }
    pairs
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn node(id: u64, props: Value) -> Value {
        json!({ "id": id, "type": "PipeWire:Interface:Node", "info": { "props": props } })
    }

    fn port(id: u64, node: u64, dir: &str, channel: &str) -> Value {
        json!({ "id": id, "type": "PipeWire:Interface:Port",
                "info": { "props": { "node.id": node, "port.direction": dir, "audio.channel": channel } } })
    }

    fn graph() -> Vec<Value> {
        vec![
            node(40, json!({ "media.class": "Audio/Sink", "node.name": "alsa_output.usb", "node.description": "Headset" })),
            node(41, json!({ "media.class": "Audio/Source", "node.name": "alsa_input.usb", "node.description": "Headset mic" })),
            node(42, json!({ "media.class": "Audio/Source/Virtual", "node.name": "easyeffects_source" })),
            node(50, json!({ "media.class": "Stream/Output/Audio", "application.name": "WEBRTC VoiceEngine", "application.process.binary": "Discord" })),
            node(51, json!({ "media.class": "Stream/Output/Audio", "application.name": "Firefox", "application.process.binary": "firefox" })),
            node(52, json!({ "media.class": "Stream/Output/Audio", "pipewire.access.portal.app_id": "com.discordapp.Discord" })),
            node(60, json!({ "media.class": "Stream/Input/Audio", "node.name": "d-scribe-1-0" })),
            port(500, 50, "out", "FL"),
            port(501, 50, "out", "FR"),
            port(510, 51, "out", "FL"),
            port(520, 52, "out", "MONO"),
            port(600, 60, "in", "FL"),
            port(601, 60, "in", "FR"),
            json!({ "id": 70, "type": "PipeWire:Interface:Link", "info": { "output-port-id": 500, "input-port-id": 600 } }),
            json!({ "id": 80, "type": "PipeWire:Interface:Metadata", "props": { "metadata.name": "default" }, "metadata": [
                { "subject": 0, "key": "default.audio.sink", "value": { "name": "alsa_output.usb" } },
                { "subject": 0, "key": "default.audio.source", "value": { "name": "alsa_input.usb" } },
            ] }),
        ]
    }

    #[test]
    fn lists_devices_by_node_name_with_defaults() {
        let d = devices(&graph());
        let ids = |v: &[AudioDevice]| v.iter().map(|d| (d.id.clone(), d.name.clone())).collect::<Vec<_>>();
        assert_eq!(ids(&d.outputs), [("alsa_output.usb".into(), "Headset".into())]);
        assert_eq!(
            ids(&d.inputs),
            [("alsa_input.usb".into(), "Headset mic".into()), ("easyeffects_source".into(), "easyeffects_source".into())]
        );
        assert_eq!(d.default_output.as_deref(), Some("Headset"));
        assert_eq!(d.default_input.as_deref(), Some("Headset mic"));
    }

    #[test]
    fn links_only_discord_ports_not_yet_linked() {
        // Left is linked already; right goes to right, the mono stream to both.
        assert_eq!(links_to_make(&graph(), "d-scribe-1-0"), [(501, 601), (520, 600), (520, 601)]);
        assert!(links_to_make(&graph(), "d-scribe-9-9").is_empty(), "no recorder, nothing to link");
    }

    #[test]
    fn averages_stereo_to_mono() {
        let frame = [1000i16.to_le_bytes(), (-3000i16).to_le_bytes()].concat();
        assert_eq!(mono(&frame), -1000);
        assert_eq!(mono(&500i16.to_le_bytes()), 500);
    }

    #[test]
    fn finds_chosen_devices_by_kind() {
        let g = graph();
        assert!(find_node(&g, "alsa_input.usb", is_input).is_some());
        assert!(find_node(&g, "alsa_input.usb", is_output).is_none());
        assert!(find_node(&g, "gone", is_input).is_none());
    }
}
