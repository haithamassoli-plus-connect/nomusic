import { CACHE_NAME, MODEL_BYTES, MODEL_SHA256, MODEL_URL, SPLEETER_URL } from './config.js';

export const WEBSITE_MODEL = { url: MODEL_URL, sha256: MODEL_SHA256, size: MODEL_BYTES };

export async function verifyModel(bytes, sha256 = MODEL_SHA256) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === sha256;
}

// Only called when the first window of a run needs the model. Cache eviction and private
// browsing are normal: storage failures must never prevent a run. A download
// that sends nothing for idleMs (like the detector's timeout in engine/model.js)
// is aborted, so the run fails with Retry instead of waiting forever.
// model: { url, sha256, size } of a pinned model file (config.js), the website model by default.
export async function getModel(report, idleMs = 60_000, { url, sha256, size } = WEBSITE_MODEL) {
  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
    const saved = await cache.match(url);
    if (saved) {
      report('cached');
      const bytes = new Uint8Array(await saved.arrayBuffer());
      if (await verifyModel(bytes, sha256)) return bytes;
      await cache.delete(url);
    }
  } catch { /* CacheStorage may be disabled or full. */ }

  report('download', 0);
  let bytes;
  const controller = new AbortController();
  let timer;
  const wait = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('Model download stalled')), idleMs);
  };
  try {
    wait();
    const response = await fetch(url, { credentials: 'omit', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    wait(); // the body gets its own idle allowance once the headers are in
    // Bound the download even if the CDN sends a bad response. Content-Length
    // may be a compressed size, so progress counts against the known size.
    if (Number(response.headers.get('content-length')) > size) throw new Error('Unexpected model size');
    const chunks = [];
    let received = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      wait();
      received += value.byteLength;
      if (received > size) {
        await reader.cancel();
        throw new Error('Unexpected model size');
      }
      chunks.push(value);
      report('download', Math.min(99, Math.floor(received / size * 100)));
    }
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  } catch (cause) {
    throw Object.assign(new Error('model-download', { cause }), { code: 'model-download' });
  } finally {
    clearTimeout(timer);
  }
  report('verify');
  if (!await verifyModel(bytes, sha256)) throw Object.assign(new Error('model-integrity'), { code: 'model-integrity' });
  try {
    await cache?.put(url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
    // Free the space of earlier models (each has its own URL), keeping the ones still pinned.
    for (const request of await cache?.keys() ?? []) if (![MODEL_URL, SPLEETER_URL].includes(request.url)) await cache.delete(request);
  } catch { /* Best effort; the verified bytes are ready to use. */ }
  return bytes;
}
