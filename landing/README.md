# Musicless landing page

The static site for `musicless.ieasybooks.com` has English and Arabic pages,
with tabs for the YouTube extension and local audio processing.

## Local preview

Run these commands from the repository root with Node.js 22 or newer.

```sh
npm ci
npm run build:landing
npm run preview:landing
```

Open `http://localhost:8840/`. It opens in Arabic when the browser's primary
language is Arabic and in English otherwise. Use `/en/` or `/ar/` to preview
a specific language. Set `PORT` to change the preview port.
Open `/en/#files` or `/ar/#files` to go straight to the audio tool.
No backend, R2 credentials, or local model build is needed to use the site.

## Editing the page

Edit the English and Arabic text, store links, and YouTube video IDs in
[content.mjs](content.mjs). Rebuild the site to see your changes.
The audio tool's copy and FAQ are in [audio/copy.js](audio/copy.js).

The About, Privacy policy, Terms of use and Contact & support pages
(`/en/about`, `/en/privacy`, `/en/terms`, `/en/support` and the same under
`/ar/`) are built from [pages.txt](pages.txt), the approved text, one block per
page and language: line 1 is the title, line 2 the lead paragraph, `## ` starts
a section heading and every other line is a paragraph. Links are
`[label](href)`, and `tab:privacy` links to the privacy policy in the same
language. The **Last updated** line of the privacy policy and terms is in
[content.mjs](content.mjs). Change their text only to an approved version, and
update `tests/fixtures/landing-pages.txt` to match: the landing tests compare
every page with it word for word.

Each page shows a local poster. Selecting it loads that language's launch video
in YouTube's privacy-enhanced player. The link below opens the video on YouTube.

## Audio processing

- MP3 → MP3; M4A containing AAC → M4A containing AAC-LC. Mono/stereo only,
  up to 10 minutes and 100 MiB, input sample rates 8–96 kHz. Output is 44.1 kHz,
  96 kbps mono or 192 kbps stereo. Speech and singing are kept (with Spleeter
  where the website model would wipe them, see below); separation may leave
  music or affect voice quality. Metadata/artwork are not copied.
- Capability detection runs in the worker: secure context, WebAssembly SIMD,
  WebCodecs audio decoding, and the actual file's decoder configuration. There
  is no browser-name allowlist. M4A with Apple Lossless, video, multitrack,
  protected/unreadable files and other formats receive an explanation.
- File selection inspects the container/codec/duration with MediaBunny. Submit
  checks the output settings, lazily registers the official MediaBunny MP3 or
  AAC WASM encoder when the native encoder is unavailable, and performs a real
  short decode/encode before loading the runtime and the music detector. The
  model is loaded only when the first window needs it (see below).
- The website has its own music-removal model, separate from the extension's
  Spleeter: a 47.3 MiB ONNX graph (12M float32 weights, band-split recurrent
  layers) that reads the full-band complex spectrum of a stereo window and
  returns that spectrum without the music. It comes from the existing
  `ieasybooks` R2 bucket via
  `https://files.ieasybooks.com/musicless/models/musicless-<sha256>.onnx`.
  [audio/config.js](audio/config.js) pins its hash and exact size. SHA-256 is
  checked on both network and cached bytes. CacheStorage is best effort;
  eviction, disabled storage and corrupt cache entries trigger a fresh fetch.
  Once a new model is cached, older ones are deleted from the cache.
- The dedicated worker runs it on single-thread ORT WASM with
  [audio/grid.js](audio/grid.js) and [audio/dsp.js](audio/dsp.js): 44.1 kHz,
  ~11.9-second windows on a fixed grid from the start of the file, a centred
  STFT (n_fft 4096, hop 1024, square-root Hann, all 2049 bins) at the audio's
  own level, and a 46 ms crossfade between windows. Mono files are separated as
  identical left and right channels. Each window takes about 3× the CPU time
  Spleeter needs (about 4 s on a mid-range desktop), so a 10-minute file takes
  a few minutes. The tool shows the time left after the first window and keeps
  the screen awake while it works (phones pause hidden pages). Decoding is
  bounded to one window plus resampling margins. Export is incremental; only
  compressed output is retained.
- A small music detector runs first on every window, and the model only runs
  where it is needed. Windows without music keep their decoded audio (at
  44.1 kHz) and go through the same crossfades and export, so a file without
  music, or with music only in an intro, an outro or a few short cues, can
  finish in a fraction of the time. The detector
  ([audio/engine/detector.onnx](audio/engine/detector.onnx), a 329K-parameter
  convolutional network of 1.3 MB that ships with the site) reads 48 mel
  bands of the window's mid and side channels up to 8 kHz, computed from the
  spectrum the tool needs anyway, and scores every 0.19 s of the window; a
  score of 0 or more means music is likely, and the window is separated. It
  and the check below add about 30 ms per window on an Apple M3, against
  2.9 s for the model there, so a file with music throughout takes about 1%
  longer. It learned from synthetic mixes and from real podcasts and sermons,
  where the model itself showed which windows it changes and an audio tagger
  confirmed music there, in the input or in what the model removed;
  [tools/detector.py](../tools/detector.py) rebuilds it and its docstring
  describes the data, the labels and the threshold.
- The threshold errs towards music. On podcast programmes kept out of
  training (some of them chose the recipe or set the threshold, so only the
  test programmes were scored blind) it found every window with confirmed music
  (1,268 windows in 179 separate passages) and skipped 40% of the windows
  without music (the first detector skipped 7%); in synthetic tests with
  speech recordings and music tracks not used in training (singers and
  speakers can recur) it flagged every window with music, down to beds 36 dB
  under the speech and 0.5 s cues. In sermons of the SAT dataset kept out of
  training, though looked at while choosing the recipe, it skipped 90%
  of the windows without music, but very reverberant recordings, such as some
  Friday sermons recorded in the mosque or a lecture in a hall, are still
  mostly separated and take as long as before; dry recordings gain the most.
  The detector does not adapt its threshold to a file, since a window that
  looked like music in one part of a file says little about another. After
  the model separates a window, [audio/dsp.js](audio/dsp.js) measures what it
  removed (more than -40 dB of the window or -35 dB in any
  second means it changed the window). After a window the model changed, the
  next one is separated whatever its score, because music often fades out
  across windows. If the detector can't load or run, or returns anything but
  64 finite scores, every window is separated, as before. Only when the
  detector flagged no window, so the model never ran, does the result say it
  found no music.
- The website model keeps a voice on its own, but wipes the whole window
  (to -40 to -61 dB) when a full arrangement plays under the voice: in 65% of
  the 144 MUSDB18 sample clips with a voice, in most windows of three Arabic
  songs, and for speech 10 dB under a music bed. So when it keeps less than
  -12 dB of a window ([audio/dsp.js](audio/dsp.js) `kept()`), the worker also
  runs the extension's Spleeter on that window (its own STFT, bins below
  11 kHz, input at -24 dBFS) and uses Spleeter's output if that keeps more than
  -18 dB; pure music stays below that in Spleeter too. On the MUSDB18 clips the
  voice is then wiped in 5% (median vocal SDR 0.0 → 5.4 dB), and accompaniment
  alone stays removed as before (median -58.8 dB; audible, above -20 dB, in
  1%). Clean speech, two podcasts and a sermon never use it, so they are
  unchanged and never download it. Windows of music alone, which the model
  empties, also run it and discard its output, so instrumental files and song
  intros pay for it too. A lead instrument can pass for a voice: in an oud
  solo, 2 of 15 windows kept the oud. Spleeter's weights are the
  extension's file (`tools/dependencies.json` `model_sha256`, checked by
  `build.mjs`), already in R2 as `spleeter-2stems-<sha256>.onnx` (37.5 MiB),
  fetched and verified like the model, only on the first window that needs it,
  and outside the time estimate. It costs about 0.5 s of CPU per window it
  runs on, against 1.9 s for the model (one thread, Apple M3, native); in
  Chrome a 4:20 song where it ran on 19 of 22 windows (14 kept) took 65–70 s
  instead of 50–53 s. If it can't be
  downloaded, verified or started, the rest of the run keeps the website
  model's output, as before; a window where it fails to run twice keeps it
  too. tests/website_reference.py mirrors the rule.
- Submit loads the runtime and the detector (16 MB on a first visit). The
  model is fetched (or read from the cache), verified as above and started
  only on the first window the detector flags, once per run; the time left
  leaves its loading out. A file without music never downloads it, and a file
  whose music starts late has its first windows done before the download. On
  a first visit over 20 Mbit/s, a 24-second voice-only file finishes in 8 s
  instead of 31 s, and a file with music from 24 s shows its first progress
  after 8 s instead of 30 s and finishes in the same time as before. The
  detector's file must arrive within a minute, or every window is separated.
- Multithreading would need cross-origin isolation headers, which would block
  the home page's YouTube player, and the model's recurrent layers gain little
  from more threads, so the tool stays single-threaded.
- Cancel terminates the worker, including child encoder workers and pending
  downloads. Completion also terminates it to release WASM memory. Preview and
  download use local Blob URLs, revoked on reset or leaving the page.
- Files and filenames are never sent over the network. Only static tools/model
  assets are fetched. A warm cache does not imply guaranteed offline availability.

## Model publishing

Pass the model file to the script and provide a Cloudflare API token that can
write the `ieasybooks` bucket through the environment. From the sibling
infrastructure repository, the vault supplies Terraform's token for one run:

```sh
mise run vault:run INFRASTRUCTURE_CLOUDFLARE_API_TOKEN=CLOUDFLARE_API_TOKEN -- \
  node ../musicless/tools/upload-model.mjs path/to/model.onnx
```

The script verifies the file against the pinned hash, uploads to the hashed object key with
`Cache-Control: public, max-age=31536000, immutable`, then downloads it to
verify its hash and CORS. It does not deploy the website. Never put tokens in
source files or command arguments.

The sibling infrastructure repository manages the bucket's GET/HEAD CORS and
the narrow `/musicless/models/` cache rule for `files.ieasybooks.com`. Model keys
must remain content-addressed. Update the pin and publish a new key when weights
change, before merging. The deployment checks the pinned model in R2 first. Keep
old model objects for already-open pages.

## Tests

After `./setup.sh --dev` and installing FFmpeg:

```sh
cd tests
npm run unit
cd ..
npm run test:landing
```

The landing suite builds and serves on port 8841 (override with
`LANDING_TEST_PORT`), launches Chrome (`CHROME` can override the executable),
and downloads the actual R2 model. Set `FIREFOX=/path/to/firefox` to run the same
suite in Firefox instead. It uses synthetic audio to check real MP3
and AAC M4A downloads, duration/channels, audio agreement with the Python
reference, the music detector (a voice-only file skips the model and says so,
and finishes with the model's download blocked; in a file with music only at
the end, only those windows use the model, downloaded once when they start; the
browser and the reference give the detector the same input; a missing or
failing detector separates every window; and, in every half second up to
the end, before encoding, no music of a quiet bed, a short cue or music
starting just before a window is left in, compared with separating every
window: in the reference and, in Chrome, in the audio the browser encodes),
native and WASM
encoders, caching, retries, cancellation, validation,
capability gating and English/Arabic responsive layouts. It also checks the
About, Privacy policy, Terms of use and Contact & support pages against the
approved text, with their links, footer, sitemap entries and layout.
Artifacts stay ignored under `tests/.work/landing`. The site never needs this
test environment.
Set `LANDING_LONG=1` to also process and verify a full 10-minute file.

## Deployment

On Cloudflare Pages, use the repository root as the build root,
`npm ci && npm run build:landing` as the build command, and `dist/landing` as the
output directory. On another static host, publish the contents of that
directory and serve `index.html` for `/`, `/en/`, and `/ar/`, and
`en/privacy.html` and the other pages at `/en/privacy` and so on, without a
redirect.
Serve `.mjs` as JavaScript and `.wasm` as `application/wasm`. HTTPS is required
outside localhost. The build fetches the pinned ORT package with SHA-256
verification if `setup.sh` has not supplied it locally. It bundles only the
small music detector, not the model, and does not need Python. No cross-origin isolation headers are required
for the single-thread runtime. License texts, upstream sources and codec build
instructions are published in `/licenses/THIRD_PARTY.md` and adjacent files.
