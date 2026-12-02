import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { CACHE_NAME, SPLEETER_URL, MODEL_URL } from '../../landing/audio/config.js';
import { getModel } from '../../landing/audio/model-cache.js';
import { createVoiceFallback, retainedDb } from '../../landing/audio/voice.js';
import { WINDOW_SAMPLES } from '../../landing/audio/grid.js';

const website = new Uint8Array([1, 2, 3]);
const spleeter = new Uint8Array([4, 5, 6]);
const pin = (url, bytes) => ({ url, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
const websitePin = pin(MODEL_URL, website);
const spleeterPin = pin(SPLEETER_URL, spleeter);
const fetchModel = (model = spleeterPin, idleMs) => getModel(() => {}, model, idleMs);

test('both pins survive cache cleanup, and a corrupt entry is fetched again', async t => {
  const old = 'https://files.ieasybooks.com/musicless/models/musicless-old.onnx';
  const stored = new Map([[old, new Response('old')]]);
  globalThis.caches = { open: async name => {
    assert.equal(name, CACHE_NAME);
    return {
      match: async url => stored.get(url)?.clone(),
      keys: async () => [...stored.keys()].map(url => ({ url })),
      put: async (url, response) => { stored.set(url, response); },
      delete: async request => stored.delete(request.url ?? request),
    };
  } };
  t.after(() => { delete globalThis.caches; });
  const fetch = t.mock.method(globalThis, 'fetch', async url => new Response(url === MODEL_URL ? website : spleeter));

  assert.deepEqual(await Promise.all([fetchModel(websitePin), fetchModel()]), [website, spleeter]);
  assert.deepEqual([...stored.keys()].sort(), [MODEL_URL, SPLEETER_URL].sort());
  assert.deepEqual(await Promise.all([fetchModel(websitePin), fetchModel()]), [website, spleeter]);
  assert.equal(fetch.mock.callCount(), 2);

  stored.set(SPLEETER_URL, new Response(new Uint8Array([4, 5, 7])));
  assert.deepEqual(await fetchModel(), spleeter);
  assert.deepEqual(await fetchModel(websitePin), website);
  assert.equal(fetch.mock.callCount(), 3);
  assert.equal(fetch.mock.calls.at(-1).arguments[0], SPLEETER_URL);
});

test('the model download aborts stalled headers and stalled bodies', async t => {
  const stalled = [
    (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([4]));
        signal.addEventListener('abort', () => controller.error(signal.reason));
      },
    })),
  ];
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const implementation of stalled) {
    fetch.mock.mockImplementation(implementation);
    await assert.rejects(fetchModel(spleeterPin, 20),
      error => error.code === 'model-download' && /stalled/.test(error.cause.message));
    assert.ok(fetch.mock.calls.at(-1).arguments[1].signal.aborted);
  }
});

test('the model download rejects an oversized response and failed integrity', async t => {
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const oversized of [
    () => new Response('1234', { headers: { 'Content-Length': '4' } }),
    () => new Response('1234'),
  ]) {
    fetch.mock.mockImplementation(async () => oversized());
    await assert.rejects(fetchModel(), error => error.code === 'model-download' && /size/.test(error.cause.message));
    assert.ok(fetch.mock.calls.at(-1).arguments[1].signal.aborted);
  }
  for (const damaged of [new Uint8Array([4, 5]), new Uint8Array([4, 5, 7])]) {
    fetch.mock.mockImplementation(async () => new Response(damaged));
    await assert.rejects(fetchModel(), { code: 'model-integrity' });
  }
});

test('the fallback loads only when needed and a failed start is shared across windows', async t => {
  t.mock.method(console, 'error', () => {});
  let loads = 0;
  const fallback = createVoiceFallback(async () => { loads++; throw new Error('session could not start'); });
  const input = [new Float32Array([1])];
  const preserved = [new Float32Array([0.5])];
  const wiped = [new Float32Array([0.01])];
  assert.equal(await fallback(input, preserved), preserved);
  assert.equal(loads, 0);
  assert.equal(await fallback(input, wiped), wiped);
  assert.equal(await fallback(input, wiped), wiped);
  assert.equal(loads, 1);
});

test('the fallback retries inference once and keeps the primary when Spleeter retains too little', async t => {
  t.mock.method(console, 'error', () => {});
  const input = [Float32Array.from({ length: WINDOW_SAMPLES }, (_, i) => 0.1 * Math.sin(2 * Math.PI * i / 200))];
  const wiped = [new Float32Array(WINDOW_SAMPLES)];
  let runs = 0;
  const predictions = [null, null, 0.01, null, 1];
  const fallback = createVoiceFallback(async () => ({
    async run(magnitude) {
      const gain = predictions[runs++];
      if (gain === null) throw new Error('inference failed');
      return new Float32Array(magnitude.length).fill(gain);
    },
  }));
  assert.equal(await fallback(input, wiped), wiped);
  assert.equal(runs, 2);
  assert.equal(await fallback(input, wiped), wiped);
  assert.equal(runs, 3);
  const restored = await fallback(input, wiped);
  assert.equal(restored.length, 1);
  assert.ok(retainedDb(input, restored) > -0.1);
  assert.equal(runs, 5);
});

test('the fallback keeps the primary when Spleeter is even quieter', async () => {
  const input = [Float32Array.from({ length: WINDOW_SAMPLES }, (_, i) => Math.sin(2 * Math.PI * i / 200))];
  const primary = [input[0].map(sample => sample * 0.2)];
  const fallback = createVoiceFallback(async () => ({
    async run(magnitude) { return new Float32Array(magnitude.length).fill(0.15); },
  }));
  // The primary retains about -14 dB and triggers the check, but -16.5 dB
  // does not restore any of the level even though it passes the fallback floor.
  assert.equal(await fallback(input, primary), primary);
});
