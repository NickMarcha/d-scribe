//! Extract a time range from a WAV file.

use hound::{SampleFormat, WavReader, WavSpec, WavWriter};
use std::path::Path;

/// Root mean square level of 16-bit samples (0 for none). Silence is well under 100,
/// speech usually in the thousands.
pub fn rms(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples.iter().map(|&s| (s as f64) * (s as f64)).sum();
    (sum / samples.len() as f64).sqrt() as f32
}

/// The longest piece `cut_points` leaves, under the 30 s whisper hears at a time.
const MAX_PIECE: usize = 28 * 16000;
/// No cut before this, so a turn isn't chopped into many small pieces.
const MIN_PIECE: usize = 15 * 16000;
/// A cut goes in the middle of the quietest stretch this long.
const PAUSE: usize = 16000 * 3 / 10;

/// Where to cut samples so that every piece fits in `MAX_PIECE`: in the quietest spot.
fn cut_points(samples: &[i16]) -> Vec<usize> {
    let mut cuts = Vec::new();
    let mut start = 0;
    while samples.len() - start > MAX_PIECE {
        let quietest = (start + MIN_PIECE..=start + MAX_PIECE - PAUSE)
            .step_by(160)
            .min_by(|&a, &b| rms(&samples[a..a + PAUSE]).total_cmp(&rms(&samples[b..b + PAUSE])))
            .unwrap_or(start + MAX_PIECE - PAUSE);
        start = quietest + PAUSE / 2;
        cuts.push(start);
    }
    cuts
}

/// A 16 kHz mono 16-bit WAV as WAV files of at most `MAX_PIECE`, cut in pauses.
pub fn split_wav(path: &Path) -> Result<Vec<Vec<u8>>, String> {
    let mut reader = WavReader::open(path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    let samples: Vec<i16> = reader.samples::<i16>().collect::<Result<_, _>>().map_err(|e| e.to_string())?;
    let mut edges = vec![0];
    edges.extend(cut_points(&samples));
    edges.push(samples.len());
    edges
        .windows(2)
        .map(|w| {
            let mut bytes = std::io::Cursor::new(Vec::new());
            let mut writer = WavWriter::new(&mut bytes, spec).map_err(|e| e.to_string())?;
            for &s in &samples[w[0]..w[1]] {
                writer.write_sample(s).map_err(|e| e.to_string())?;
            }
            writer.finalize().map_err(|e| e.to_string())?;
            Ok(bytes.into_inner())
        })
        .collect()
}

/// Extract samples from start_ms to end_ms (inclusive of start, exclusive of end)
/// and write to output_path. Returns the extracted samples' RMS level and count; the count is
/// short or 0 when the range runs past the end of the file.
/// Assumes 16 kHz mono 16-bit PCM input.
pub fn extract_segment(
    input_path: &Path,
    output_path: &Path,
    start_ms: u64,
    end_ms: u64,
) -> Result<(f32, usize), String> {
    let mut reader = WavReader::open(input_path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    if spec.sample_rate != 16000 || spec.channels != 1 || spec.bits_per_sample != 16 {
        return Err(format!(
            "Expected 16kHz mono 16-bit, got {}Hz {}ch {}bit",
            spec.sample_rate, spec.channels, spec.bits_per_sample
        ));
    }

    // At 16 kHz: 1 ms = 16 samples
    let start_sample = start_ms * 16;
    let end_sample = end_ms * 16;
    let count = end_sample.saturating_sub(start_sample) as usize;

    if start_sample >= reader.duration() as u64 {
        return Ok((0.0, 0));
    }
    reader.seek(start_sample as u32).map_err(|e| e.to_string())?;
    let samples: Vec<i16> = reader
        .samples::<i16>()
        .take(count)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;

    let mut writer = WavWriter::create(
        output_path,
        WavSpec {
            channels: 1,
            sample_rate: 16000,
            bits_per_sample: 16,
            sample_format: SampleFormat::Int,
        },
    )
    .map_err(|e| e.to_string())?;
    for &s in &samples {
        writer.write_sample(s).map_err(|e| e.to_string())?;
    }
    writer.finalize().map_err(|e| e.to_string())?;
    Ok((rms(&samples), samples.len()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Loud audio with half a second of silence at each of `pauses` (in seconds).
    fn talk(seconds: usize, pauses: &[usize]) -> Vec<i16> {
        let mut samples: Vec<i16> = (0..seconds * 16000).map(|i| if i % 40 < 20 { 5000 } else { -5000 }).collect();
        for p in pauses {
            samples[p * 16000..p * 16000 + 8000].fill(0);
        }
        samples
    }

    #[test]
    fn short_turns_are_not_cut() {
        assert!(cut_points(&talk(28, &[20])).is_empty());
        assert!(cut_points(&[]).is_empty());
    }

    #[test]
    fn long_turns_are_cut_in_pauses() {
        let cuts = cut_points(&talk(70, &[5, 20, 42]));
        assert_eq!(cuts.len(), 2);
        assert!((20 * 16000..20 * 16000 + 8000).contains(&cuts[0]), "{cuts:?}");
        assert!((42 * 16000..42 * 16000 + 8000).contains(&cuts[1]), "{cuts:?}");
    }

    #[test]
    fn pieces_hold_every_sample_in_order() {
        let path = std::env::temp_dir().join(format!("d-scribe-test-{}.wav", uuid::Uuid::new_v4()));
        let samples: Vec<i16> = (0..65 * 16000).map(|i| (i % 30011) as i16).collect();
        let spec = WavSpec { channels: 1, sample_rate: 16000, bits_per_sample: 16, sample_format: SampleFormat::Int };
        let mut writer = WavWriter::create(&path, spec).unwrap();
        samples.iter().for_each(|&s| writer.write_sample(s).unwrap());
        writer.finalize().unwrap();

        let pieces = split_wav(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        let mut joined = Vec::new();
        for p in &pieces {
            let piece: Vec<i16> = WavReader::new(&p[..]).unwrap().into_samples().map(|s| s.unwrap()).collect();
            assert!(piece.len() <= MAX_PIECE);
            joined.extend(piece);
        }
        assert!(pieces.len() > 1);
        assert!(joined == samples);
    }
}
