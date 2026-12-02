// Pair two built website versions on the same input files, in Chrome.
// Run each build with landing/serve.mjs, then pass their /en/#files URLs.
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import puppeteer from 'puppeteer-core';
import { chromePath } from '../tools/chrome.mjs';

const [base, candidate, ...files] = process.argv.slice(2);
const rounds = Number(process.env.BENCH_ROUNDS ?? 2);
const warm = process.env.BENCH_WARM !== '0';
if (!base || !candidate || !files.length || !files.every(file => existsSync(file)) ||
    !Number.isSafeInteger(rounds) || rounds < 1) {
  console.error('Usage: node tests/landing-benchmark.mjs BASE_URL CANDIDATE_URL FILE [FILE...]');
  process.exit(2);
}
const targets = { base: new URL(base).href, candidate: new URL(candidate).href };
const browser = await puppeteer.launch({ executablePath: chromePath(), headless: true });

function observeWorkers() {
  const NativeWorker = globalThis.Worker;
  globalThis.landingBenchmark = [];
  globalThis.Worker = class extends NativeWorker {
    constructor(url, options) {
      const source = `
        const fetchInput = self.fetch;
        self.fetch = async (input, init) => {
          const response = await fetchInput(input, init);
          const url = new URL(input instanceof Request ? input.url : input, ${JSON.stringify(String(url))});
          if (url.pathname.endsWith('.onnx')) {
            const bytes = response.headers.get('content-length');
            self.postMessage({ type: 'benchmark-fetch', file: url.pathname.split('/').at(-1),
              status: response.status, declaredBytes: bytes === null ? null : Number(bytes) });
          }
          return response;
        };
        await import(${JSON.stringify(String(url))});`;
      const blob = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      super(blob, options);
      this.addEventListener('message', ({ data }) => {
        if (data.type === 'capability') URL.revokeObjectURL(blob);
        if (data.type === 'done' || data.type === 'progress' || data.type === 'benchmark-fetch' || data.type === 'error') {
          // Omit the exported audio's ArrayBuffer. Only measurements go in the report.
          const { buffer, ...entry } = data;
          globalThis.landingBenchmark.push({ ...entry, ms: performance.now() });
        }
      });
    }
    postMessage(data, ...args) {
      if (data.type === 'run') globalThis.landingBenchmark.push({ type: 'run', ms: performance.now() });
      super.postMessage(data, ...args);
    }
  };
}

async function attempt(context, url, file) {
  const page = await context.newPage();
  try {
    await page.evaluateOnNewDocument(observeWorkers);
    await page.goto(url);
    await (await page.waitForSelector('#audio-file')).uploadFile(resolve(file));
    await page.waitForFunction(() => ['ready', 'error', 'unsupported'].includes(document.querySelector('#audio-workspace').dataset.state));
    const state = await page.$eval('#audio-workspace', node => node.dataset.state);
    if (state !== 'ready') throw new Error('File selection ended in state ' + state);
    await page.click('[data-action=run]');
    await page.waitForFunction(() => ['done', 'error'].includes(document.querySelector('#audio-workspace').dataset.state), { timeout: 180000 });
    const events = await page.evaluate(() => globalThis.landingBenchmark);
    const started = events.find(event => event.type === 'run');
    const first = events.find(event => event.type === 'progress' && event.phase === 'processing' && event.percent > 0);
    const done = events.find(event => event.type === 'done');
    const error = events.find(event => event.type === 'error');
    return {
      ok: Boolean(started && done),
      ...(error && { error: error.code }),
      firstOutputMs: first && started ? Math.round(first.ms - started.ms) : null,
      doneMs: done && started ? Math.round(done.ms - started.ms) : null,
      windows: done?.windows ?? null,
      separated: done?.separated ?? null,
      changedWindows: done?.changedWindows ?? null,
      fallbackWindows: done?.voiceWindows ?? null,
      modelRequests: events.filter(event => event.type === 'benchmark-fetch')
        .map(({ file, status, declaredBytes }) => ({ file, status, declaredBytes })),
    };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    await page.close();
  }
}

try {
  for (let round = 0; round < rounds; round++) {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      // A separate context per arm and file isolates CacheStorage between arms.
      const order = (round + index) % 2 ? ['candidate', 'base'] : ['base', 'candidate'];
      for (const arm of order) {
        const context = await browser.createBrowserContext();
        try {
          for (const cache of warm ? ['cold', 'warm'] : ['cold']) {
            const result = await attempt(context, targets[arm], file);
            console.log(JSON.stringify({ round: round + 1, file: basename(file), arm, cache, ...result }));
            if (!result.ok) process.exitCode = 1;
          }
        } finally {
          await context.close();
        }
      }
    }
  }
} finally {
  await browser.close();
}
