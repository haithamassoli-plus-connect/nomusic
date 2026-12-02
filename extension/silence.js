// Silence in the separated voice: what the user hears with Musicless on. A
// stretch of music with no voice becomes silence too, so skipping it skips an
// intro or an interlude the same way as a pause in the talk.
//
// Each chunk used by the skip check is measured once, in frames of
// OVERLAP_SAMPLES (46 ms; a chunk's own span is a whole number of them).
// A frame is quiet when
// its loudness is below SILENCE_DB. Quiet runs are kept per chunk in media
// time; findSkip joins them across neighbouring chunks.

import { chunkIndex, chunkStart, OVERLAP_SAMPLES, RATE, STRIDE_SAMPLES } from "./grid.js";

// ponytail: one fixed level for every video. Below the voice of quiet speech,
// above what is left of loud music (about 43 dB under it). A level relative to
// each video's speech is the upgrade if quiet recordings get skipped.
export const SILENCE_DB = -50;
export const SILENCE_MIN = 3; // seconds of silence before any of it is skipped
export const KEEP_BEFORE = 0.4; // seconds of the silence heard before a skip
export const KEEP_AFTER = 0.4; // and left before the voice comes back
const LEVEL = (10 ** (SILENCE_DB / 20)) ** 2;
const FRAME = OVERLAP_SAMPLES;

// Quiet runs [from, to] in media time in chunk k's own span (from its start,
// or from validFrom, to the next chunk's start). Audio before validFrom was
// not captured and is not counted. Past the media's end the chunk is zeros:
// quiet here, and cut at the media's end by findSkip. A chunk after the first
// fades in over its first frame (grid.js): that frame is measured as it was
// before the fade, so a voice under the seam is not taken for silence.
export function quietRuns(left, right, k, validFrom) {
  const start = chunkStart(k);
  const first = Math.max(0, Math.ceil(((validFrom - start) * RATE) / FRAME));
  const frames = Math.min(STRIDE_SAMPLES, left.length) / FRAME;
  const runs = [];
  let from = -1;
  for (let f = first; f <= frames; f++) {
    let quiet = false;
    if (f < frames) {
      let sum = 0;
      let count = 0;
      for (let i = f * FRAME, end = i + FRAME; i < end; i++) {
        const rise = k > 0 && f === 0 ? (i + 0.5) / FRAME : 1;
        if (rise < 0.1) continue; // too faded to tell
        sum += (left[i] * left[i] + right[i] * right[i]) / (rise * rise);
        count += 2;
      }
      quiet = sum / count < LEVEL;
    }
    if (quiet && from < 0) from = f;
    else if (!quiet && from >= 0) {
      runs.push([start + (from * FRAME) / RATE, start + (f * FRAME) / RATE]);
      from = -1;
    }
  }
  return runs;
}

// The silence at media time `time` joined across chunks, { from, to, known },
// or null when the playhead is not in one. `quietOf(k)` gives chunk k's runs,
// or undefined if it is not ready; `last` is the media's last chunk and `end`
// its duration. `known` is false when the silence goes past the ready chunks.
export function silenceAt(quietOf, time, last, end) {
  let k = chunkIndex(time);
  const run = quietOf(k)?.find(([from, to]) => from <= time && time < to);
  if (!run) return null;
  let [from, to] = run;
  for (let j = k; from <= chunkStart(j) + 1e-6 && j > 0; j--) {
    const before = quietOf(j - 1)?.at(-1);
    if (!before || before[1] < chunkStart(j) - 1e-6) break;
    from = before[0];
  }
  let known = true;
  while (to >= chunkStart(k + 1) - 1e-6 && k < last) {
    const next = quietOf(k + 1);
    if (!next) {
      known = false;
      break;
    }
    if (!next.length || next[0][0] > chunkStart(k + 1) + 1e-6) break;
    to = next[0][1];
    k++;
  }
  return { from, to: Math.min(to, end), known };
}

// The skip to make at `time`, or null. The silence must have been heard for
// KEEP_BEFORE, be SILENCE_MIN long, and end where the voice is known to come
// back (or the media ends). A silence that goes past the chunks ready so far is
// skipped up to a few seconds before their end, so playback lands on audio
// that is ready.
export function findSkip(quietOf, time, last, end) {
  const silence = silenceAt(quietOf, time, last, end);
  if (!silence) return null;
  const { from, to, known } = silence;
  const target = known ? to - KEEP_AFTER : to - 3;
  if (time < from + KEEP_BEFORE || (known && to - from < SILENCE_MIN) || target - time < 1) return null;
  return { from, to: target };
}
