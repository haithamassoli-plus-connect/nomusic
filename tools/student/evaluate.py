"""Score candidate models against the shipped one, offline, with tests/reference.py's pipeline.

Every model runs on onnxruntime's CPU provider with one thread, through
reference.py's STFT, input level, mask and crossfades (the extension's
separation, see tests/unit/parity.test.mjs).

  python evaluate.py floors MODEL...     # the unit tests' floors, incl. #70's quiet-music floor
  python evaluate.py heldout MODEL...    # held-out FLEURS speech over held-out full-band music
  python evaluate.py podcasts MODEL...   # held-out real podcast windows (Thmanyah "dev"): agreement
  python evaluate.py masks MODEL...      # mask agreement with the shipped model and timing (Python ORT)
  python evaluate.py web MODEL...        # each model's masks on ORT Web (bench.mjs) against Python ORT
  python evaluate.py listen MODEL...     # WAVs to compare by ear in WORK/listening (--out DIR)
  python evaluate.py inputs --out PATH   # runtime inputs for bench.mjs
  python evaluate.py ambience MODEL... --speech FILE [FILE...]  # recorded speech with known generated stems

MODEL "shipped" is extension/model/spleeter-2stems.onnx. Results print as JSON
lines; --out appends them to a file.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

import numpy as np
import onnxruntime as ort

HERE = Path(__file__).resolve().parent
TESTS = HERE.parents[1] / "tests"
sys.path.insert(0, str(TESTS))
import reference as R  # noqa: E402

SHIPPED = R.MODEL
STRIDE, WINDOW, HOP = R.STRIDE, R.WINDOW, R.HOP


def session(path):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(SHIPPED if path == "shipped" else path), options, providers=["CPUExecutionProvider"])


def separate(sess, audio, *parts, first_window=0):
    """tests/unit/parity.test.mjs's separate(): (2, n) audio -> its vocals, and
    each of `parts` put through the audio's masks, on the extension's grid."""
    n = audio.shape[1]
    signals = [audio, *parts]
    outs = [np.zeros((2, n + WINDOW)) for _ in signals]
    rise = (np.arange(R.OVERLAP) + 0.5) / R.OVERLAP
    for k, start in enumerate(range(0, n, STRIDE), start=first_window):
        mask = None
        for j, x in enumerate(signals):
            block = np.zeros((2, WINDOW))
            seg = x[:, start : start + WINDOW]
            block[:, : seg.shape[1]] = seg
            spec = R.stft(block)
            if mask is None:
                gain = np.clip(R.INPUT_RMS / (np.sqrt((block**2).mean()) + 1e-9), 1 / R.MAX_INPUT_GAIN, R.MAX_INPUT_GAIN)
                magnitude = (np.abs(spec[:, None, : R.FRAMES]) * gain).astype(np.float32)
                mask = sess.run(None, {"x": magnitude})[0][:, 0]
                mask = np.concatenate([mask, mask[:, -1:]], axis=1)
            y = R.istft(spec * mask)
            if k > 0:
                y[:, : R.OVERLAP] *= rise
            y[:, -R.OVERLAP :] *= 1 - rise
            outs[j][:, start : start + WINDOW] += y
    return [o[:, :n] for o in outs]


def energy(a, b=None, scale=1.0):
    return float(np.sum((a - (scale * b if b is not None else 0)) ** 2))


def db(r):
    return 10 * np.log10(max(r, 1e-30))


def frames(x):
    m = x.shape[1] // HOP
    return (x[:, : m * HOP] ** 2).reshape(2, m, HOP).sum((0, 2))


def speaking(voice):
    """#70's frames where the voice speaks: within 20 dB of its 90th percentile."""
    f = frames(voice)
    loud = np.sort(f)[int(0.9 * len(f))]
    return f >= loud / 100


def kept_under_speech(music_out, music_in, voice):
    s = speaking(voice)
    return db(frames(music_out)[s].sum() / frames(music_in)[s].sum())


def read_wav(path):
    with wave.open(str(path)) as w:
        x = np.frombuffer(w.readframes(w.getnframes()), "<i2").reshape(-1, 2) / 32768
    return x.T.astype(np.float32).astype(np.float64)  # as the JS test reads it


QUIET_LIMITS = [{20: (22, -6), 30: (27.5, -1.5)}, {20: (19, -3.5), 30: (23.5, -0.8)}]


def floors(name, sess):
    with tempfile.TemporaryDirectory() as d:
        paths = [Path(d) / f"{k}.wav" for k in ("mix", "voice", "music")]
        subprocess.run([sys.executable, str(TESTS / "synth.py"), str(paths[0]), "24", "--music-db", "0",
                        "--voice-only", str(paths[1]), "--music-only", str(paths[2])], check=True, capture_output=True)
        mix, voice, music = map(read_wav, paths)
    out = {"model": name, "eval": "floors"}
    scale = float(np.sum(mix * (voice + music)) / np.sum((voice + music) ** 2))
    (sep,) = separate(sess, mix)
    out["voice_sdr_db"] = db(scale**2 * energy(voice) / energy(sep, voice, scale))
    (alone,) = separate(sess, music)
    out["music_alone_db"] = db(energy(alone) / energy(music))
    ok = out["voice_sdr_db"] >= 14 and out["music_alone_db"] <= -60
    f32 = lambda x: x.astype(np.float32).astype(np.float64)
    for k, limits in enumerate(QUIET_LIMITS):
        v = voice[:, k * STRIDE : (k + 1) * STRIDE]
        m = music[:, k * STRIDE : (k + 1) * STRIDE]
        for below, (min_sdr, max_kept) in limits.items():
            quiet = f32(np.sqrt(energy(v) / energy(m)) * 10 ** (-below / 20) * m)
            sep, left = separate(sess, f32(v + quiet), quiet)
            sdr = db(energy(v) / energy(sep, v))
            kept = kept_under_speech(left, quiet, v)
            out[f"w{k}_{below}_voice_sdr_db"] = sdr
            out[f"w{k}_{below}_music_kept_db"] = kept
            ok = ok and sdr >= min_sdr and kept <= max_kept
    out["passes"] = bool(ok)
    return out


def resample16(x):
    from scipy.signal import resample_poly

    return resample_poly(x, 441, 160)


def heldout_set(count=16, seed=5):
    """Held-out speech (FLEURS Arabic test, and English validation by name
    hash) over the detector's 10 held-out music tracks (full band), one window
    span (11.84 s) each, centred voice and the music's own stereo."""
    import data

    rng = np.random.default_rng(seed)
    ar = sorted((data.DATA / "synth/data/fleurs-ar-test").glob("*.wav"))
    en = [f for f in data.sources("val")[0] if "/en_us_" in f]
    tracks = [data.decode(t).astype(np.float64) for t in sorted((data.DATA / "heldout-music").glob("*.m4a"))]
    tracks = [t for t in tracks if t.shape[1] > STRIDE]  # excerpts of 12.6 to 70 s
    clips = []
    for i in range(count):
        files = ar if i % 2 == 0 else en
        s, pos = np.zeros(int(STRIDE * 16000 / 44100) + 64), 0
        while pos < len(s):
            u = data.read16(str(files[rng.integers(len(files))]))
            u = u / data.rms(u)
            b = min(pos + len(u), len(s))
            s[pos:b] = u[: b - pos]
            pos = b + int(rng.uniform(0.2, 0.8) * 16000)
        voice = np.stack([resample16(s)[:STRIDE]] * 2)
        track = tracks[i % len(tracks)]
        start = rng.integers(0, track.shape[1] - STRIDE)
        m = track[:, start : start + STRIDE]
        clips.append((voice * 0.05, m * 0.05 / data.rms(m)))
    return clips


def heldout(name, sess, teacher, clips):
    out = {"model": name, "eval": "heldout", "clips": len(clips)}
    for below in (30, 20, 10, 0):
        sdrs, kept, agree = [], [], []
        for v, m in clips:
            q = m * np.sqrt(energy(v) / energy(m)) * 10 ** (-below / 20)
            sep, left = separate(sess, v + q, q)
            sdrs.append(db(energy(v) / energy(sep, v)))
            kept.append(kept_under_speech(left, q, v))
            if teacher is not None:
                (ref,) = separate(teacher, v + q)
                agree.append(db(energy(ref) / energy(sep, ref)))
        out[f"m{below}_voice_sdr_db"] = float(np.median(sdrs))
        out[f"m{below}_music_kept_db"] = float(np.median(kept))
        if agree:
            out[f"m{below}_agreement_db"] = float(np.median(agree))
    alone = []
    for _, m in clips:
        (y,) = separate(sess, m)
        alone.append(db(energy(y) / energy(m)))
    out["music_alone_db"] = float(np.median(alone))
    return out


def podcasts(name, sess, teacher, limit):
    import data

    agree, level = [], []
    for arr in data.training_podcasts("dev", 1):
        for w in arr[:limit]:
            x = w[:, :STRIDE].astype(np.float64) / 32767
            (y,) = separate(sess, x)
            (ref,) = separate(teacher, x)
            agree.append(db(energy(ref) / max(energy(y, ref), 1e-30)))
            level.append(db(energy(y) / energy(ref)))
    return {"model": name, "eval": "podcasts", "windows": len(agree), "agreement_median_db": float(np.median(agree)),
            "agreement_p10_db": float(np.percentile(agree, 10)), "agreement_min_db": float(np.min(agree)),
            "output_level_vs_shipped_median_db": float(np.median(level))}


def model_inputs(count=4, seed=3):
    """Production-shaped tensors from cached podcasts or a generated fixture."""
    import data
    import synth

    rng = np.random.default_rng(seed)
    cache = data.podcast_windows("dev")
    xs = []
    for _ in range(count):
        if cache:
            arr = cache[rng.integers(len(cache))]
            w = arr[rng.integers(len(arr))][:, :WINDOW].astype(np.float64) / 32767
        else:
            voice = synth.voice(12)[:WINDOW]
            music = synth.music(12)[:WINDOW].T
            w = voice + music * rng.uniform(0.03, 0.2)
        spec = R.stft(w)
        gain = np.clip(R.INPUT_RMS / (np.sqrt((w**2).mean()) + 1e-9), 1 / R.MAX_INPUT_GAIN, R.MAX_INPUT_GAIN)
        xs.append((np.abs(spec[:, None, : R.FRAMES]) * gain).astype(np.float32))
    return xs


def web(models):
    """Each model on ORT Web (bench.mjs, the extension's runtime and options)
    against the same model on Python ORT: mask agreement, as parity checks it."""
    xs = model_inputs()
    with tempfile.TemporaryDirectory() as d:
        np.concatenate([x.ravel() for x in xs]).astype("<f4").tofile(Path(d) / "in.f32")
        subprocess.run(["node", str(HERE / "bench.mjs"), "masks", str(Path(d) / "in.f32"), d, *models], check=True)
        for i, name in enumerate(models):
            webm = np.fromfile(Path(d) / f"{i}.f32", "<f4").reshape(len(xs), *xs[0].shape)
            sess = session(name)
            py = np.stack([sess.run(None, {"x": x})[0] for x in xs])
            yield {"model": name, "eval": "web-parity", "mask_agreement_db": db(float(np.sum(py**2) / max(np.sum((py - webm) ** 2), 1e-30))),
                   "max_abs_mask_diff": float(np.abs(py - webm).max())}


def masks(name, sess, teacher, repeats=3):
    """Masks on real podcast windows against the shipped model, and CPU time per run."""
    xs = model_inputs()
    agree = []
    for x in xs:
        a, b = sess.run(None, {"x": x})[0], teacher.run(None, {"x": x})[0]
        agree.append(db(float(np.sum((b * x) ** 2) / max(np.sum(((a - b) * x) ** 2), 1e-30))))
    times, shipped = [], []
    for _ in range(repeats):  # interleaved with the shipped model, on the same inputs
        for x in xs:
            t = time.process_time()
            sess.run(None, {"x": x})
            times.append((time.process_time() - t) * 1000)
            t = time.process_time()
            teacher.run(None, {"x": x})
            shipped.append((time.process_time() - t) * 1000)
    return {"model": name, "eval": "masks", "masked_agreement_db": float(np.median(agree)),
            "cpu_ms_per_run_median": float(np.median(times)), "shipped_cpu_ms_per_run_median": float(np.median(shipped)),
            "cpu_ratio": float(np.median(times) / np.median(shipped)),
            "file_mib": os.path.getsize(SHIPPED if name == "shipped" else name) / 2**20}


def write_wav(path, x):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(44100)
        w.writeframes((np.clip(x.T, -1, 1) * 32767).astype("<i2").tobytes())


def listen(models, out, count=6):
    """WAVs to compare by ear (never committed): held-out speech over held-out
    music 20 dB down, and held-out podcast windows, through each model."""
    import data

    out.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(11)
    cache = data.podcast_windows("dev")
    clips = [v + m * np.sqrt(energy(v) / energy(m)) * 0.1 for v, m in heldout_set()[:count]]
    if cache:
        for i in range(count):
            arr = cache[rng.integers(len(cache))]
            clips.append(arr[rng.integers(len(arr))][:, :STRIDE].astype(np.float64) / 32767)
    sessions = {name: session(name) for name in models}
    for i, x in enumerate(clips):
        tag = f"{'stems' if i < count else 'podcast'}{i % count:02d}"
        write_wav(out / f"{tag}-input.wav", x)
        for name, sess in sessions.items():
            (y,) = separate(sess, x)
            write_wav(out / f"{tag}-{Path(name).stem}.wav", y)
    print(f"wrote {len(clips)} clips to {out}")


def ambience(models, speech_files):
    """Voice and generated ambience are the reference, with a known music stem in the mixture."""
    from scipy.signal import butter, sosfilt
    from synth import music

    rate = 44100
    t = np.arange(STRIDE) / rate
    bed = music(12)[:STRIDE].T
    rng = np.random.default_rng(42)
    band = butter(2, [110, 3300], fs=rate, btype="bandpass", output="sos")
    air = sosfilt(band, rng.standard_normal((2, STRIDE)))
    texture = air * (0.35 + 0.15 * np.sin(2 * np.pi * t * 0.43))
    for start in (1.35, 6.58, 10.4):
        elapsed = np.maximum(0, t - start)
        texture += air * (t >= start) * (1 - np.exp(-elapsed * 80)) * np.exp(-elapsed * 9)

    sessions = {model: session(model) for model in models}
    for path in speech_files:
        raw = subprocess.check_output([
            "ffmpeg", "-v", "error", "-i", str(path), "-t", "12", "-ar", str(rate),
            "-ac", "2", "-f", "f32le", "-",
        ])
        voice = np.frombuffer(raw, "<f4").reshape(-1, 2)[:STRIDE].astype(np.float64).T
        voice_energy = energy(voice)
        if voice.shape[1] != STRIDE or voice_energy < 1e-10:
            raise ValueError(f"{path} needs at least one complete window of audible speech")
        voice *= 0.05 / np.sqrt(voice_energy / voice.size)
        voice_energy = energy(voice)
        noise = texture * np.sqrt(voice_energy / energy(texture)) * 10 ** (-22 / 20)
        ideal = voice + noise
        for level in (None, -20, -30):
            stem = np.zeros_like(bed) if level is None else bed * np.sqrt(voice_energy / energy(bed)) * 10 ** (level / 20)
            for model, sess in sessions.items():
                output, kept_noise, kept_music = separate(sess, ideal + stem, noise, stem)
                yield {
                    "speech": path.name, "music_db_under_voice": level, "model": model,
                    "speech_and_ambience_sdr_db": db(energy(ideal) / max(energy(output, ideal), 1e-30)),
                    "ambience_kept_db": db(energy(kept_noise) / energy(noise)),
                    "music_kept_during_speech_db": None if level is None else kept_under_speech(kept_music, stem, voice),
                }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("what", choices=["floors", "heldout", "podcasts", "masks", "web", "listen", "inputs", "ambience"])
    p.add_argument("models", nargs="*")
    p.add_argument("--out")
    p.add_argument("--speech", type=Path, nargs="+", help="local recordings for the ambience comparison")
    p.add_argument("--per-episode", type=int, default=2, help="podcast windows per dev episode")
    args = p.parse_args()
    if args.what == "inputs":
        if not args.out or args.models:
            p.error("inputs requires --out PATH and takes no models")
        path = Path(args.out)
        path.parent.mkdir(parents=True, exist_ok=True)
        np.asarray(model_inputs(), dtype="<f4").tofile(path)
        print(f"wrote runtime inputs to {path}")
        return
    if not args.models:
        p.error(f"{args.what} requires at least one model")

    def emit(r):
        line = json.dumps({k: round(v, 3) if isinstance(v, float) else v for k, v in r.items()})
        print(line, flush=True)
        if args.out:
            with open(args.out, "a") as f:
                f.write(line + "\n")

    if args.what == "ambience":
        if not args.speech:
            p.error("ambience requires --speech FILE [FILE...]")
        for r in ambience(args.models, args.speech):
            emit(r)
        return
    if args.what == "listen":
        return listen(args.models, Path(args.out or HERE / ".work/listening"))
    if args.what == "web":
        for r in web(args.models):
            emit(r)
        return
    teacher = session("shipped")
    clips = heldout_set() if args.what == "heldout" else None
    for name in args.models:
        sess = session(name)
        if args.what == "floors":
            r = floors(name, sess)
        elif args.what == "heldout":
            r = heldout(name, sess, None if name == "shipped" else teacher, clips)
        elif args.what == "podcasts":
            r = podcasts(name, sess, teacher, args.per_episode)
        else:
            r = masks(name, sess, teacher)
        emit(r)


if __name__ == "__main__":
    main()
