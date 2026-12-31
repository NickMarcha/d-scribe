//! Windows audio backend (WASAPI): Discord's own audio through process loopback, a chosen
//! output device through device loopback, and the microphone.

use super::wav::{CHANNELS, SAMPLE_RATE};
use super::{AudioDevice, AudioDevices, Source, Track, GAP_MS};
use std::collections::VecDeque;
use std::ffi::OsStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use windows::core::w;
use windows::Win32::System::Threading::AvSetMmThreadCharacteristicsW;

/// How often to check that the Discord process we capture is still running.
const PROCESS_CHECK: Duration = Duration::from_secs(2);

const DISCORD_EXES: &[&str] = &["Discord.exe", "DiscordPTB.exe", "DiscordCanary.exe"];

pub fn list_devices() -> Result<AudioDevices, String> {
    let _ = wasapi::initialize_mta().ok();
    let enumerator = wasapi::DeviceEnumerator::new().map_err(|e| e.to_string())?;
    let list = |dir: &wasapi::Direction| -> Result<Vec<AudioDevice>, String> {
        let coll = enumerator.get_device_collection(dir).map_err(|e| e.to_string())?;
        let n = coll.get_nbr_devices().map_err(|e| e.to_string())?;
        Ok((0..n)
            .filter_map(|i| coll.get_device_at_index(i).ok())
            .filter_map(|d| Some(AudioDevice { id: d.get_id().ok()?, name: d.get_friendlyname().ok()? }))
            .collect())
    };
    let default_name = |dir: &wasapi::Direction| enumerator.get_default_device(dir).ok().and_then(|d| d.get_friendlyname().ok());
    Ok(AudioDevices {
        inputs: list(&wasapi::Direction::Capture)?,
        outputs: list(&wasapi::Direction::Render)?,
        default_input: default_name(&wasapi::Direction::Capture),
        default_output: default_name(&wasapi::Direction::Render),
    })
}

pub fn capture(source: &Source, stop: &AtomicBool, track: &mut dyn Track) -> Result<(), String> {
    let _ = wasapi::initialize_mta().ok();
    let result = match source {
        Source::Others(None) => capture_discord(stop, track),
        Source::Others(Some(id)) => open_device(id, &wasapi::Direction::Render).and_then(|client| {
            log::info!("[audio] Capturing output device {}", id);
            capture_client(client, stop, track)
        }),
        Source::Mic(Some(id)) => open_device(id, &wasapi::Direction::Capture).and_then(|client| {
            log::info!("[audio] Capturing microphone {}", id);
            capture_client(client, stop, track)
        }),
        Source::Mic(None) => open_default_mic().and_then(|client| capture_client(client, stop, track)),
    };
    wasapi::deinitialize();
    result
}

fn capture_client(client: wasapi::AudioClient, stop: &AtomicBool, track: &mut dyn Track) -> Result<(), String> {
    track.opened()?;
    run_stream(client, stop, || true, |audio| track.audio(audio))
}

/// How much audio Windows may keep for us (2 s, in units of 100 ns), for when the reader is held up.
/// Process loopback ignores it and keeps about 30 ms.
const BUFFER_HNS: i64 = 20_000_000;

/// A client handed to the reader thread.
struct Handed(wasapi::AudioClient);
// SAFETY: made on a thread in the multithreaded apartment and used from one other thread in it,
// where COM objects can be called from any thread. The first thread doesn't touch it again.
unsafe impl Send for Handed {}

/// Reads one WASAPI stream until `stop` is set or `keep_going` returns false (checked every
/// `PROCESS_CHECK`). `on_audio` gets samples, or `None` after `GAP_MS` without any. It may take its
/// time (it writes to disk): a thread of its own collects the audio, since what isn't collected
/// within about 30 ms is lost and everything after it would sit too early in the file.
fn run_stream(
    client: wasapi::AudioClient,
    stop: &AtomicBool,
    mut keep_going: impl FnMut() -> bool,
    mut on_audio: impl FnMut(Option<&[i16]>) -> Result<(), String>,
) -> Result<(), String> {
    let done = AtomicBool::new(false);
    let (sender, collected) = mpsc::channel::<Vec<i16>>();
    let client = Handed(client);
    thread::scope(|scope| {
        let done = &done;
        let reader = scope.spawn(move || {
            let Handed(client) = { client };
            wasapi::initialize_mta().ok().map_err(|e| e.to_string())?;
            let result = collect(client, done, sender);
            wasapi::deinitialize();
            result
        });
        let mut last_check = Instant::now();
        let result = (|| {
            while !stop.load(Ordering::SeqCst) {
                if last_check.elapsed() >= PROCESS_CHECK {
                    last_check = Instant::now();
                    if !keep_going() {
                        break;
                    }
                }
                match collected.recv_timeout(Duration::from_millis(GAP_MS as u64)) {
                    Ok(mut samples) => {
                        samples.extend(collected.try_iter().flatten());
                        on_audio(Some(&samples))?;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => on_audio(None)?,
                    // The reader ended; its error is below.
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            Ok(())
        })();
        done.store(true, Ordering::SeqCst);
        let read = reader.join().unwrap_or_else(|_| Err("The audio reader stopped unexpectedly".into()));
        result.and(read)
    })
}

/// Collects a stream's audio as it arrives, doing nothing else, until `done`.
fn collect(mut client: wasapi::AudioClient, done: &AtomicBool, sender: mpsc::Sender<Vec<i16>>) -> Result<(), String> {
    let format = wasapi::WaveFormat::new(16, 16, &wasapi::SampleType::Int, SAMPLE_RATE as usize, CHANNELS as usize, None);
    let mode = wasapi::StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: BUFFER_HNS };
    client
        .initialize_client(&format, &wasapi::Direction::Capture, &mode)
        .map_err(|e| e.to_string())?;
    let event = client.set_get_eventhandle().map_err(|e| e.to_string())?;
    let capture = client.get_audiocaptureclient().map_err(|e| e.to_string())?;
    // Ahead of ordinary programs, so a busy PC doesn't hold this up. Ends with the thread.
    let mut task = 0;
    if let Err(e) = unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task) } {
        log::warn!("[audio] No audio priority: {}", e);
    }
    let mut queue: VecDeque<u8> = VecDeque::new();
    client.start_stream().map_err(|e| e.to_string())?;

    let result = (|| {
        while !done.load(Ordering::SeqCst) {
            if event.wait_for_event(GAP_MS).is_err() {
                continue;
            }
            // One event can stand for several packets; any left behind would pile up.
            while capture.get_next_packet_size().map_err(|e| e.to_string())?.unwrap_or(0) > 0 {
                capture.read_from_device_to_deque(&mut queue).map_err(|e| e.to_string())?;
            }
            let bytes = queue.make_contiguous();
            let samples: Vec<i16> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
            queue.clear();
            if !samples.is_empty() && sender.send(samples).is_err() {
                break;
            }
        }
        Ok(())
    })();
    let _ = client.stop_stream();
    result
}

/// PID of the top Discord process. Process loopback with the tree flag must target the parent,
/// since voice is played by a child process.
fn discord_root_pid() -> Option<u32> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    for exe in DISCORD_EXES {
        for p in sys.processes_by_exact_name(OsStr::new(exe)) {
            let parent_is_discord = p
                .parent()
                .and_then(|pp| sys.process(pp))
                .map(|pp| pp.name() == p.name())
                .unwrap_or(false);
            if !parent_is_discord {
                return Some(p.pid().as_u32());
            }
        }
    }
    None
}

fn process_alive(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut sys = System::new();
    let pid = Pid::from_u32(pid);
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
    sys.process(pid).is_some()
}

/// Records only Discord's audio, whatever device it plays to. If Discord isn't running or
/// closes (e.g. restarts for an update), waits and attaches again when it is back.
fn capture_discord(stop: &AtomicBool, track: &mut dyn Track) -> Result<(), String> {
    track.opened()?;
    let mut waiting_logged = false;

    while !stop.load(Ordering::SeqCst) {
        let Some(pid) = discord_root_pid() else {
            if !waiting_logged {
                log::warn!("[audio] Discord is not running; recording silence until it starts");
                waiting_logged = true;
            }
            track.discord_missing()?;
            thread::sleep(Duration::from_millis(500));
            continue;
        };
        waiting_logged = false;
        log::info!("[audio] Capturing Discord audio (pid {})", pid);
        let client = match wasapi::AudioClient::new_application_loopback_client(pid, true) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("[audio] Could not attach to Discord (pid {}): {}", pid, e);
                track.audio(None)?;
                thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        let result = run_stream(client, stop, || process_alive(pid), |audio| track.audio(audio));
        if let Err(e) = result {
            log::warn!("[audio] Discord audio stream ended: {}", e);
        } else if !stop.load(Ordering::SeqCst) {
            log::info!("[audio] Discord closed; waiting for it to start again");
        }
    }
    Ok(())
}

fn open_default_mic() -> Result<wasapi::AudioClient, String> {
    let enumerator = wasapi::DeviceEnumerator::new().map_err(|e| e.to_string())?;
    let device = enumerator.get_default_device(&wasapi::Direction::Capture).map_err(|e| e.to_string())?;
    log::info!("[audio] Capturing default mic: {}", device.get_friendlyname().unwrap_or_default());
    device.get_iaudioclient().map_err(|e| e.to_string())
}

fn open_device(device_id: &str, direction: &wasapi::Direction) -> Result<wasapi::AudioClient, String> {
    let kind = if *direction == wasapi::Direction::Capture { "microphone" } else { "output device" };
    // Looked up by walking the active devices: wasapi's get_device(id) can pass Windows a
    // pointer to a string that is already freed, and then fails at random.
    let enumerator = wasapi::DeviceEnumerator::new().map_err(|e| e.to_string())?;
    let coll = enumerator.get_device_collection(direction).map_err(|e| e.to_string())?;
    let n = coll.get_nbr_devices().map_err(|e| e.to_string())?;
    let device = (0..n)
        .filter_map(|i| coll.get_device_at_index(i).ok())
        .find(|d| d.get_id().map(|id| id == device_id).unwrap_or(false))
        .ok_or_else(|| format!("The {} chosen in Settings was not found. Is it plugged in?", kind))?;
    device
        .get_iaudioclient()
        .map_err(|e| format!("The {} chosen in Settings is not available ({}). Is it plugged in?", kind, e))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Plays a signal too quiet to hear until `stop`.
    fn play(stop: &AtomicBool) {
        wasapi::initialize_mta().ok().unwrap();
        let format = wasapi::WaveFormat::new(16, 16, &wasapi::SampleType::Int, SAMPLE_RATE as usize, 1, None);
        let mode = wasapi::StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
        let device = wasapi::DeviceEnumerator::new().unwrap().get_default_device(&wasapi::Direction::Render).unwrap();
        let mut client = device.get_iaudioclient().unwrap();
        client.initialize_client(&format, &wasapi::Direction::Render, &mode).unwrap();
        let event = client.set_get_eventhandle().unwrap();
        let render = client.get_audiorenderclient().unwrap();
        client.start_stream().unwrap();
        while !stop.load(Ordering::SeqCst) {
            let frames = client.get_available_space_in_frames().unwrap() as usize;
            render.write_to_device(frames, &[3, 0].repeat(frames), None).unwrap();
            let _ = event.wait_for_event(GAP_MS);
        }
    }

    /// Records for 20 s with whoever takes the audio held up now and then, as by a busy disk, and
    /// checks that all of it came through.
    fn nothing_is_lost(client: impl FnOnce() -> wasapi::AudioClient) {
        let stop = AtomicBool::new(false);
        thread::scope(|s| {
            s.spawn(|| play(&stop));
            thread::sleep(Duration::from_millis(500));
            wasapi::initialize_mta().ok().unwrap();
            let (mut got, mut first, mut last, mut held) = (0, None, Instant::now(), Instant::now());
            let result = run_stream(client(), &stop, || true, |audio| {
                let first = *first.get_or_insert_with(Instant::now);
                got += audio.map_or(0, |a| a.len());
                last = Instant::now();
                if first.elapsed() > Duration::from_secs(20) {
                    stop.store(true, Ordering::SeqCst);
                } else if held.elapsed() > Duration::from_millis(500) {
                    thread::sleep(Duration::from_millis(60));
                    held = Instant::now();
                }
                Ok(())
            });
            stop.store(true, Ordering::SeqCst);
            result.unwrap();
            let (got_ms, took_ms) = (got as f64 / 16.0, (last - first.unwrap()).as_millis() as f64);
            println!("got {got_ms} ms of audio in {took_ms} ms");
            assert!((took_ms - got_ms).abs() < 150.0, "got {got_ms} ms of audio in {took_ms} ms");
        });
    }

    // Both need a sound output: `cargo test --features transcription-whisper-cli -- --ignored lost`.

    #[test]
    #[ignore = "needs a sound output"]
    fn nothing_is_lost_recording_a_program() {
        nothing_is_lost(|| wasapi::AudioClient::new_application_loopback_client(std::process::id(), true).unwrap());
    }

    #[test]
    #[ignore = "needs a sound output"]
    fn nothing_is_lost_recording_an_output_device() {
        nothing_is_lost(|| {
            let device = wasapi::DeviceEnumerator::new().unwrap().get_default_device(&wasapi::Direction::Render).unwrap();
            device.get_iaudioclient().unwrap()
        });
    }
}
