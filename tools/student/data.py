"""Training and evaluation windows for the student (11.9 s stereo at 44.1 kHz).

Distillation needs only the model's input: the teacher (the shipped model)
gives the target mask for any window. Known stems are still used where we have
them, to weigh the loss by the music in the mix and to score the result.

Sources under STUDENT_DATA (defaults to the work directory's data subfolder).
The historical run used local detector data from #64. This script downloads no audio.

  synth/data/fleurs/*/*/*.wav     FLEURS speech (CC BY 4.0), 16 kHz mono: ar_eg, en_us,
                       fa_ir, ur_pk, fr_fr, tr_tr
  synth/data/fleurs-ar-test/      FLEURS Arabic test split: evaluation only
  synth/data/vocalset/*.wav       VocalSet singing (CC BY 4.0), 16 kHz mono
  synth/data/fma/*.wav            FMA small (artists' CC licences), 16 kHz mono excerpts
  heldout-music/*.m4a  10 tracks the detector held out: evaluation only
  audio/<id>.m4a       Optional podcasts (44.1 kHz stereo AAC), split by programme in
                       thm/manifest.json. Only 4 "train" episodes still have
                       audio, so the student also trains on the 35 "calib"
                       ones (the detector's calibration programmes); "dev" (35)
                       is for validation and evaluation; "test" is not used

FLEURS, VocalSet and FMA files are split by name hash as the detector splits
them (crc32 % 10 == 0 is validation). The 16 kHz sources hold nothing above
8 kHz; the podcasts are the only full-band audio, which is why a third of the
training windows come from them. tests/synth.py (the unit tests' generator) is
never trained on.

  python data.py podcasts [--per-episode 24]   # cache podcast windows in WORK
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import subprocess
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import torch

HERE = Path(__file__).resolve().parent
WORK = Path(os.environ.get("STUDENT_WORK", HERE / ".work")).expanduser()
DATA = Path(os.environ.get("STUDENT_DATA", WORK / "data")).expanduser()
RATE, SR16 = 44100, 16000
N = 524288  # one model window (grid.js WINDOW_SAMPLES)
N16 = int(np.ceil(N * SR16 / RATE)) + 64
SLACK = RATE  # cached podcast windows are 1 s longer, for a random offset


def rms(x):
    return float(np.sqrt(np.mean(np.square(x)) + 1e-20))


def split(files, part):
    return [f for f in sorted(files) if (zlib.crc32(os.path.basename(f).encode()) % 10 == 0) == (part == "val")]


def sources(part):
    speech = split(glob.glob(f"{DATA}/synth/data/fleurs/*/*/*.wav"), part)
    singing = split(glob.glob(f"{DATA}/synth/data/vocalset/*.wav"), part)
    music = split(glob.glob(f"{DATA}/synth/data/fma/*.wav"), part)
    missing = [name for name, paths in zip(("FLEURS", "VocalSet", "FMA"), (speech, singing, music)) if not paths]
    if missing:
        raise ValueError(f"{part} split has no {', '.join(missing)} files under STUDENT_DATA={DATA}")
    return speech, singing, music


def read16(path, n=None, rng=None):
    import soundfile as sf

    info = sf.info(path)
    if n is None or info.frames <= n:
        x = sf.read(path, dtype="float64", always_2d=True)[0].mean(1)
        return x if n is None else np.pad(x, (0, n - len(x)))
    start = rng.integers(0, info.frames - n)
    return sf.read(path, start=start, frames=n, dtype="float64", always_2d=True)[0].mean(1)


def decode(path, start=0.0, seconds=None):
    """Any file -> (2, samples) float32 at 44.1 kHz, through FFmpeg."""
    cmd = ["ffmpeg", "-v", "error", "-ss", f"{start:.3f}", "-i", str(path)]
    if seconds:
        cmd += ["-t", f"{seconds:.3f}"]
    cmd += ["-f", "s16le", "-ac", "2", "-ar", str(RATE), "pipe:1"]
    raw = np.frombuffer(subprocess.check_output(cmd), "<i2")
    return (raw.reshape(-1, 2).T / 32768).astype(np.float32)


# Synthetic windows from 16 kHz stems ------------------------------------------

def speech_track(files, rng):
    out, pos = np.zeros(N16), int(rng.uniform(-1, 1.5) * SR16) if rng.random() < 0.5 else 0
    while pos < N16:
        u = read16(files[rng.integers(len(files))])
        loud = np.flatnonzero(np.abs(u) > 0.02 * np.abs(u).max() + 1e-9)
        u = u[max(0, loud[0] - 800) : loud[-1] + 800] if len(loud) else u
        u = u[: 20 * SR16] / rms(u) * 10 ** (rng.uniform(-4, 4) / 20)
        a, b = max(pos, 0), min(pos + len(u), N16)
        if b > a:
            out[a:b] += u[a - pos : b - pos]
        pos += len(u) + int(rng.uniform(0.05, 1.3) * SR16)
    return out


def room(rng, rt_max=1.5):
    rt60 = rng.uniform(0.15, rt_max)
    n = int(min(rt60, 1.5) * SR16)
    h = rng.standard_normal(n) * np.exp(-6.9 * np.arange(n) / SR16 / rt60)
    h /= rms(h) * np.sqrt(n)
    h[0] = 10 ** (rng.uniform(-5, 15) / 20)
    return h


def tilt(x, rng):
    """A microphone's or a channel's colour: random low and high shelves."""
    from scipy.signal import lfilter

    for cutoff in (rng.uniform(100, 600), rng.uniform(1500, 6000)):
        a = np.exp(-2 * np.pi * cutoff / SR16)
        low = lfilter([1 - a], [1, -a], x)
        x = x + (10 ** (rng.uniform(-6, 4) / 20) - 1) * (low if cutoff < 1000 else x - low)
    return x


def stereo(x, rng, kind):
    from scipy.signal import fftconvolve

    if kind == "centre":
        pan = rng.uniform(-0.2, 0.2)
        return np.stack([x * (1 - pan), x * (1 + pan)])
    if kind == "rooms":
        return np.stack([fftconvolve(x, room(rng))[:N16], fftconvolve(x, room(rng))[:N16]])
    other = rng.uniform(0.6, 1) * np.roll(x, int(rng.uniform(0.0003, 0.02) * SR16))
    return np.stack([x, other] if rng.random() < 0.5 else [other, x])


def envelope(segments, rng):
    e = np.zeros(N16)
    for a, b in segments:
        a, b = int(max(a, 0)), int(min(b, N16))
        if b > a:
            fade = int(min(rng.uniform(0.02, 1.5) * SR16, (b - a) // 2))
            part = np.ones(b - a)
            if fade:
                part[:fade], part[-fade:] = np.linspace(0, 1, fade), np.linspace(1, 0, fade)
            e[a:b] = np.maximum(e[a:b], part)
    return e


def music_bed(files, rng, scenario):
    m = tilt(read16(files[rng.integers(len(files))], N16, rng), rng)
    m /= rms(m)
    if scenario == "cues":
        starts = rng.uniform(0, N16, rng.integers(1, 4))
        m *= envelope([(a, a + rng.uniform(0.3, 5) * SR16) for a in starts], rng)
    elif scenario == "edge":
        t = rng.uniform(0.1, 0.9) * N16
        m *= envelope([(0, t) if rng.random() < 0.5 else (t, N16)], rng)
    return stereo(m, rng, rng.choice(["centre", "offset", "rooms"], p=[0.3, 0.5, 0.2]))


def up(x):
    from scipy.signal import resample_poly

    return resample_poly(x, 441, 160, axis=-1)[..., :N]


def synthetic(srcs, rng):
    """-> (mix, music) at 44.1 kHz, (2, N) each: speech or singing over music
    (beds, cues, intros and outros) from 30 dB below the voice to 5 dB above, or
    either on its own."""
    speech, singing, music = srcs
    kind = rng.choice(["speech+music", "singing+music", "speech", "music", "singing"], p=[0.5, 0.15, 0.13, 0.14, 0.08])
    v = np.zeros((2, N16))
    m = np.zeros((2, N16))
    if kind != "music":
        s = speech_track(singing if "singing" in kind else speech, rng)
        if rng.random() < 0.15:  # the voice in only part of the window
            cut = int(rng.uniform(0.2, 0.8) * N16)
            s[slice(0, cut) if rng.random() < 0.5 else slice(cut, N16)] = 0
        v = stereo(tilt(s, rng), rng, rng.choice(["centre", "rooms", "offset"], p=[0.6, 0.3, 0.1]))
    if "music" in kind:
        scenario = rng.choice(["bed", "cues", "edge"], p=[0.6, 0.25, 0.15])
        m = music_bed(music, rng, scenario)
        if kind != "music":
            # Weighted towards quiet music under speech, the case the quiet floor checks.
            level = rng.uniform(-35, -10) if rng.random() < 0.6 else rng.uniform(-10, 5)
            m *= rms(v) / rms(m) * 10 ** (level / 20)
    return up(v + m).astype(np.float32), up(m).astype(np.float32)


# Podcast windows ---------------------------------------------------------------

PODCAST_SPLITS = {"train": ("train", "calib"), "dev": ("dev",)}


def episodes(part):
    with open(DATA / "thm/manifest.json") as f:
        meta = json.load(f)["episodes"]
    return [e for e in meta if e["split"] in PODCAST_SPLITS[part] and (DATA / "audio" / f"{e['id']}.m4a").exists()]


def cache_podcasts(part, per_episode, seed=0):
    out = WORK / "podcasts" / part
    out.mkdir(parents=True, exist_ok=True)

    def one(e):
        path = out / f"{e['id']}.npy"
        if path.exists():
            return
        rng = np.random.default_rng([seed, zlib.crc32(e["id"].encode())])
        seconds = (N + SLACK) / RATE
        starts = np.sort(rng.uniform(0, max(e["duration"] - seconds - 1, 1), per_episode))
        windows = []
        for t in starts:
            x = decode(DATA / "audio" / f"{e['id']}.m4a", t, seconds)
            if x.shape[1] >= N + SLACK and rms(x) > 1e-4:
                windows.append((x[:, : N + SLACK] * 32767).astype(np.int16))
        np.save(path, np.stack(windows))
        print(f"{part} {e['id']}: {len(windows)} windows", flush=True)

    with ThreadPoolExecutor(6) as pool:
        list(pool.map(one, episodes(part)))


def podcast_windows(part):
    return [np.load(p, mmap_mode="r") for p in sorted((WORK / "podcasts" / part).glob("*.npy"))]


def podcast(cache, srcs, rng):
    """A real podcast window, as it is or with known music added under it."""
    arr = cache[rng.integers(len(cache))]
    i = rng.integers(len(arr))
    off = rng.integers(0, SLACK)
    x = arr[i][:, off : off + N].astype(np.float32) / 32767
    m = np.zeros_like(x)
    if rng.random() < 0.4:
        m = up(music_bed(srcs[2], rng, rng.choice(["bed", "cues", "edge"], p=[0.6, 0.25, 0.15]))).astype(np.float32)
        m *= rms(x) / rms(m) * 10 ** (rng.uniform(-35, -5) / 20)
    return x + m, m


def window(srcs, cache, rng, p_podcast):
    """One training window -> (mix, music), each window drawn
    at a random level (the model sees every window at -24 dBFS anyway, up to
    the 30 dB gain limit)."""
    mix, music = podcast(cache, srcs, rng) if cache and rng.random() < p_podcast else synthetic(srcs, rng)
    gain = 10 ** (rng.uniform(-40, -10) / 20) / max(rms(mix), 1e-9)
    peak = max(float(np.abs(mix * gain).max()), 1.0)
    return (mix * gain / peak).astype(np.float32), (music * gain / peak).astype(np.float32)


class Windows(torch.utils.data.IterableDataset):
    """An endless stream of windows for a torch DataLoader (one RNG per worker)."""

    def __init__(self, part, seed, p_podcast):
        super().__init__()
        self.part, self.seed, self.p_podcast = part, seed, p_podcast

    def __iter__(self):
        info = torch.utils.data.get_worker_info()
        rng = np.random.default_rng([self.seed, info.id if info else 0])
        srcs = sources(self.part)
        cache = training_podcasts("train" if self.part == "train" else "dev", self.p_podcast)
        while True:
            yield window(srcs, cache, rng, self.p_podcast)


def training_podcasts(part, probability):
    if probability == 0:
        return []
    cache = podcast_windows(part)
    if not cache:
        raise ValueError(f"No {part} podcast cache under {WORK}; run data.py podcasts or set --p-podcast 0")
    return cache


def fixed(part, count, seed, p_podcast):
    """A fixed, reproducible set of windows (validation)."""
    rng = np.random.default_rng([seed, 7])
    srcs = sources(part)
    cache = training_podcasts("dev", p_podcast)
    pairs = [window(srcs, cache, rng, p_podcast) for _ in range(count)]
    return np.stack([p[0] for p in pairs]), np.stack([p[1] for p in pairs])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["podcasts"])
    parser.add_argument("--per-episode", type=int, default=24)
    parser.add_argument("--dev-per-episode", type=int, default=6)
    args = parser.parse_args()
    cache_podcasts("train", args.per_episode)
    cache_podcasts("dev", args.dev_per_episode, seed=1)
