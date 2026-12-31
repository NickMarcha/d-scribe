"""Smoke test for the whisper.cpp engines the app downloads (see src-tauri/src/transcription/engine.rs).

  python engine_check.py --kind cpu --work DIR   download the engine from the URL in engine.rs,
                                                 check its SHA256 against engine.rs, run it
  python engine_check.py --zip FILE --work DIR   run a local engine archive (before uploading it)
  python engine_check.py --kind cuda --hash-only check the download only (no NVIDIA GPU in CI)
  python engine_check.py --update-hashes          download every engine for every system and write
                                                 its SHA256 into asset in engine.rs

The engines are the ones for the system this runs on (Windows or Linux).

Running means: start whisper-server the way the app does, transcribe whisper.cpp's jfk.wav
sample with language "auto" and response_format "verbose_json", and check the fields the app
reads (text, segments[].no_speech_prob / avg_logprob / words[].probability, language_probabilities.en).
Exits non-zero on any failure, after printing what it found.
"""
import argparse
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import tarfile
import time
import urllib.request
import uuid
import zipfile

ENGINE_RS = os.path.join(os.path.dirname(__file__), "..", "..", "src-tauri", "src", "transcription", "engine.rs")
MODEL_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin"
KINDS = ("cpu", "cuda", "vulkan")
# The engines each system must have, so a format change in engine.rs fails instead of skipping one.
EXPECTED = {("windows", "cpu"), ("windows", "cuda"), ("windows", "vulkan"), ("linux", "cpu"), ("linux", "vulkan")}
SYSTEM = "windows" if os.name == "nt" else "linux"
EXE = ".exe" if os.name == "nt" else ""
ENTRY = re.compile(r'EngineKind::(\w+) => \(\s*format!\("([^"]+)"\),\s*"([0-9a-f]{64})",')


def engine_rs():
    """The pinned release, and (url, sha256) by (system, kind)."""
    src = open(ENGINE_RS, encoding="utf8").read()
    release = re.search(r'const RELEASE: &str = "([^"]+)";', src).group(1)
    engines = {}
    # One `fn asset` per system, under its #[cfg].
    for cfg, body in re.findall(r"#\[cfg\(([^\n]*)\)\]\nfn asset\(kind[^\n]*\n(.*?)\n\}\n", src, re.S):
        system = "windows" if cfg == "windows" else "linux"
        for kind, url, sha in ENTRY.findall(body):
            engines[system, kind.lower()] = (url.replace("{RELEASE}", release), sha)
    if set(engines) != EXPECTED:
        sys.exit(f"Expected these engines in engine.rs: {sorted(EXPECTED)}, found {sorted(engines)}")
    return release, engines


def archive_path(work, system, kind, release, url):
    ext = ".tar.gz" if url.endswith(".tar.gz") else ".zip"
    return os.path.join(work, f"{system}-{kind}-{release}{ext}")


def update_hashes(work):
    """Writes the SHA256 of each engine's download into asset in engine.rs."""
    release, engines = engine_rs()
    src = open(ENGINE_RS, encoding="utf8").read()
    actual = {}
    for (system, kind), (url, _) in engines.items():
        actual[system, kind] = sha = sha256(fetch(url, archive_path(work, system, kind, release, url)))
        print(f"{kind} engine for {release} on {system}: SHA256 {sha}")
        template = url.replace(release, "{RELEASE}")
        src = re.sub(r'(format!\("' + re.escape(template) + r'"\),\s*")[0-9a-f]{64}"', lambda m: m[1] + sha + '"', src)
    open(ENGINE_RS, "w", encoding="utf8", newline="\n").write(src)
    # Read back, so a format change in engine.rs fails here instead of leaving old hashes.
    for key, (_, written) in engine_rs()[1].items():
        if written != actual[key]:
            sys.exit(f"Could not write the {key[1]} hash for {key[0]} into engine.rs")


def fetch(url, path):
    if not os.path.exists(path):
        print(f"Downloading {url}")
        urllib.request.urlretrieve(url, path + ".part")
        os.replace(path + ".part", path)
    return path


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def is_engine_file(name):
    """The same rule as is_engine_file in engine.rs."""
    if name in (f"whisper-server{EXE}", f"whisper-cli{EXE}"):
        return True
    return name.endswith(".dll") if EXE else name.endswith(".so") or ".so." in name


def unpack(zip_path, out):
    """Same as the app: flatten folders, keep the executables and libraries."""
    os.makedirs(out, exist_ok=True)
    if zip_path.endswith(".tar.gz"):
        with tarfile.open(zip_path) as t:
            for info in t:
                path = os.path.join(out, os.path.basename(info.name))
                if not is_engine_file(os.path.basename(info.name)):
                    continue
                if info.issym() and os.path.basename(info.linkname) == info.linkname:
                    os.symlink(info.linkname, path)
                elif info.isfile():
                    with open(path, "wb") as dst:
                        dst.write(t.extractfile(info).read())
                    os.chmod(path, 0o755)
        return out
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            name = os.path.basename(info.filename)
            if info.is_dir() or not is_engine_file(name.lower()):
                continue
            with z.open(info) as src, open(os.path.join(out, name), "wb") as dst:
                dst.write(src.read())
    return out


def multipart(fields, file_name, file_bytes):
    boundary = uuid.uuid4().hex
    parts = []
    for k, v in fields.items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode())
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{file_name}"\r\n'
        f"Content-Type: audio/wav\r\n\r\n".encode() + file_bytes + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def run(engine_dir, model, wav):
    """Returns a list of problems (empty if the engine works)."""
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    log_path = os.path.join(engine_dir, "server.log")
    log = open(log_path, "w")
    # Same arguments as WhisperServer::start in engine.rs.
    proc = subprocess.Popen(
        [os.path.join(engine_dir, f"whisper-server{EXE}"), "--host", "127.0.0.1", "--port", str(port), "-bs", "5", "-m", model],
        cwd=engine_dir, stdout=log, stderr=subprocess.STDOUT,
    )
    base = f"http://127.0.0.1:{port}"
    problems = []
    try:
        deadline = time.time() + 180
        while True:
            if proc.poll() is not None:
                problems.append(f"whisper-server exited with {proc.returncode} while loading")
                return problems
            try:
                urllib.request.urlopen(base, timeout=2)
                break
            except Exception:
                if time.time() > deadline:
                    problems.append("whisper-server did not start within 3 minutes")
                    return problems
                time.sleep(0.5)
        body, ctype = multipart({"language": "auto", "response_format": "verbose_json"}, "jfk.wav", open(wav, "rb").read())
        req = urllib.request.Request(base + "/inference", data=body, headers={"Content-Type": ctype})
        resp = json.loads(urllib.request.urlopen(req, timeout=300).read())
        print("Text:", resp.get("text", "").strip())
        if "country" not in resp.get("text", "").lower():
            problems.append("text doesn't contain 'country' (expected the JFK quote)")
        segs = resp.get("segments")
        if not segs:
            problems.append("no segments in the response")
        for seg in segs or []:
            for field in ("text", "no_speech_prob", "avg_logprob"):
                if field not in seg:
                    problems.append(f"segment has no '{field}'")
            if not any(isinstance(w.get("probability"), (int, float)) for w in seg.get("words") or []):
                problems.append("segment has no word probabilities")
        en = (resp.get("language_probabilities") or {}).get("en")
        print("English probability:", en)
        if not isinstance(en, (int, float)) or en < 0.5:
            problems.append(f"language_probabilities.en is {en!r}, expected >= 0.5")
    except Exception as e:
        problems.append(f"request failed: {e}")
    finally:
        proc.kill()
        proc.wait()
        log.close()
        lines = open(log_path, errors="replace").read().splitlines()
        backends = [l for l in lines if re.search(r"vulkan|ggml_vk|load_backend|CUDA|using device|no GPU", l, re.I)]
        print("Backend lines from the server log:\n  " + "\n  ".join(backends[:15] or ["(none)"]))
        if problems:
            print("Last lines of the server log:\n  " + "\n  ".join(lines[-40:]))
    return problems


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kind", choices=KINDS)
    ap.add_argument("--zip")
    ap.add_argument("--work", default="engine-check")
    ap.add_argument("--hash-only", action="store_true")
    ap.add_argument("--update-hashes", action="store_true")
    args = ap.parse_args()
    args.work = os.path.abspath(args.work)
    os.makedirs(args.work, exist_ok=True)
    if args.update_hashes:
        return update_hashes(args.work)
    release, engines = engine_rs()
    problems = []

    if args.zip:
        zip_path, label = args.zip, os.path.basename(args.zip)
        print(f"{label}: SHA256 {sha256(zip_path)}")
    else:
        url, expected = engines[SYSTEM, args.kind]
        label = f"{args.kind} engine for {release} on {SYSTEM}"
        zip_path = fetch(url, archive_path(args.work, SYSTEM, args.kind, release, url))
        actual = sha256(zip_path)
        print(f"{label}: SHA256 {actual}")
        if actual != expected:
            problems.append(f"SHA256 is {actual}, engine.rs says {expected}. Put the new value in `asset` in engine.rs.")
        if args.hash_only:
            return finish(label, problems)

    model = fetch(MODEL_URL, os.path.join(args.work, "ggml-tiny.bin"))
    wav = fetch(f"https://raw.githubusercontent.com/ggml-org/whisper.cpp/{release}/samples/jfk.wav", os.path.join(args.work, "jfk.wav"))
    engine_dir = unpack(zip_path, os.path.join(args.work, "engine-" + os.path.basename(zip_path).removesuffix(".zip").removesuffix(".tar.gz")))
    problems += run(engine_dir, model, wav)
    finish(label, problems)


def finish(label, problems):
    if problems:
        print(f"FAILED: {label}\n  - " + "\n  - ".join(problems))
        sys.exit(1)
    print(f"OK: {label}")


if __name__ == "__main__":
    main()
