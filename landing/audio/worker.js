import { analyze, changed, kept, musicFeatures, synthesize, VOICE_DB, WIPED_DB } from './dsp.js';
// Spleeter's own signal processing (periodic Hann, bins below 11 kHz, input at -24 dBFS),
// for the windows the website model wipes. Its window is the same 524288 samples.
import { analyze as analyzeVoice, synthesize as synthesizeVoice } from '../../extension/dsp.js';
import { applyFades, RATE, STRIDE_SAMPLES } from './grid.js';
import { inspect, prepareEncoder, preflight, makeOutput, encode, readWindow, joinWindow } from './media.js';
import { SPLEETER_BYTES, SPLEETER_SHA256, SPLEETER_URL } from './config.js';
import { getModel } from './model-cache.js';

let media;
let busy = false;
const report = (phase, percent = null, remaining = null) => postMessage({ type: 'progress', phase, percent, remaining });

// Feature detection in the actual worker context. No browser-name allowlist.
function supported() {
  try {
    return typeof AudioDecoder === 'function' && !!crypto.subtle &&
      WebAssembly.validate(new Uint8Array([0,97,115,109,1,0,0,0,1,5,1,96,0,1,123,3,2,1,0,10,10,1,8,0,65,0,253,15,253,98,11]));
  } catch { return false; }
}
postMessage({ type: 'capability', supported: supported() });

self.onmessage = async ({ data }) => {
  if (busy) return;
  busy = true;
  let stage = 'file-invalid';
  try {
    if (data.type === 'inspect') {
      media?.input.dispose();
      media = undefined;
      media = await inspect(data.file);
      postMessage({ type: 'ready', info: media.info });
    } else if (data.type === 'run' && media) {
      const { info, track, input } = media;
      stage = 'encode-unsupported';
      report('preflight');
      await prepareEncoder(info);
      await preflight(track, info);
      report('initialize');
      stage = 'runtime';
      // Copied verbatim with its vendor directory by build.mjs. Dynamic loading
      // keeps ONNX Runtime off the initial page and the file-selection path.
      const { createModel } = await import(new URL('../engine/model.js', import.meta.url).href);
      // The detector loads now; the separation model, from the cache or R2,
      // only when the first window needs it (below).
      const model = await createModel(async () => {
        stage = 'model-download';
        const bytes = await getModel(report);
        report('initialize');
        stage = 'runtime';
        return bytes;
      }, async () => {
        const bytes = await getModel(report, undefined, { url: SPLEETER_URL, sha256: SPLEETER_SHA256, size: SPLEETER_BYTES });
        report('initialize');
        return bytes;
      });
      stage = 'processing';
      const { output, source, target } = makeOutput(info);
      try {
        await output.start();
        const total = Math.round(info.duration * RATE);
        const windows = Math.ceil(total / STRIDE_SAMPLES);
        let started = performance.now();
        // Windows without music keep their audio as it is; only the others pay
        // for the separation model, which takes nearly all the time. A window is
        // separated when the detector finds music likely (score >= 0; Infinity
        // without a working detector), and after a window the model changed,
        // since music often fades out across windows (tests/website_reference.py
        // mirrors both rules).
        let tail, carry = false, separated = 0, changedWindows = 0, percent = 0, remaining = null;
        // Spleeter for a window the model wiped: its channels, or null when it can't
        // run. If its file can't be fetched, verified or loaded, the rest of the run
        // keeps the model's output, as the tool did before; a failed run is retried
        // once, then only that window keeps the model's output.
        let voiceFailed = false, voiceLoaded = false, voiceWindows = 0;
        const voiceOf = async channels => {
          if (voiceFailed) return null;
          if (!voiceLoaded) {
            // Its download and start, like the model's, are left out of the estimate.
            const loading = performance.now();
            try { await model.loadVoice(); } catch (error) {
              console.error('Musicless audio: Spleeter unavailable', error);
              voiceFailed = true;
            }
            started += performance.now() - loading;
            report('processing', percent, remaining);
            if (voiceFailed) return null;
            voiceLoaded = true;
          }
          const { spec, magnitude } = analyzeVoice(channels[0], channels[1] || channels[0]);
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              const { left, right } = synthesizeVoice(spec, await model.voice(magnitude));
              return channels.length === 1 ? [left] : [left, right];
            } catch (error) { console.error('Musicless audio: Spleeter failed', error); }
          }
          return null;
        };
        report('processing', 0);
        for (let k = 0, start = 0; start < total; k++, start += STRIDE_SAMPLES) {
          let voices = await readWindow(track, info, start);
          // A mono file is separated as identical left and right channels.
          const spectrum = analyze(voices[0], voices[1] || voices[0]);
          const score = await model.score(musicFeatures(spectrum));
          const separate = carry || score >= 0;
          carry = false;
          if (separate) {
            if (!separated++) {
              // The first window to separate loads the model, outside the estimate.
              const loading = performance.now();
              await model.load();
              started += performance.now() - loading;
              stage = 'processing';
              report('processing', percent, remaining);
            }
            const { left, right } = synthesize(await model.run(spectrum));
            let output = info.channels === 1 ? [left] : [left, right];
            if (kept(voices, output) < WIPED_DB) {
              const voice = await voiceOf(voices);
              if (voice && kept(voices, voice) > VOICE_DB) { output = voice; voiceWindows++; }
            }
            if (changed(voices, output)) { changedWindows++; carry = true; }
            voices = output;
          }
          applyFades(voices, k);
          tail = joinWindow(voices, tail);
          await encode(source, voices, start, Math.min(STRIDE_SAMPLES, total - start));
          // The average window so far predicts the rest. Windows without music
          // are much faster, so the estimate follows the share of music so far.
          remaining = (performance.now() - started) / 1000 / (k + 1) * (windows - k - 1);
          percent = Math.min(100, Math.floor((start + STRIDE_SAMPLES) / total * 100));
          report('processing', percent, remaining);
        }
        stage = 'export';
        report('export');
        source.close();
        await output.finalize();
        const buffer = target.buffer;
        // Of the windows, how many the model separated, how many of those it
        // changed (dsp.js changed(): a threshold, not proof that nothing was removed),
        // and how many took Spleeter's output instead.
        postMessage({ type: 'done', buffer, mime: info.format === 'mp3' ? 'audio/mpeg' : 'audio/mp4', windows, separated, changedWindows, voiceWindows }, [buffer]);
      } finally {
        if (output.state !== 'finalized') await output.cancel();
        input.dispose();
        media = undefined;
      }
    }
  } catch (error) {
    console.error('Musicless audio:', stage, error);
    postMessage({ type: 'error', code: error.code || stage });
  } finally { busy = false; }
};
// Cancellation is immediate: the UI terminates this worker (and its decoders,
// encoder workers, fetches, WASM memory), then inspects the file in a fresh one.
