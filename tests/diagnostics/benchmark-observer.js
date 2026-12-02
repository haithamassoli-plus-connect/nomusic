// Runs only in the benchmark copy. All event times are on the content script's
// monotonic clock so browser automation round trips do not enter the measurements.
const probes = new WeakMap();
const SIGNAL = 0.001; // -60 dBFS on the recorder's mono mix
const SEEK_FADE_MS = 40; // exclude the outgoing source's stop fade
const RESUME_ADVANCE = 0.08; // media seconds, above clock quantization
let clickAt = null;

document.addEventListener("click", (event) => {
  if (event.isTrusted && event.target.closest?.(".musicless-btn")) clickAt ??= performance.now();
}, true);

class BenchmarkObservation {
  constructor(session) {
    this.session = session;
    this.video = session.video;
    this.origin = clickAt;
    this.startup = { position: this.video.currentTime, firstProcessedAudioMs: null };
    this.seeks = [];
    this.holds = [];
    this.windows = [];
    this.windowCount = typeof session.addChunk === "function" ? 0 : null;

    const intent = session.intent;
    for (const method of ["hold", "release"]) {
      const original = intent[method];
      intent[method] = (...args) => {
        const held = intent.held;
        const result = original.apply(intent, args);
        if (intent.held && !held) this.holds.push({ startMs: this.elapsed(), endMs: null });
        if (!intent.held && held && this.holds.length) this.holds.at(-1).endMs = this.elapsed();
        return result;
      };
    }
    this.video.addEventListener("seeked", () => {
      const seek = this.seeks.at(-1);
      if (seek && seek.seekedMs === null) {
        seek.seekedMs = this.elapsed() - seek.startMs;
        seek.landedAt = this.video.currentTime;
      }
    });
    // Some seeks briefly advance the video before a processing hold. Count
    // resume only once the clock is moving with processed audio again.
    this.timer = setInterval(() => {
      const seek = this.seeks.at(-1);
      if (this.session.disposed) clearInterval(this.timer);
      if (seek?.audioPosition != null && seek.playbackResumeMs === null &&
          !intent.held && !this.video.paused && !this.video.seeking &&
          this.video.currentTime >= seek.audioPosition + RESUME_ADVANCE) {
        seek.playbackResumeMs = this.elapsed() - seek.startMs;
      }
    }, 20);
  }

  elapsed() {
    return performance.now() - this.origin;
  }

  seek(target) {
    this.seeks.push({
      target, from: this.video.currentTime, startMs: this.elapsed(), seekedMs: null,
      landedAt: null, playbackResumeMs: null, firstProcessedAudioMs: null, audioPosition: null,
    });
    this.video.currentTime = target;
  }

  onOutput = (ctx, time, samples) => {
    const seek = this.seeks.at(-1);
    const phase = seek ?? this.startup;
    if (this.origin === null || phase.firstProcessedAudioMs !== null || this.video.paused || this.video.seeking ||
        (seek && seek.seekedMs === null)) return;
    // Map the worklet's first sample in the block to the page clock. This
    // estimates render time at the graph, including neither speaker latency
    // nor the later diagnostic poll.
    const blockMs = this.elapsed() + (time - ctx.currentTime) * 1000;
    const startMs = seek?.startMs ?? 0;
    const earliest = seek ? startMs + Math.max(SEEK_FADE_MS, seek.seekedMs) : 0;
    const sampleMs = 1000 / ctx.sampleRate;
    const first = Math.max(0, Math.ceil((earliest - blockMs) / sampleMs));
    for (let i = first; i < samples.length; i++) {
      if (Math.abs(samples[i]) >= SIGNAL) {
        phase.firstProcessedAudioMs = blockMs + i * sampleMs - startMs;
        if (seek) seek.audioPosition = this.video.currentTime;
        return;
      }
    }
  };

  recordWindow({ k, timing }) {
    this.windowCount++;
    if (timing && Object.keys(timing).length) this.windows.push({ k, atMs: this.elapsed(), timing });
  }

  snapshot(details) {
    const { currentTime, error, ended } = this.video;
    const { status, failure } = this.session;
    const elapsedMs = this.elapsed();
    const observation = { startup: this.startup, seeks: this.seeks, elapsedMs, currentTime, status, failure, ended,
      mediaError: error ? { code: error.code, message: error.message } : null };
    if (!details) return observation;
    return {
      ...observation,
      holds: this.holds.map(({ startMs, endMs }) => ({ startMs, endMs, durationMs: (endMs ?? elapsedMs) - startMs })),
      windowCount: this.windowCount,
      windowTimings: this.windows.length ? this.windows : null,
    };
  }
}

export function observeBenchmark(session) {
  if (!probes.has(session)) probes.set(session, new BenchmarkObservation(session));
  return probes.get(session);
}

export function benchmarkRequest(session, { seekTo, details }) {
  const probe = probes.get(session);
  if (!probe || probe.origin === null) return null;
  if (seekTo !== undefined) probe.seek(seekTo);
  return probe.snapshot(details);
}
