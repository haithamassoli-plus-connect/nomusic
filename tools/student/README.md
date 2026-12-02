# Single-mask Spleeter student (research)

The extension runs two Spleeter U-Nets, vocals (v) and accompaniment (a), and
combines them into the mask `v / (v + 2a)` (`tools/build_model.py`). This folder
distils that mask into **one** U-Net with the same input and output, so it
could use the existing inference interface. The measured candidate cuts inference time and
file size in half and uses about two-thirds of the WASM memory.

This is research only. Nothing here changes the shipped model, `setup.sh`,
`tools/dependencies.json` or `tests/reference.py`. Weights, data, caches and
listening files stay in `tools/student/.work/` (git-ignored).

## Background

The feasibility spike is in the "A distilled single-mask student network"
section of [#70](https://github.com/ieasybooks/musicless/pull/70)'s description.
It started from the vocals U-Net with frozen BatchNorm statistics and trained
for 95 minutes (18,636 windows) on MPS. It passed the floors of that time (178/178;
voice SDR 14.7 dB, music alone -65.9 dB, parity 143.5 dB) at 0.525x the
network time, 152 MiB instead of 240 MiB of WASM memory, and an 18.8 MiB file.
The spike was not tested against #70's quiet-music floor, which came later.
This workflow reconstructs the recipe from #70's description. The original
scratch outputs were unavailable. The results below come from the reconstructed
workflow except where they are attributed to #70.

## The model contract

`export.py` writes what `model.js` and `reference.py` already load: input
`x` float32 `[2, num_splits, 512, 1024]` (stereo first, magnitudes at the model's
-24 dBFS input level) and output `mask` of the same shape. It also writes opset
13, IR 8, and every weight tensor stored as fp16 with a `Cast` back to fp32
(as `build_model.py`). The student is the vocals U-Net with its sigmoid as the
mask. It no longer multiplies by the input or combines two networks. A copy dropped
in as `extension/model/spleeter-2stems.onnx` needs no code change.

## Recipe

Apple M3 (8 cores, 24 GB), macOS 27.2.1, Python 3.12, PyTorch 2.15.0 on MPS,
onnxruntime 1.31.0, Node 26.12, ORT Web 1.30.0 (the extension's pinned copy).

```sh
# Once: the shipped model and runtime (setup.sh --dev), then this environment.
uv venv tools/student/.venv --python 3.12
VIRTUAL_ENV=tools/student/.venv uv pip install -r tools/student/requirements.txt
cd tools/student
export STUDENT_DATA=/path/to/local/corpus

# Optional. Use this stage for candidate-b's measured recipe and only with
# podcast recordings you are authorized to use.
.venv/bin/python data.py podcasts --per-episode 24            # cache real podcast windows (2.5 GB)
.venv/bin/python train.py candidate-b --steps 6000 --lr 3e-5 --ema 0.999 \
    --p-podcast 0.35 \
    --val-every 1000 --save-every 2000                         # ~65 min on an idle M3
.venv/bin/python export.py .work/runs/candidate-b/final.pt .work/models/candidate-b.onnx

.venv/bin/python evaluate.py floors shipped .work/models/candidate-b.onnx
.venv/bin/python evaluate.py heldout shipped .work/models/candidate-b.onnx
.venv/bin/python evaluate.py podcasts .work/models/candidate-b.onnx
.venv/bin/python evaluate.py masks .work/models/candidate-b.onnx   # Python ORT, CPU, 1 thread
.venv/bin/python evaluate.py web shipped .work/models/candidate-b.onnx  # ORT Web vs Python ORT
.venv/bin/python evaluate.py listen shipped .work/models/candidate-b.onnx
git fetch origin refs/pull/70/head
./unit.sh .work/models/candidate-b.onnx              # #70's parity.test.mjs with the candidate
ALL=1 ./unit.sh .work/models/candidate-b.onnx        # the whole unit suite at #70
.venv/bin/python evaluate.py inputs --out .work/bench-in.f32
node bench.mjs time .work/bench-in.f32 shipped .work/models/candidate-b.onnx
node bench.mjs memory shipped
node bench.mjs memory .work/models/candidate-b.onnx
```

By default, training and validation use the local FLEURS, VocalSet and FMA stems.
The measured recipe enabled the podcast cache with `--p-podcast 0.35`. With
podcasts enabled, a missing training or development cache is an error. See
`data.py` for the corpus layout. Set `STUDENT_WORK` to a new directory for a
fresh cache. Use `--workers 0` for a single-process smoke run. Runtime input
generation and parity can run on generated speech and music when there is
no development podcast cache.

- **Teacher** (`spleeter.py`): both U-Nets in PyTorch, loaded from the shipped
  ONNX file with its fp16-rounded weights. It matches ONNX Runtime to 112 dB on CPU and 110 dB on
  MPS, and runs on the fly at every step.
- **Student**: starts from the vocals U-Net. Its BatchNorm statistics are frozen
  (the spike's live-BatchNorm start wrecked it), and their scale and shift still train.
- **Input** (`train.py` `Frontend`): `reference.py`'s analysis on the GPU, the
  same as the extension's: centred periodic-Hann STFT, 512 frames x 1024 bins,
  the window scaled to -24 dBFS RMS with the 30 dB gain limit.
- **Loss**: three L1 terms on the mask:
  - unweighted;
  - weighted by the mix's magnitude;
  - weighted by the known music's magnitude, normalised per window, so quiet
    music under speech counts as much as loud music. #70's spike had the first two.
- **Optimiser**: AdamW at batch 4, 200 warm-up steps, then cosine decay. Candidate b keeps an
  exponential moving average of the weights (0.999) and exports that.
- **Data** (`data.py`; the measured runs reused local copies from #64, plus
  separately available podcast recordings). In the measured run, 35% of
  windows come from podcasts, as recorded or with FMA music 5 to 35 dB under
  them. The rest are synthetic 16 kHz
  stems upsampled to 44.1 kHz:
  - speech over music (50%), weighted to quiet music: 60% at -35 to -10 dB;
  - singing over music (15%);
  - speech alone (13%);
  - music alone (14%);
  - singing alone (8%).

  The music comes as beds, cues and intros or outros, in stereo layouts, with
  rooms and tilt EQ.

| Source | Use | Licence and notes |
| --- | --- | --- |
| FLEURS ar_eg, en_us, fa_ir, ur_pk, fr_fr, tr_tr (16 kHz) | train; crc32 % 10 == 0 is validation, as the detector splits it | CC BY 4.0 |
| FLEURS Arabic test split | evaluation only | CC BY 4.0 |
| VocalSet (16 kHz) | train and validation by the same hash | CC BY 4.0 |
| FMA small (16 kHz mono excerpts) | train and validation by the same hash | each artist's CC licence |
| 10 held-out music tracks (`heldout-music/`, 44.1 kHz) | evaluation only | the detector's held-out set, local only |
| Thmanyah podcasts (44.1 kHz stereo AAC) | 39 "train" + "calib" episodes (936 cached windows) to train, 35 "dev" episodes to evaluate, "test" unused | locally available for the research run. Permission to distribute derived weights is unverified |

Only 4 of the manifest's 339 "train" episodes still have audio on this machine,
so the detector's 35 calibration episodes are used for training. They are other
programmes than "dev". The podcasts are the only full-band audio. `tests/synth.py`,
which the unit floors use, is never trained on.

## Results

Everything is deterministic for a given model file, except the timings. "Shipped"
is `3dc5eaf7…`, the current `spleeter-2stems.onnx`.

| Model | sha256 | Run |
| --- | --- | --- |
| vocals-init | `978b23d0…` | the vocals U-Net's own sigmoid, no training |
| smoke-400 | `ac33054e…` | 400 steps, lr 1e-4, 100 warm-up, 1,600 windows, 5 min (run `ablate-mask1`; `--mask-weight 0.25` gave the same validation figures) |
| candidate-a | `52d2679e…` | 10,000 steps, lr 1e-4, no EMA, 40,000 windows, 119 min (load average up to 300 from other jobs) |
| **candidate-b** | `02179cd8…` | 6,000 steps, lr 3e-5, EMA 0.999, 24,000 windows, 65 min |

candidate-a used `train.py candidate-a --steps 10000 --p-podcast 0.35 --val-every 1000 --save-every 2000`;
candidate-b: the recipe above. Every run's arguments are in `.work/runs/<run>/args.json`.

### #70's floors (`tests/unit/parity.test.mjs` at pr/70, e61c7a5)

These figures come from the real test file in Node, with the model copied into a scratch worktree
(`unit.sh`). `evaluate.py floors` gives the same values to 0.01 dB. The limits are
the test's own.

| Model | Parity (JS vs Python) | Voice SDR (≥ 14) | Music alone (≤ -60) | W0 -20 dB: SDR (≥ 22) / music (≤ -6) | W0 -30: (≥ 27.5) / (≤ -1.5) | W1 -20: (≥ 19) / (≤ -3.5) | W1 -30: (≥ 23.5) / (≤ -0.8) | Result |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| shipped | 140.1 dB | 15.06 | -66.40 | 22.75 / -6.59 | 28.36 / -2.07 | 19.98 / -3.95 | 24.28 / -1.30 | pass |
| vocals-init | – | 15.67 | **-59.85** | 24.97 / **-5.21** | 30.82 / -2.71 | 23.15 / -3.88 | 29.40 / -1.80 | fail |
| smoke-400 | 143.5 dB | 15.24 | -61.28 | 23.55 / -7.28 | 28.16 / -3.95 | 22.20 / -5.34 | 27.23 / -2.85 | pass |
| candidate-a | 142.0 dB | 14.37 | -60.17 | 24.22 / -6.35 | 30.32 / -2.81 | 19.14 / -4.90 | **21.49** / -2.36 | **fail** |
| **candidate-b** | **143.5 dB** | 14.69 | -60.52 | 24.31 / -6.75 | 29.43 / -3.38 | 20.96 / -5.19 | 25.68 / -2.67 | **pass** |

With candidate-b in place, the whole unit suite at pr/70 passes, 200 of 200, as it does with the
shipped model. This checkout's own `npm run unit`, with the shipped model, passes 199 of 199.

Learning curves on the floors (Python), step: voice SDR / music alone / W1 -30 voice SDR:

- candidate-a:
  - 2k: 14.99 / **-56.0** / 23.73
  - 4k: 14.21 / -64.4 / **16.73**
  - 6k: 14.05 / -63.7 / **18.54**
  - 8k: 14.24 / -60.3 / **20.55**
  - 10k: 14.37 / -60.2 / **21.49**
- candidate-b:
  - 2k: 15.40 / -61.5 / 28.58
  - 4k: 14.81 / -60.8 / 26.40
  - 6k: 14.69 / -60.5 / 25.68

candidate-a's failure is one synthetic syllable. At 4.3 s into window 1, the
student removes the formant voice at 0.5 to 2 kHz, which the teacher keeps. The
error at 0.5 to 1 kHz is 17.2 dB below the voice, against 24.1 dB for the shipped model.

### Held-out real speech over held-out full-band music (`evaluate.py heldout`)

There are 16 clips of one window span (11.84 s): FLEURS Arabic test and English
validation speech, centred, over the 10 held-out tracks. Figures are medians.
"Music" is the music left under speech, measured as #70 measures it.
"Agreement" is the output's SDR against the shipped model's output.

| Model | -30 dB: voice SDR / music / agreement | -20 dB | -10 dB | 0 dB | Music alone |
| --- | --- | --- | --- | --- | --- |
| shipped | 25.30 / -3.96 / – | 21.67 / -7.08 / – | 15.94 / -11.57 / – | 10.25 / -16.93 / – | -44.72 |
| vocals-init | 29.10 / -1.85 / 28.4 | 22.86 / -4.22 / 25.3 | 16.54 / -7.85 / 19.0 | 10.88 / -12.68 / 14.1 | -37.95 |
| smoke-400 | 26.45 / -3.40 / 30.3 | 22.34 / -6.28 / 28.0 | 16.48 / -10.42 / 23.7 | 10.54 / -16.28 / 19.9 | -46.39 |
| candidate-a | 27.00 / -3.28 / 31.2 | 22.19 / -6.61 / 29.2 | 16.00 / -11.10 / 25.3 | 10.16 / -16.91 / 21.1 | -47.62 |
| **candidate-b** | 26.54 / -3.40 / 29.9 | 22.41 / -6.44 / 28.0 | 16.17 / -10.78 / 24.7 | 10.25 / -16.78 / 20.3 | -46.63 |

On real stems, candidate-b leaves 0.15 to 0.8 dB more music under speech than
the shipped model. In return, its voice SDR is 0 to 1.2 dB higher, and it
removes 1.9 dB more of music played alone. This is the opposite of the synthetic
quiet floor, where it leaves less music than the shipped model.

### Real held-out podcasts (Thmanyah "dev", 70 windows, `evaluate.py podcasts`)

| Model | Output agreement with shipped, median / 10th percentile / min | Output level vs shipped |
| --- | --- | --- |
| vocals-init | 31.1 / 22.8 / 13.4 dB | -0.00 dB |
| smoke-400 | 29.9 / 21.5 / 13.1 dB | -0.02 dB |
| candidate-a | 32.8 / 24.3 / 16.3 dB | -0.01 dB |
| **candidate-b** | 32.1 / 23.0 / 15.1 dB | -0.02 dB |

### Speed, memory, size, and runtime parity

All runs used the same providers: ORT Web 1.30.0 WASM with one thread and
`model.js`'s session options (`bench.mjs`), and Python onnxruntime 1.31.0 on the
CPU provider with one thread (`evaluate.py masks`). The inputs were real podcast windows.
Timings were taken interleaved on an idle machine (load average 2).

| | shipped | candidate-b | ratio |
| --- | --- | --- | --- |
| ORT Web CPU ms per run, 3 processes × 12 runs (medians) | 534.6 / 534.6 / 531.8 | 267.5 / 268.0 / 266.3 | **0.50** |
| Python ORT CPU ms per run (median of 12) | 287.0 | 142.7 | 0.50 |
| WebAssembly memory after two runs | 215.6 MiB | 144.8 MiB | 0.67 |
| File | 37.5 MiB | 18.8 MiB | 0.50 |
| ORT Web vs Python ORT mask agreement | 125.4 dB | 136.1 dB | – |

The WebAssembly memory is the runtime's own `WebAssembly.Memory`. #70 and
docs/how-it-works.md give 240 MiB for the shipped model, measured another way.
Compare the two columns here, not with the docs.

### Recorded speech with known ambience and music

The first window of an Arabic and an English clip from the
[FLEURS test split](https://huggingface.co/datasets/google/fleurs) was mixed
with generated ambience at −22 dB relative to speech, both on its own and
under music at −20 and −30 dB. Across the four mixes containing music,
candidate-b left 0.43–0.79 dB more music while speech was active. Across all
six cases it preserved ambience energy within 0.7 dB of the shipped model,
but the combined speech-and-ambience SDR fell by up to 2.06 dB. This is a
two-clip check using known stems. The broader held-out evaluation above
covers a more varied set.

```sh
.venv/bin/python evaluate.py ambience shipped .work/models/candidate-b.onnx \
    --speech arabic.m4a english.m4a
```

### Paired Chrome playback (#77)

A single Mac ran the same Chrome package twice per arm and scenario, with
#67 and #68 applied in both arms. Only the model file differed. Both models
completed all four attempts on the first try. These are medians in milliseconds
from two pairs per scenario, on local synthetic media.

| Scenario | First processed audio, shipped → candidate | After seek to 42 s | Total time held |
| --- | ---: | ---: | ---: |
| VP9/Opus, 1× | 943 → 627 | 715 → 440 | 1,488 → 947 |
| MP4/AAC, 2× | 964 → 609 | 800 → 447 | 1,660 → 875 |

The experiment used an unpacked scratch copy. The package command and
the shipped model pin are unchanged. Using the [paired benchmark](https://github.com/ieasybooks/musicless/pull/77),
pass the original package and a separate copy with the candidate model named `model/spleeter-2stems.onnx` inside it.

## Evidence gaps

- **The candidate was chosen with the floors in view.** Candidate-a, the
  pre-declared recipe, failed #70's floor. Candidate-b, with a lower learning
  rate and an EMA, was designed after seeing that. Its floor pass is therefore
  not independent evidence. The held-out stems and podcasts were not used to
  choose. Its music-alone floor margin is 0.5 dB (the shipped model has 6.4 dB),
  and its voice SDR margin is 0.7 dB (the shipped model has 1.1 dB).
- Human listening and PESQ are still pending. `evaluate.py listen` exports the input,
  shipped and candidate audio for comparison. The Chrome runs above cover
  playback, and the held-out stems cover offline separation quality.
- The speech, singing and FMA training data are 16 kHz. Only the 39 podcast
  episodes cover 8 to 11 kHz. There is still no full-band clean speech
  (VCTK or EARS, as #70 suggested).
- MPS training is not bit-reproducible. Rerunning the recipe gives a similar
  model, not the same hash. A resumed run reseeds its data stream. The cache is
  deterministic for a given `--per-episode`, and every result above is for the
  exact model files whose hashes are listed.
- The detector data folder is not versioned. Its `audio/` folder lost most "train"
  episodes after the detector work, which is why "calib" is used.
- candidate-a was trained while other jobs held the load average at 200 to 300.
  Its throughput figures (5.6 windows/s) are not comparable with candidate-b's
  (6.1 windows/s).

## Next run

1. Listen to the generated comparisons. Keep this as a research candidate
   while the measured music-retention gap and the thin margins remain.
2. Freeze the recipe and retrain it with a new seed. Use the existing floors
   alongside fresh held-out material, including the 42 CC tracks described in
   [the project documentation](../../docs/how-it-works.md). Evaluate both the
   music left under speech and the sound that should stay.
3. To close the 0.15 to 0.8 dB of music left under real speech:
   - add licensed full-band clean speech, such as VCTK;
   - try more steps at lr 3e-5 with the EMA. candidate-a's longer run was
     better on real stems but drifted on the synthetic voice;
   - try an L2 pull towards the starting weights.
