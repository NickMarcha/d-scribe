//! Writes one track to a WAV file (16 kHz mono 16-bit, what whisper.cpp wants) and keeps it
//! aligned with wall-clock time: loopback streams deliver nothing while the source is silent,
//! and segment timestamps index into the file.

use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

pub const SAMPLE_RATE: u32 = 16000;
pub const CHANNELS: u16 = 1;
const SAMPLES_PER_MS: u64 = SAMPLE_RATE as u64 / 1000;
/// The file is flushed (header updated) at least this often, in samples (100 ms), so live
/// transcription can read a recording while it is being written.
const FLUSH_EVERY: u64 = SAMPLES_PER_MS * 100;

/// A track this far behind the clock has lost audio; less is normal delay.
const BEHIND_MS: u64 = 100;
/// It has to stay behind this long first: audio that is only late still arrives.
const BEHIND_FOR_MS: u64 = 2000;

pub struct WavRecorder {
    writer: hound::WavWriter<std::io::BufWriter<std::fs::File>>,
    written: u64,
    started: Instant,
    /// Samples readable in the file: written and flushed with an updated header.
    flushed: Arc<AtomicU64>,
    last_flush: u64,
    /// Behind the clock since this time (ms), and the fewest samples it was behind by since.
    behind: Option<(u64, u64)>,
    /// Samples lost so far, for the log.
    lost: u64,
}

impl WavRecorder {
    /// Creates the file and pads it with silence from `started` (the recording's clock, shared
    /// by both tracks and the segments) to now, so sample `ms * 16` is the same moment in both.
    pub fn create(path: &Path, started: Instant, flushed: Arc<AtomicU64>) -> Result<Self, String> {
        let writer = hound::WavWriter::create(
            path,
            hound::WavSpec {
                channels: CHANNELS,
                sample_rate: SAMPLE_RATE,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .map_err(|e| e.to_string())?;
        let mut rec = Self { writer, written: 0, started, flushed, last_flush: 0, behind: None, lost: 0 };
        rec.pad_to_now()?;
        Ok(rec)
    }

    /// Appends samples.
    pub fn write(&mut self, samples: &[i16]) -> Result<(), String> {
        for &s in samples {
            self.writer.write_sample(s).map_err(|e| e.to_string())?;
        }
        self.written += samples.len() as u64;
        if self.written - self.last_flush >= FLUSH_EVERY {
            self.flush()?;
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<(), String> {
        self.writer.flush().map_err(|e| e.to_string())?;
        self.last_flush = self.written;
        self.flushed.store(self.written, Ordering::SeqCst);
        Ok(())
    }

    /// Fills with silence up to `elapsed_ms` after the start.
    pub fn pad_to(&mut self, elapsed_ms: u64) -> Result<(), String> {
        let expected = elapsed_ms * SAMPLES_PER_MS;
        if self.written < expected {
            let gap = vec![0i16; (expected - self.written) as usize];
            self.write(&gap)?;
        }
        Ok(())
    }

    /// Fills with silence up to now.
    pub fn pad_to_now(&mut self) -> Result<(), String> {
        self.pad_to(self.started.elapsed().as_millis() as u64)
    }

    /// Fills in lost audio with silence while audio keeps arriving, so what comes after it stays
    /// at the right time.
    pub fn catch_up(&mut self) -> Result<(), String> {
        self.catch_up_to(self.started.elapsed().as_millis() as u64)
    }

    fn catch_up_to(&mut self, elapsed_ms: u64) -> Result<(), String> {
        let short = (elapsed_ms * SAMPLES_PER_MS).saturating_sub(self.written);
        if short <= BEHIND_MS * SAMPLES_PER_MS {
            self.behind = None;
            return Ok(());
        }
        let (since, least) = self.behind.map_or((elapsed_ms, short), |(since, least)| (since, least.min(short)));
        if elapsed_ms - since < BEHIND_FOR_MS {
            self.behind = Some((since, least));
            return Ok(());
        }
        self.behind = None;
        if self.lost == 0 {
            log::warn!("[audio] A track lost {} ms of audio; filled in with silence", least / SAMPLES_PER_MS);
        }
        self.lost += least;
        self.write(&vec![0; least as usize])
    }

    pub fn finish(mut self) -> Result<(), String> {
        if self.lost > 0 {
            log::warn!("[audio] {} ms of audio was lost in this track", self.lost / SAMPLES_PER_MS);
        }
        self.pad_to_now()?;
        let written = self.written;
        self.writer.finalize().map_err(|e| e.to_string())?;
        self.flushed.store(written, Ordering::SeqCst);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_wav(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("d-scribe-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    fn read(path: &Path) -> (hound::WavSpec, Vec<i16>) {
        let mut reader = hound::WavReader::open(path).unwrap();
        let samples = reader.samples::<i16>().map(|s| s.unwrap()).collect();
        (reader.spec(), samples)
    }

    /// A recorder whose clock hasn't started, so only what a test writes or pads is in the file
    /// (with `Instant::now()`, creating the file on a busy machine takes long enough to pad).
    fn create(path: &Path) -> (WavRecorder, Arc<AtomicU64>) {
        let flushed = Arc::new(AtomicU64::new(0));
        let later = Instant::now() + std::time::Duration::from_secs(3600);
        (WavRecorder::create(path, later, flushed.clone()).unwrap(), flushed)
    }

    #[test]
    fn writes_16khz_mono_16bit() {
        let path = temp_wav("a.wav");
        let (mut rec, _) = create(&path);
        rec.write(&[1, 2, 3]).unwrap();
        rec.writer.finalize().unwrap();
        let (spec, samples) = read(&path);
        assert_eq!((spec.sample_rate, spec.channels, spec.bits_per_sample), (16000, 1, 16));
        assert_eq!(samples, [1, 2, 3]);
    }

    #[test]
    fn pads_silence_so_time_indexes_the_file() {
        let path = temp_wav("b.wav");
        let (mut rec, _) = create(&path);
        rec.write(&[7; 16]).unwrap(); // 1 ms of audio
        rec.pad_to(10).unwrap(); // nothing arrived until 10 ms
        rec.write(&[9; 16]).unwrap();
        rec.pad_to(5).unwrap(); // already past 5 ms: no-op
        rec.writer.finalize().unwrap();
        let (_, samples) = read(&path);
        assert_eq!(samples.len(), 11 * 16);
        assert!(samples[..16].iter().all(|&s| s == 7));
        assert!(samples[16..160].iter().all(|&s| s == 0));
        // The sample at 10 ms is the audio that arrived at 10 ms: segment math is ms * 16.
        assert!(samples[10 * 16..].iter().all(|&s| s == 9));
    }

    #[test]
    fn lost_audio_is_filled_in_while_audio_keeps_arriving() {
        let (mut rec, _) = create(&temp_wav("lost.wav"));
        // Half of the audio goes missing for a minute: 5 ms arrives every 10 ms.
        for ms in (10..=60_000).step_by(10) {
            rec.write(&[7; 5 * 16]).unwrap();
            rec.catch_up_to(ms).unwrap();
        }
        let behind = 60_000 - rec.written / 16;
        assert!(behind < 2500, "{behind} ms behind");
        // Then nothing more is lost, and it gets back in step.
        for ms in (60_010..=65_000).step_by(10) {
            rec.write(&[7; 10 * 16]).unwrap();
            rec.catch_up_to(ms).unwrap();
        }
        assert!(65_000 - rec.written / 16 <= BEHIND_MS);
        assert!(rec.written <= 65_000 * 16, "never ahead");
    }

    #[test]
    fn audio_that_is_only_late_adds_no_silence() {
        let (mut rec, _) = create(&temp_wav("late-audio.wav"));
        rec.write(&[7; 1000 * 16]).unwrap();
        // Hardly anything for 1.5 s, then the rest at once.
        for ms in (1000..2500).step_by(100) {
            rec.catch_up_to(ms).unwrap();
        }
        rec.write(&[7; 1500 * 16]).unwrap();
        rec.catch_up_to(2500).unwrap();
        for ms in (2510..10_000).step_by(10) {
            rec.write(&[7; 10 * 16]).unwrap();
            rec.catch_up_to(ms).unwrap();
        }
        assert_eq!(rec.lost, 0);
    }

    #[test]
    fn a_track_that_opens_late_starts_with_silence_from_the_shared_clock() {
        let path = temp_wav("late.wav");
        let started = Instant::now();
        std::thread::sleep(std::time::Duration::from_millis(30));
        let mut rec = WavRecorder::create(&path, started, Arc::new(AtomicU64::new(0))).unwrap();
        rec.write(&[5; 16]).unwrap();
        rec.writer.finalize().unwrap();
        let (_, samples) = read(&path);
        assert!(samples.len() >= 31 * 16, "got {} samples", samples.len());
        assert!(samples[..30 * 16].iter().all(|&s| s == 0));
    }

    #[test]
    fn finish_pads_to_wall_clock() {
        let path = temp_wav("c.wav");
        let flushed = Arc::new(AtomicU64::new(0));
        let rec = WavRecorder::create(&path, Instant::now(), flushed.clone()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(50));
        rec.finish().unwrap();
        let (_, samples) = read(&path);
        assert!(samples.len() >= 50 * 16, "got {} samples", samples.len());
        assert_eq!(flushed.load(Ordering::SeqCst), samples.len() as u64);
    }

    #[test]
    fn audio_can_be_read_while_the_file_is_written() {
        let path = temp_wav("e.wav");
        let (mut rec, flushed) = create(&path);
        rec.write(&[3; 3200]).unwrap(); // 200 ms
        let readable = flushed.load(Ordering::SeqCst);
        assert!(readable >= 1600, "flushed {readable}");
        let (_, samples) = read(&path);
        assert_eq!(samples.len() as u64, readable);
        assert!(samples.iter().all(|&s| s == 3));
        rec.finish().unwrap();
    }
}
