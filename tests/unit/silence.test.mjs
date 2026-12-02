import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFades, chunkStart, RATE, WINDOW_SAMPLES } from "../../extension/grid.js";
import { findSkip, KEEP_AFTER, KEEP_BEFORE, quietRuns } from "../../extension/silence.js";

// Chunk k's samples: a voice (a 200 Hz tone at -20 dBFS) except in the quiet spans, given in media time.
function voice(k, quiet = []) {
  const samples = new Float32Array(WINDOW_SAMPLES);
  for (let i = 0; i < WINDOW_SAMPLES; i++) {
    const time = chunkStart(k) + i / RATE;
    if (!quiet.some(([from, to]) => from <= time && time < to)) samples[i] = 0.14 * Math.sin((2 * Math.PI * 200 * i) / RATE);
  }
  return samples;
}
const near = (a, b, tolerance = 0.05) => Math.abs(a - b) <= tolerance;

test("quiet runs are found to a frame, and audio before validFrom is not counted", () => {
  const samples = voice(0, [[2, 5]]);
  const runs = quietRuns(samples, samples, 0, 0);
  assert.equal(runs.length, 1);
  assert.ok(near(runs[0][0], 2) && near(runs[0][1], 5), JSON.stringify(runs));
  const silent = new Float32Array(WINDOW_SAMPLES);
  const late = quietRuns(silent, silent, 0, 4);
  assert.ok(near(late[0][0], 4), "from validFrom");
  assert.ok(near(late[0][1], chunkStart(1), 1e-9), "to the next chunk's start");
});

test("residue below the level is quiet; quiet speech above it is not", () => {
  const residue = new Float32Array(WINDOW_SAMPLES).map((_, i) => 0.002 * Math.sin(i)); // about -57 dBFS
  assert.equal(quietRuns(residue, residue, 0, 0).length, 1);
  const soft = new Float32Array(WINDOW_SAMPLES).map((_, i) => 0.01 * Math.sin(i / 7)); // about -43 dBFS
  assert.equal(quietRuns(soft, soft, 0, 0).length, 0);
});

test("varying speech below the absolute threshold keeps its words and its long pause is still found", () => {
  const samples = voice(0, [[4, 8]]).map(sample => 0.02 * sample); // voiced frames at about -54 dBFS
  const runs = quietRuns(samples, samples, 0, 0);
  assert.equal(runs.length, 1);
  assert.ok(near(runs[0][0], 4) && near(runs[0][1], 8), JSON.stringify(runs));
});

test("a long silence is skipped after a moment of it, to just before the voice", () => {
  const runs = new Map([[0, [[2, 9]]]]);
  const quietOf = (k) => runs.get(k);
  assert.equal(findSkip(quietOf, 2 + KEEP_BEFORE / 2, 5, 60), null, "heard first");
  assert.deepEqual(findSkip(quietOf, 2.5, 5, 60), { from: 2, to: 9 - KEEP_AFTER });
  assert.equal(findSkip(quietOf, 1, 5, 60), null, "not in a silence");
});

test("short pauses are kept", () => {
  const quietOf = () => [[2, 4.5]];
  assert.equal(findSkip(quietOf, 2.6, 5, 60), null);
});

test("a silence across chunks is joined, from where it began to where the voice returns", () => {
  const seam = chunkStart(1);
  const runs = new Map([[0, [[seam - 1, seam]]], [1, [[seam, seam + 3]]]]);
  assert.deepEqual(findSkip((k) => runs.get(k), seam + 0.5, 5, 60), { from: seam - 1, to: seam + 3 - KEEP_AFTER });
});

test("a silence past the ready chunks is skipped only to a few seconds before their end", () => {
  const runs = new Map([[0, [[1, chunkStart(1)]]]]);
  const skip = findSkip((k) => runs.get(k), 2, 5, 60);
  assert.ok(near(skip.to, chunkStart(1) - 3, 1e-9), JSON.stringify(skip));
  const short = new Map([[0, [[chunkStart(1) - 4, chunkStart(1)]]]]);
  assert.equal(findSkip((k) => short.get(k), chunkStart(1) - 3.5, 5, 60), null, "too close to the end of what is ready");
});

test("the silence a video ends with is skipped to just before its end, and the zeros past it do not count", () => {
  // A 10 s video: one partial chunk, zeros from 10 s on.
  const samples = voice(0, [[6, 20]]);
  const runs = quietRuns(samples, samples, 0, 0);
  assert.deepEqual(findSkip(() => runs, 6.5, 0, 10), { from: runs[0][0], to: 10 - KEEP_AFTER });
  const short = voice(0, [[8.5, 20]]); // a 1.5 s pause before the end, made long by the zeros
  const pause = quietRuns(short, short, 0, 0);
  assert.equal(findSkip(() => pause, 9, 0, 10), null);
});

test("a voice under a chunk seam is not taken for silence", () => {
  // Quiet speech (about -46 dBFS) crossing the seam between chunks 0 and 1, silence around it.
  const seam = chunkStart(1);
  const make = (k) => {
    const samples = new Float32Array(WINDOW_SAMPLES);
    for (let i = 0; i < WINDOW_SAMPLES; i++) {
      const time = chunkStart(k) + i / RATE;
      if (Math.abs(time - seam) < 0.2) samples[i] = 0.007 * Math.sin((2 * Math.PI * 200 * i) / RATE);
    }
    applyFades([samples], k);
    return samples;
  };
  const a = make(0);
  const b = make(1);
  const runs = new Map([[0, quietRuns(a, a, 0, 0)], [1, quietRuns(b, b, 1, seam)]]);
  assert.ok(runs.get(1)[0][0] > seam, `the seam frame is voice: ${JSON.stringify(runs.get(1)[0])}`);
  const skip = findSkip((k) => runs.get(k), seam - 3, 5, 60);
  assert.ok(!skip || skip.to < seam, "no jump over the voice");
});
