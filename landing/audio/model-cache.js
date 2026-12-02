import { CACHE_NAME, SPLEETER_MODEL, WEBSITE_MODEL } from './config.js';

const pinned = new Set([WEBSITE_MODEL.url, SPLEETER_MODEL.url]);

async function verifyModel(bytes, { sha256, size }) {
  if (bytes.byteLength !== size) return false;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('') === sha256;
}

async function downloadModel(report, { url, size }, idleMs) {
  const controller = new AbortController();
  let timer;
  const resetIdle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('Model download stalled')), idleMs);
  };
  try {
    resetIdle();
    const response = await fetch(url, { credentials: 'omit', signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    resetIdle(); // The body gets its own allowance once the headers arrive.
    if (Number(response.headers.get('content-length')) > size) throw new Error('Unexpected model size');
    // Content-Length may be compressed. Bound the actual bytes by the model pin.
    const bytes = new Uint8Array(size);
    let received = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      resetIdle();
      if (received + value.byteLength > size) throw new Error('Unexpected model size');
      bytes.set(value, received);
      received += value.byteLength;
      report('download', Math.min(99, Math.floor(received / size * 100)));
    }
    return bytes.subarray(0, received);
  } catch (error) {
    const cause = controller.signal.reason ?? error;
    controller.abort();
    throw Object.assign(new Error('model-download', { cause }), { code: 'model-download' });
  } finally {
    clearTimeout(timer);
  }
}

// Cache eviction and private browsing are normal. Storage failures must never
// prevent a run, and writing either model must keep the other current pin.
export async function getModel(report, model = WEBSITE_MODEL, idleMs = 60_000) {
  const { url } = model;
  let cache;
  try {
    cache = await caches.open(CACHE_NAME);
    const saved = await cache.match(url);
    if (saved) {
      report('cached');
      try {
        const bytes = new Uint8Array(await saved.arrayBuffer());
        if (await verifyModel(bytes, model)) return bytes;
      } catch { /* Read failures can be recovered by fetching a fresh copy. */ }
      await cache.delete(url);
    }
  } catch { /* CacheStorage may be unavailable. */ }

  report('download', 0);
  const bytes = await downloadModel(report, model, idleMs);
  report('verify');
  if (!await verifyModel(bytes, model)) throw Object.assign(new Error('model-integrity'), { code: 'model-integrity' });
  try {
    // Make space for the new model before attempting to store it.
    for (const request of await cache?.keys() ?? []) if (!pinned.has(request.url)) await cache.delete(request);
  } catch { /* Cache cleanup is best effort. */ }
  try {
    await cache?.put(url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } }));
  } catch { /* The verified bytes are ready to use even if storage is full. */ }
  return bytes;
}
