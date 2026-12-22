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

pub struct WavRecorder {
    writer: hound::WavWriter<std::io::BufWriter<std::fs::File>>,
    written: u64,
    started: Instant,
    /// Samples readable in the file: written and flushed with an updated header.
    flushed: Arc<AtomicU64>,
    last_flush: u64,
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
        let mut rec = Self { writer, written: 0, started, flushed, last_flush: 0 };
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

    pub fn finish(mut self) -> Result<(), String> {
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
