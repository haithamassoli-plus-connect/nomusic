// landing/audio/engine/model.js on a stand-in for ONNX Runtime Web: each
// InferenceSession.create() takes the next factory from globalThis.sessions
// (the detector first, then the separator), and fetch() returns the detector
// file. Also the model download of landing/audio/model-cache.js.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const ort = 'export const env = { wasm: {} };' +
  'export class Tensor { constructor(type, data) { this.data = data; } }' +
  'export const InferenceSession = { create: async (...args) => globalThis.sessions.shift()(...args) };';
registerHooks({
  resolve: (specifier, context, next) => specifier.endsWith('/vendor/ort.wasm.min.mjs')
    ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(ort) }
    : next(specifier, context),
});
const { createModel } = await import('../../landing/audio/engine/model.js');
const { getModel } = await import('../../landing/audio/model-cache.js');

const file = async () => new Uint8Array();
const scores = value => ({ data: new Float32Array(64).fill(value), dims: [1, 64] });
const separator = () => ({ run: async () => ({ y: { data: 'separated' } }) });
const detector = (...outputs) => () => ({
  run: async () => { const y = outputs.shift(); if (y instanceof Error) throw y; return { y }; },
});
globalThis.fetch = async () => new Response(new Uint8Array(1));

test('the detector is dropped for the run once it fails or returns anything but 64 finite scores', async t => {
  t.mock.method(console, 'error', () => {});
  const bad = [new Error('run failed'), scores(NaN), scores(Infinity), { data: new Float32Array(63), dims: [1, 63] },
    { data: new Float32Array(0), dims: [1, 0] }, undefined, {}];
  for (const output of bad) {
    globalThis.sessions = [detector(scores(-2), output, scores(-2)), separator];
    const model = await createModel(file);
    assert.equal(await model.score(), -2, 'a working detector scores the window');
    assert.equal(await model.score(), Infinity, `separate after ${output?.message ?? JSON.stringify(output?.dims)}`);
    assert.equal(await model.score(), Infinity, 'and every later window');
  }
  globalThis.sessions = [async () => { throw new Error('no detector'); }, separator];
  assert.equal(await (await createModel(file)).score(), Infinity, 'a detector that fails to load');
  t.mock.method(globalThis, 'fetch', async () => new Response('Not found', { status: 404 }));
  globalThis.sessions = [detector(scores(-2)), separator];
  assert.equal(await (await createModel(file)).score(), Infinity, 'a detector file that is missing');
});

test('a detector that never finishes loading is dropped after a minute', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  t.mock.method(globalThis, 'fetch', (url, init) => { signal = init.signal; return new Promise(() => {}); });
  globalThis.sessions = [separator];
  const pending = createModel(file);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(60_000);
  assert.equal(await (await pending).score(), Infinity);
  assert.ok(signal.aborted, 'and its fetch is closed');
});

test('a model download that stops sending is aborted with model-download', async t => {
  // Like a browser's fetch, the stand-ins fail when their signal aborts.
  const aborted = (signal, fail) => signal.addEventListener('abort', () => fail(signal.reason));
  const stalls = [
    (url, { signal }) => new Promise((_, reject) => aborted(signal, reject)),
    async (url, { signal }) => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(1024)); aborted(signal, error => controller.error(error)); },
    })),
  ];
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const stall of stalls) {
    fetch.mock.mockImplementation(stall);
    const reports = [];
    await assert.rejects(getModel((...args) => reports.push(args), 20),
      error => error.code === 'model-download' && /stalled/.test(error.cause.message));
    assert.deepEqual(reports[0], ['download', 0]);
  }
});

test('slow headers do not use up the body\'s idle allowance', async t => {
  // Headers at 30 ms and the body 30 ms later, against a 40 ms allowance: the
  // download finishes, and fails only the integrity check of these stand-in bytes.
  const later = ms => new Promise(resolve => setTimeout(resolve, ms));
  // Like a browser's fetch, the stand-in fails when its signal aborts.
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    await later(30);
    signal.throwIfAborted();
    return new Response(new ReadableStream({
      async start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason));
        await later(30);
        if (!signal.aborted) { controller.enqueue(new Uint8Array(1024)); controller.close(); }
      },
    }));
  });
  await assert.rejects(getModel(() => {}, 40), error => error.code === 'model-integrity');
});

test('the separation model is loaded only when a window needs it, and only once', async () => {
  let loads = 0;
  const counted = async () => { loads++; return new Uint8Array(); };
  // A file without music: the detector skips every window.
  globalThis.sessions = [detector(scores(-2), scores(-2), scores(-2)), separator];
  let model = await createModel(counted);
  for (let i = 0; i < 3; i++) assert.equal(await model.score(), -2);
  assert.equal(loads, 0, 'no music, no model');
  assert.equal(globalThis.sessions.length, 1, 'no separation session either');
  // Music from the third window: loaded there, then reused.
  globalThis.sessions = [detector(scores(-2), scores(-2), scores(1), scores(1)), separator];
  model = await createModel(counted);
  assert.equal(await model.score(), -2);
  assert.equal(await model.score(), -2);
  assert.equal(loads, 0);
  assert.equal(await model.score(), 1);
  const [first, second] = await Promise.all([model.load(), model.load()]);
  assert.equal(first, second, 'calls at the same time share one session');
  assert.equal(await model.run(new Float32Array()), 'separated');
  assert.equal(await model.score(), 1);
  assert.equal(await model.run(new Float32Array()), 'separated');
  assert.equal(loads, 1, 'downloaded once');
  assert.equal(globalThis.sessions.length, 0);
});

test('errors of loading or running the separation model are not caught', async () => {
  globalThis.sessions = [detector(scores(1))];
  const download = Object.assign(new Error('model-download'), { code: 'model-download' });
  await assert.rejects((await createModel(async () => { throw download; })).run(new Float32Array()), download);
  globalThis.sessions = [detector(scores(1)), () => ({ run: async () => { throw new Error('separator failed'); } })];
  const model = await createModel(file);
  assert.equal(await model.score(), 1);
  await assert.rejects(model.run(new Float32Array()), /separator failed/);
});

test('Spleeter is loaded only when a window needs it, once, and a failed load stays failed for the run', async () => {
  let loads = 0, created;
  const voiceFile = async () => { loads++; return new Uint8Array(); };
  const spleeter = (file, options) => { created = options; return { run: async ({ x }) => ({ mask: { data: x.data } }) }; };
  globalThis.sessions = [detector(scores(1)), separator, spleeter];
  const model = await createModel(file, voiceFile);
  assert.equal(await model.run(new Float32Array()), 'separated');
  assert.equal(loads, 0, 'the website model alone does not fetch Spleeter');
  const magnitude = new Float32Array([1, 2, 3]);
  const [first, second] = await Promise.all([model.voice(magnitude), model.voice(magnitude)]);
  assert.equal(first, magnitude, 'the mask comes back');
  assert.equal(second, magnitude);
  assert.equal(loads, 1, 'downloaded once');
  assert.deepEqual([created.freeDimensionOverrides, created.executionMode], [{ num_splits: 1 }, 'parallel'], 'created as the extension does');
  const failing = Object.assign(new Error('model-download'), { code: 'model-download' });
  let attempts = 0;
  globalThis.sessions = [detector(scores(1))];
  const broken = await createModel(file, async () => { attempts++; throw failing; });
  await assert.rejects(broken.loadVoice(), failing);
  await assert.rejects(broken.voice(magnitude), failing);
  assert.equal(attempts, 1, 'not downloaded again in the same run');
});

test('caching one model keeps the other pinned model and deletes older ones', async t => {
  const { existsSync } = await import('node:fs');
  const { readFile } = await import('node:fs/promises');
  const path = new URL('../../extension/model/spleeter-2stems.onnx', import.meta.url);
  if (!existsSync(path)) return t.skip('the extension model is not built');
  const { MODEL_URL, SPLEETER_BYTES, SPLEETER_SHA256, SPLEETER_URL } = await import('../../landing/audio/config.js');
  const bytes = await readFile(path);
  const stored = new Map([[MODEL_URL, 1], ['https://files.ieasybooks.com/musicless/models/musicless-old.onnx', 1]]);
  t.after(() => { delete globalThis.caches; });
  globalThis.caches = { open: async () => ({
    match: async url => stored.has(url) ? null : undefined,
    put: async url => { stored.set(url, 1); },
    keys: async () => [...stored.keys()].map(url => ({ url })),
    delete: async request => stored.delete(request.url ?? request),
  }) };
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  const got = await getModel(() => {}, 1000, { url: SPLEETER_URL, sha256: SPLEETER_SHA256, size: SPLEETER_BYTES });
  assert.equal(got.length, SPLEETER_BYTES);
  assert.deepEqual([...stored.keys()].sort(), [MODEL_URL, SPLEETER_URL].sort());
});
