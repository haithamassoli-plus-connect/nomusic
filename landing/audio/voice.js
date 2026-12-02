// Both models use the same window grid. Spleeter uses its own STFT and input gain.
import { analyze, synthesize } from '../../extension/dsp.js';

const WIPED_DB = -12;
const VOICE_DB = -18;

// Compare energy across the channels that will be exported.
export function retainedDb(input, output) {
  let before = 0, after = 0;
  for (let c = 0; c < input.length; c++) {
    for (let i = 0; i < input[c].length; i++) {
      before += input[c][i] * input[c][i];
      after += output[c][i] * output[c][i];
    }
  }
  return 10 * Math.log10((after + 1e-20) / (before + 1e-20));
}

export function createVoiceFallback(load) {
  let session;
  return async (input, primary) => {
    // Low retention can also mean the window contained only music.
    const primaryDb = retainedDb(input, primary);
    if (!(primaryDb < WIPED_DB)) return primary;
    session ??= load().catch(error => {
      console.error('Musicless audio: Spleeter unavailable', error);
      return null;
    });
    const voice = await session;
    if (!voice) return primary;

    try {
      const { spec, magnitude } = analyze(input[0], input[1] || input[0]);
      const mask = await voice.run(magnitude).catch(() => voice.run(magnitude));
      const { left, right } = synthesize(spec, mask);
      const fallback = input.length === 1 ? [left] : [left, right];
      if (retainedDb(input, fallback) > Math.max(VOICE_DB, primaryDb)) return fallback;
    } catch (error) {
      console.error('Musicless audio: Spleeter failed', error);
    }
    return primary;
  };
}
