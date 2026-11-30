// Spleeter's signal processing around the network, matching the reference
// Python pipeline (torch.stft/istft, n_fft 4096, hop 1024, periodic Hann,
// reflect padding): resampling to 44.1 kHz, the magnitude spectrogram the
// model reads, and the masked inverse STFT that produces the vocals.

import { BINS, FRAMES, HOP, INPUT_RMS, MAX_INPUT_GAIN, N_FFT, RATE, WINDOW_SAMPLES } from "./grid.js";

const HALF = N_FFT / 2;
const hann = new Float64Array(N_FFT).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT));

export class FFT {
  constructor(n) {
    if (!(Number.isInteger(n) && n >= 4 && 4 ** Math.round(Math.log2(n) / 2) === n)) throw new Error(`FFT size ${n} is not a power of 4`); // run() pairs the radix-2 stages
    this.n = n;
    this.cos = new Float64Array(n / 2).map((_, k) => Math.cos((2 * Math.PI * k) / n));
    this.sin = new Float64Array(n / 2).map((_, k) => Math.sin((2 * Math.PI * k) / n));
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
  }

  // In-place complex FFT; inverse is unscaled. The radix-2 stages are done two
  // at a time (blocks of `size`, then of 2 * size), which halves the passes
  // over the arrays; n must be a power of 4.
  run(re, im, inverse) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sign = inverse ? -1 : 1;
    for (let size = 2; size < n; size <<= 2) {
      const half = size >> 1;
      const step = n / size;
      for (let j = 0; j < half; j++) {
        const c1 = cos[j * step];
        const s1 = sign * sin[j * step];
        const c2 = cos[(j * step) >> 1];
        const s2 = sign * sin[(j * step) >> 1];
        // The second stage's other pair turns a quarter further: w2 times -i (or i).
        const c3 = -sign * s2;
        const s3 = sign * c2;
        for (let a = j; a < n; a += 2 * size) {
          const b = a + half;
          const c = a + size;
          const d = c + half;
          let tr = re[b] * c1 + im[b] * s1;
          let ti = im[b] * c1 - re[b] * s1;
          const ar = re[a] + tr, ai = im[a] + ti;
          const br = re[a] - tr, bi = im[a] - ti;
          tr = re[d] * c1 + im[d] * s1;
          ti = im[d] * c1 - re[d] * s1;
          const cr = re[c] + tr, ci = im[c] + ti;
          const dr = re[c] - tr, di = im[c] - ti;
          tr = cr * c2 + ci * s2;
          ti = ci * c2 - cr * s2;
          re[a] = ar + tr; im[a] = ai + ti;
          re[c] = ar - tr; im[c] = ai - ti;
          tr = dr * c3 + di * s3;
          ti = di * c3 - dr * s3;
          re[b] = br + tr; im[b] = bi + ti;
          re[d] = br - tr; im[d] = bi - ti;
        }
      }
    }
  }
}

const fft = new FFT(N_FFT);

const reflect = (i, n) => (i < 0 ? -i : i >= n ? 2 * (n - 1) - i : i);

// The network's masks depend on how loud its input is, so every window is shown
// to it at the same level; the mask still applies to the window as it is.
export function inputGain(left, right) {
  let sum = 0;
  for (let i = 0; i < left.length; i++) sum += left[i] * left[i] + right[i] * right[i];
  const rms = Math.sqrt(sum / (2 * left.length)) + 1e-9;
  return Math.min(MAX_INPUT_GAIN, Math.max(1 / MAX_INPUT_GAIN, INPUT_RMS / rms));
}

// STFT of a stereo window. Returns the complex spectra of bins < BINS for all
// FRAMES + 1 frames, and the model input |X| * inputGain shaped (2, 1, FRAMES, BINS).
export function analyze(left, right) {
  const gain = inputGain(left, right);
  const frames = FRAMES + 1;
  const spec = new Float32Array(2 * 2 * frames * BINS); // [channel][re/im][frame][bin]
  const magnitude = new Float32Array(2 * FRAMES * BINS);
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  const plane = frames * BINS;
  for (let f = 0; f < frames; f++) {
    const origin = f * HOP - HALF;
    for (let i = 0; i < N_FFT; i++) {
      const at = reflect(origin + i, WINDOW_SAMPLES);
      re[i] = left[at] * hann[i];
      im[i] = right[at] * hann[i];
    }
    fft.run(re, im, false);
    // Two real channels packed into one complex FFT: split them by symmetry.
    for (let k = 0; k < BINS; k++) {
      const m = (N_FFT - k) % N_FFT;
      const lr = 0.5 * (re[k] + re[m]);
      const li = 0.5 * (im[k] - im[m]);
      const rr = 0.5 * (im[k] + im[m]);
      const ri = -0.5 * (re[k] - re[m]);
      const at = f * BINS + k;
      spec[at] = lr;
      spec[plane + at] = li;
      spec[2 * plane + at] = rr;
      spec[3 * plane + at] = ri;
      if (f < FRAMES) {
        magnitude[at] = Math.sqrt(lr * lr + li * li) * gain;
        magnitude[FRAMES * BINS + at] = Math.sqrt(rr * rr + ri * ri) * gain;
      }
    }
  }
  return { spec, magnitude };
}

// Overlap-add normalization: one over the sum of the squared windows at each
// sample, and the synthesis window with the inverse FFT's 1 / N_FFT folded in.
const inverseWeight = new Float64Array(WINDOW_SAMPLES);
for (let f = 0; f <= FRAMES; f++) {
  for (let i = 0; i < N_FFT; i++) {
    const at = f * HOP - HALF + i;
    if (at >= 0 && at < WINDOW_SAMPLES) inverseWeight[at] += hann[i] * hann[i];
  }
}
for (let i = 0; i < WINDOW_SAMPLES; i++) inverseWeight[i] = inverseWeight[i] > 1e-11 ? 1 / inverseWeight[i] : 1;
const synthesisWindow = hann.map((w) => w / N_FFT);

// Apply the vocal mask (2, 1, FRAMES, BINS) and inverse-STFT back to audio.
// Returns the whole window for each channel.
export function synthesize(spec, mask) {
  const frames = FRAMES + 1;
  const plane = frames * BINS;
  const left = new Float32Array(WINDOW_SAMPLES);
  const right = new Float32Array(WINDOW_SAMPLES);
  const re = new Float64Array(N_FFT);
  const im = new Float64Array(N_FFT);
  for (let f = 0; f < frames; f++) {
    // Only the bins below BINS and their mirrors are set: clear the rest of the last frame's result.
    re.fill(0, BINS, N_FFT - BINS + 1);
    im.fill(0, BINS, N_FFT - BINS + 1);
    const maskFrame = Math.min(f, FRAMES - 1);
    for (let k = 0; k < BINS; k++) {
      const at = f * BINS + k;
      const ml = mask[maskFrame * BINS + k];
      const mr = mask[FRAMES * BINS + maskFrame * BINS + k];
      const lr = spec[at] * ml;
      const li = spec[plane + at] * ml;
      const rr = spec[2 * plane + at] * mr;
      const ri = spec[3 * plane + at] * mr;
      // W = L + iR, and its mirror bin carries conj(L) + i conj(R).
      re[k] = lr - ri;
      im[k] = li + rr;
      if (k > 0) {
        re[N_FFT - k] = lr + ri;
        im[N_FFT - k] = rr - li;
      }
    }
    fft.run(re, im, true);
    const origin = f * HOP - HALF;
    for (let i = Math.max(0, -origin); i < Math.min(N_FFT, WINDOW_SAMPLES - origin); i++) {
      const w = synthesisWindow[i];
      left[origin + i] += re[i] * w;
      right[origin + i] += im[i] * w;
    }
  }
  for (let i = 0; i < WINDOW_SAMPLES; i++) {
    left[i] *= inverseWeight[i];
    right[i] *= inverseWeight[i];
  }
  return { left, right };
}

// Windowed-sinc resampler: reads `channels` (sampled at `fromRate`, first
// sample at time `fromStart`) at `count` instants starting at `toStart`
// spaced 1 / RATE apart. Out-of-range input reads as silence.
const TAPS = 16;
const PHASES = 512;
const kernels = new Map();

function kernelFor(fromRate) {
  if (kernels.has(fromRate)) return kernels.get(fromRate);
  const cutoff = Math.min(1, RATE / fromRate) * 0.97;
  const table = new Float32Array((PHASES + 1) * 2 * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    const frac = p / PHASES;
    let sum = 0;
    for (let j = 0; j < 2 * TAPS; j++) {
      const x = j - TAPS + 1 - frac;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * cutoff * x) / (Math.PI * cutoff * x);
      const window = Math.abs(x) >= TAPS ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / TAPS);
      table[p * 2 * TAPS + j] = cutoff * sinc * window;
      sum += cutoff * sinc * window;
    }
    for (let j = 0; j < 2 * TAPS; j++) table[p * 2 * TAPS + j] /= sum;
  }
  kernels.set(fromRate, table);
  return table;
}

export function resample(channels, fromRate, fromStart, toStart, count) {
  const table = kernelFor(fromRate);
  const out = channels.map(() => new Float32Array(count));
  const length = channels[0].length;
  for (let n = 0; n < count; n++) {
    const position = (toStart + n / RATE - fromStart) * fromRate;
    const base = Math.floor(position);
    const phase = Math.round((position - base) * PHASES);
    const kernel = phase * 2 * TAPS;
    const first = base - TAPS + 1;
    const from = Math.max(0, -first);
    const to = Math.min(2 * TAPS, length - first);
    for (let c = 0; c < channels.length; c++) {
      const input = channels[c];
      let sum = 0;
      for (let j = from; j < to; j++) sum += input[first + j] * table[kernel + j];
      out[c][n] = sum;
    }
  }
  return out;
}
