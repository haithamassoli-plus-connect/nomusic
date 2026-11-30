// The website's music-removal model on ONNX Runtime Web (WebAssembly, one CPU
// thread). build.mjs copies this file as is, next to the pinned runtime in
// vendor/ and the music detector, so the worker loads them only once a run starts.

import * as ort from './vendor/ort.wasm.min.mjs';

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = new URL('./vendor/', import.meta.url).href;
ort.env.logLevel = 'error';

// One window's spectrum: [left re, left im, right re, right im] x 513 frames x
// 2049 bins (../grid.js). The output `y` has the same layout.
export const SHAPE = [1, 4, 513, 2049];
// The detector reads [mid, side] x 513 frames x 48 bands (musicFeatures in
// ../dsp.js) and scores music for every 8 frames. Its threshold is folded into
// the scores (tools/detector.py): music is likely where a score is >= 0.
const DETECTOR_SHAPE = [1, 2, 513, 48];
// Spleeter (extension/dsp.js analyze()): |X| of each channel, 512 frames x 1024 bins.
// Its output `mask` has the same layout.
export const VOICE_SHAPE = [2, 1, 512, 1024];
const TILES = 64;
const DETECTOR_TIMEOUT_MS = 60_000; // 1.3 MB
const options = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };

// voiceBytes: resolves to the verified Spleeter file, called only when a window
// needs it (the website model wiped it, worker.js).
// bytes: resolves to the verified model file. It is called only once, when the
// first window needs the separation model, so a file in which the detector
// finds no music never downloads it. Resolves to { load() -> the separation
// session (created on the first call, which run() makes if needed),
// run(spectrum) -> Float32Array, loadVoice() and voice(magnitude) -> Spleeter's
// mask (the same pair for Spleeter), score(features) -> the window's highest
// detector score }. The detector only saves time: if it doesn't load, fails or
// returns anything but 64 finite scores, or its file takes over a minute to
// arrive, it is dropped for the run and every window scores Infinity, so the
// model separates it. Errors of bytes() and of the separation model itself
// are not caught.
export async function createModel(bytes, voiceBytes) {
  // A detector download that stalls must not hold up the run either. Only the
  // file is timed: the runtime's WebAssembly (14 MB) loads with the first session.
  // Aborting also closes its connection, which would compete with the model download.
  const controller = new AbortController();
  let timer;
  let detector = await Promise.race([
    fetch(new URL('./detector.onnx', import.meta.url).href, { signal: controller.signal }).then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.arrayBuffer();
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('detector load timed out'));
      }, DETECTOR_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer))
    .then(file => ort.InferenceSession.create(new Uint8Array(file), options))
    .catch(error => { console.error('Musicless audio: music detector unavailable', error); return null; });
  let session, voiceSession;
  return {
    load: () => session ??= Promise.resolve().then(bytes).then(file => ort.InferenceSession.create(file, options)),
    async run(spectrum) {
      const { y } = await (await this.load()).run({ x: new ort.Tensor('float32', spectrum, SHAPE) });
      return y.data;
    },
    // As extension/model.js creates it: still one thread, and executionMode
    // 'parallel' plans buffers with 48 MiB less WebAssembly memory.
    loadVoice: () => voiceSession ??= Promise.resolve().then(voiceBytes).then(file => ort.InferenceSession.create(file,
      { ...options, freeDimensionOverrides: { num_splits: 1 }, executionMode: 'parallel' })),
    async voice(magnitude) {
      const { mask } = await (await this.loadVoice()).run({ x: new ort.Tensor('float32', magnitude, VOICE_SHAPE) });
      return mask.data;
    },
    async score(features) {
      if (detector) {
        try {
          const { y } = await detector.run({ x: new ort.Tensor('float32', features, DETECTOR_SHAPE) });
          if (y?.data.length === TILES && y.data.every(Number.isFinite)) return Math.max(...y.data);
          throw new Error(`unexpected detector output ${y?.dims}`);
        } catch (error) {
          console.error('Musicless audio: music detector failed', error);
          detector = null;
        }
      }
      return Infinity;
    },
  };
}
