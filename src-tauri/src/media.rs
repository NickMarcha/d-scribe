//! Recordings for the player on Linux: WebKitGTK before 2.54 doesn't play media from Tauri's
//! `asset://` addresses, so the audio comes from a small HTTP server on 127.0.0.1. Its address
//! holds a random key, which only d-scribe's own windows get (`window.__MEDIA_URL__`), and it only
//! reads WAV files. Parts of a file (`Range`) work, so the player can jump in a long recording.

use rand::RngCore;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

/// Starts the server and gives every window its address.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    let script = match start() {
        Ok(url) => format!("window.__MEDIA_URL__ = {url:?};"),
        Err(e) => {
            log::error!("[media] Could not start the audio server, so recordings won't play: {e}");
            String::new()
        }
    };
    tauri::plugin::Builder::new("media").js_init_script(script).build()
}

/// Returns the address to add an encoded file path to.
fn start() -> std::io::Result<String> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let mut bytes = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut bytes);
    let key: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let url = format!("http://{}/{key}?path=", listener.local_addr()?);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let key = key.clone();
            std::thread::spawn(move || {
                // The player closing the connection half way is normal.
                let _ = answer(stream, &key);
            });
        }
    });
    Ok(url)
}

fn answer(mut stream: TcpStream, key: &str) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut lines = BufReader::new(stream.try_clone()?.take(16 * 1024)).lines();
    let request = lines.next().transpose()?.unwrap_or_default();
    let mut range = None;
    for line in lines {
        let line = line?;
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_string());
            }
        }
    }
    let Some(path) = requested_file(&request, key) else {
        return stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    let Ok(mut file) = File::open(&path) else {
        return stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    };
    let size = file.metadata()?.len();
    let part = range.as_deref().and_then(|r| parse_range(r, size));
    let (first, end) = part.unwrap_or((0, size));
    let status = match part {
        Some(_) => format!("206 Partial Content\r\nContent-Range: bytes {first}-{}/{size}", end - 1),
        None => "200 OK".to_string(),
    };
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: audio/wav\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        end - first
    )?;
    file.seek(SeekFrom::Start(first))?;
    std::io::copy(&mut file.take(end - first), &mut stream)?;
    Ok(())
}

/// The file in "GET /<key>?path=<file> HTTP/1.1", when the key is right and it's a WAV file.
fn requested_file(request: &str, key: &str) -> Option<PathBuf> {
    let target = request.strip_prefix("GET ")?.split(' ').next()?;
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).ok()?;
    if url.path().strip_prefix('/')? != key {
        return None;
    }
    let (_, path) = url.query_pairs().find(|(name, _)| name == "path")?;
    let path = PathBuf::from(path.into_owned());
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("wav")).then_some(path)
}

/// "bytes=100-199", "bytes=100-" or "bytes=-100" as first byte and end (not included).
fn parse_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let (first, last) = value.strip_prefix("bytes=")?.split_once('-')?;
    let (first, end) = match (first.parse::<u64>().ok(), last.parse::<u64>().ok()) {
        (Some(first), Some(last)) => (first, last.saturating_add(1).min(size)),
        (Some(first), None) => (first, size),
        (None, Some(count)) => (size.saturating_sub(count), size),
        (None, None) => return None,
    };
    (first < end).then_some((first, end))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn get(url: &str, range: Option<&str>) -> (String, Vec<u8>) {
        let rest = url.strip_prefix("http://").unwrap();
        let (host, target) = rest.split_once('/').unwrap();
        let mut stream = TcpStream::connect(host).unwrap();
        let range = range.map(|r| format!("Range: {r}\r\n")).unwrap_or_default();
        write!(stream, "GET /{target} HTTP/1.1\r\nHost: {host}\r\n{range}\r\n").unwrap();
        let mut all = Vec::new();
        stream.read_to_end(&mut all).unwrap();
        let split = all.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        (String::from_utf8(all[..split].to_vec()).unwrap(), all[split + 4..].to_vec())
    }

    #[test]
    fn serves_wav_files_whole_and_in_parts_to_who_has_the_key() {
        let dir = std::env::temp_dir().join(format!("d-scribe-media-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a b.wav"), b"0123456789").unwrap();
        std::fs::write(dir.join("recording.json"), b"{}").unwrap();
        let base = start().unwrap();
        let folder = dir.to_string_lossy().replace('\\', "%5C").replace(':', "%3A");
        let wav = format!("{base}{folder}%2Fa%20b.wav");

        let (head, body) = get(&wav, None);
        assert!(head.starts_with("HTTP/1.1 200"), "{head}");
        assert_eq!(body, b"0123456789");
        let (head, body) = get(&wav, Some("bytes=2-4"));
        assert!(head.starts_with("HTTP/1.1 206") && head.contains("Content-Range: bytes 2-4/10"), "{head}");
        assert_eq!(body, b"234");
        assert_eq!(get(&wav, Some("bytes=7-")).1, b"789");

        assert!(get(&format!("{base}{folder}%2Frecording.json"), None).0.starts_with("HTTP/1.1 403"), "only audio");
        assert!(get(&format!("{base}{folder}%2Fmissing.wav"), None).0.starts_with("HTTP/1.1 404"));
        let wrong_key = wav.replacen("?path", "0?path", 1);
        assert!(get(&wrong_key, None).0.starts_with("HTTP/1.1 403"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
