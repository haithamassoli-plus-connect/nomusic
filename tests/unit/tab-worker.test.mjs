// The tab worker (tab-worker.js) on a clock the test moves, with the real
// demuxer fed from the WebM fixture, and stand-ins for WebCodecs, the signal
// processing, the shared model and the content script's port.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { configKey, createDemuxer } from "../../extension/demux.js";
import * as grid from "../../extension/grid.js";
import { flush, load, plain } from "./sandbox.mjs";

const WEBM = 'audio/webm; codecs="opus"';
const opus = new Uint8Array(readFileSync(new URL("./fixtures/opus.webm", import.meta.url)));
const starts = [];
for (let i = 0; i + 4 <= opus.length; i++) {
  if (opus[i] === 0x1f && opus[i + 1] === 0x43 && opus[i + 2] === 0xb6 && opus[i + 3] === 0x75) starts.push(i);
}
const INIT = opus.subarray(0, starts[0]);
const CLUSTERS = starts.map((start, i) => opus.subarray(start, starts[i + 1] ?? opus.length));
const fixtureFrames = createDemuxer(WEBM).push(opus);
const PASS_SECONDS = fixtureFrames.at(-1).time + fixtureFrames.at(-1).duration; // the fixture's length, a little over 3 s

class Port {
  constructor() { this.sent = []; this.onmessage = null; }
  postMessage(message) { this.sent.push(message); }
}

function workerSandbox({ supported = true, configure = null, safari = false } = {}) {
  let now = 0;
  const timers = new Set();
  const decoders = [];
  const resampled = [];
  const rawFrames = [];
  class AudioDecoder {
    // Like the browser's, the answer takes a moment.
    static isConfigSupported = () => new Promise((resolve) => env.setTimeout(() => resolve({ supported }), 10));
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.state = "unconfigured";
      decoders.push(this);
    }
    configure(config) {
      configure?.(config);
      this.config = config;
      this.state = "configured";
    }
    decode(chunk) {
      const frames = Math.round((this.config.sampleRate * chunk.duration) / 1e6);
      this.output({
        sampleRate: this.config.sampleRate, numberOfFrames: frames, numberOfChannels: 2, timestamp: chunk.timestamp,
        copyTo(plane) { plane.fill(0.25); }, close() {},
      });
    }
    flush() { return Promise.resolve(); }
    close() { this.state = "closed"; }
  }
  const env = {
    ...grid, configKey,
    createDemuxer: (mime) => mime === "audio/test" ? {
      reset() {},
      push(bytes) {
        const frames = rawFrames[bytes[0]];
        this.config = frames[0].config;
        return frames;
      },
    } : createDemuxer(mime),
    analyze: () => ({ spec: null, magnitude: new Float32Array(8) }),
    resample: (channels, rate, start, toStart, count) => {
      resampled.push({ rate, start, length: channels[0].length });
      return [new Float32Array(count), new Float32Array(count)];
    },
    synthesize: () => ({ left: new Float32Array(grid.WINDOW_SAMPLES), right: new Float32Array(grid.WINDOW_SAMPLES) }),
    AudioDecoder,
    EncodedAudioChunk: class { constructor(init) { Object.assign(this, init); } },
    AbortController,
    performance: { now: () => now },
    setTimeout: (fn, ms = 0) => { const timer = { fn, at: now + ms }; timers.add(timer); return timer; },
    clearTimeout: (timer) => timers.delete(timer),
    setInterval: (fn, ms) => { const timer = { fn, at: now + ms, every: ms }; timers.add(timer); return timer; },
    clearInterval: (timer) => timers.delete(timer),
    URL,
    self: {},
  };
  Object.assign(env, load("model-client.js", env));
  const workerUrl = `${safari ? "safari-web-extension" : "chrome-extension"}://id/tab-worker.js`;
  load("tab-worker.js", env, { rewrite: (source) => source.replaceAll("import.meta.url", JSON.stringify(workerUrl)) });
  const content = new Port();
  const modelPort = new Port();
  const w = {
    env, content, modelPort, decoders, resampled,
    get now() { return now; },
    start() {
      env.self.onmessage({ data: { type: "port" }, ports: [content, modelPort] });
    },
    fromModel(data) {
      const run = w.runs().find((message) => message.id === data.id);
      if (run) run.answered = true;
      modelPort.onmessage({ data });
    },
    ready() { w.fromModel({ type: "ready", seconds: 1 }); },
    send(data) { content.onmessage({ data }); },
    stream(id) { w.send({ type: "stream", streamId: id }); },
    // Captured audio as capture.js sends it, one entry per message: the fixture
    // over and over from `from` seconds (its clusters and timestamp offsets).
    // `other` makes it different audio at the same times (another audio track).
    feed(id, seconds, { from = 0, bufferId = 2, header = true, other = false } = {}) {
      const entries = header ? [
        { kind: "buffer", bufferId, mime: WEBM },
        { kind: "append", bufferId, bytes: INIT.slice(), offset: 0, segment: "init" },
      ] : [];
      for (let at = from; at < from + seconds; at += PASS_SECONDS) {
        for (const cluster of CLUSTERS) {
          const bytes = cluster.slice();
          if (other) bytes[bytes.length - 1] ^= 0xff; // the last byte of its last frame
          entries.push({ kind: "append", bufferId, bytes, offset: at, segment: "media" });
        }
      }
      for (const entry of entries) w.send({ type: "entries", streamId: id, entries: [entry] });
    },
    want(id, chunks, { playing = true, position = 0, duration = 600, forget = [] } = {}) {
      w.send({ type: "want", streamId: id, chunks, forget, duration, playing, position });
    },
    runs() { return modelPort.sent.filter((message) => message.type === "run"); },
    // Answers the shared model's oldest unanswered run.
    answer(index = 0) {
      const run = w.runs().filter((message) => !message.answered)[index];
      w.fromModel({ type: "result", id: run.id, mask: new Float32Array(8), ms: 1 });
    },
    chunks(id) { return content.sent.filter((message) => message.type === "chunk" && (id === undefined || message.streamId === id)); },
    changed() { return content.sent.filter((message) => message.type === "changed").map((message) => [...message.chunks]); },
    entry(id, entry) { w.send({ type: "entries", streamId: id, entries: [entry] }); },
    held(id) {
      w.send({ type: "stats", streamId: id });
      return content.sent.at(-1);
    },
    // Synthetic demuxer output for precise boundaries, rates and large frames.
    // It enters through the same captured-entry protocol as the real fixtures.
    addRaw(id, frames, config = { codec: "opus", sampleRate: 48000, numberOfChannels: 2 }) {
      for (const frame of frames) frame.config ??= config;
      w.entry(id, { kind: "buffer", bufferId: 9, mime: "audio/test" });
      for (let first = 0; first < frames.length;) {
        let end = first + 1;
        while (end < frames.length && configKey(frames[end].config) === configKey(frames[first].config)) end++;
        const index = rawFrames.push(frames.slice(first, end)) - 1;
        w.entry(id, { kind: "append", bufferId: 9, bytes: new Uint8Array([index]), offset: 0 });
        first = end;
      }
    },
    errors() { return content.sent.filter((message) => message.type === "error"); },
    // Moves the clock, running due timers in order and letting promises settle.
    async advance(ms = 50) {
      const end = now + ms;
      for (;;) {
        await flush();
        const due = [...timers].filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at;
        if (due.every) due.at += due.every;
        else timers.delete(due);
        due.fn();
      }
      now = end;
      await flush();
    },
  };
  return w;
}

test("a shared model that stops answering ends the worker with a fatal error", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  assert.equal(w.runs().length, 1, "the chunk went to the shared model");
  await w.advance(20000);
  assert.ok(w.modelPort.sent.some((message) => message.type === "ping"), "a silent model is asked");
  assert.equal(w.errors().length, 0);
  await w.advance(20000);
  const fatal = w.errors().find((message) => message.fatal);
  assert.ok(fatal, "then given up");
  assert.match(fatal.message, /stopped/);
});

test("a shared model that answers its pings is kept", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  for (let i = 0; i < 12; i++) {
    await w.advance(5000);
    if (w.modelPort.sent.at(-1).type === "ping") w.fromModel({ type: "pong" }); // busy with other tabs' jobs
  }
  assert.equal(w.errors().length, 0);
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 1);
});

test("a model that cannot load ends the worker with a fatal error", async () => {
  const w = workerSandbox();
  w.start();
  w.fromModel({ type: "failed", message: "out of memory" });
  await w.advance();
  const fatal = w.errors().find((message) => message.fatal);
  assert.ok(fatal);
  assert.match(fatal.message, /out of memory/);
});

test("a shared model that cannot start ends the worker with a fatal error at once", async () => {
  const w = workerSandbox();
  w.start();
  w.env.self.onmessage({ data: { type: "shared-model-failed" } }); // what the frame posts
  await w.advance();
  const fatal = w.errors().find((message) => message.fatal);
  assert.ok(fatal);
  assert.match(fatal.message, /could not start/);
});

test("the worker answers the content script's pings", async () => {
  const w = workerSandbox();
  w.start();
  w.send({ type: "ping" });
  assert.equal(w.content.sent.at(-1).type, "pong");
});

test("an error for a stream dropped meanwhile is not sent", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  w.send({ type: "drop", streamId: 1 }); // its session timed out or moved on
  w.fromModel({ type: "error", id: w.runs()[0].id, message: "the old job failed" });
  await w.advance();
  assert.equal(w.errors().length, 0);
});

test("one stream's failure does not stall the others", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  for (const id of [1, 2]) {
    w.stream(id);
    w.feed(id, 15);
    w.want(id, [{ k: 0, from: 0 }]);
  }
  await w.advance();
  assert.equal(w.runs().length, 1);
  w.fromModel({ type: "error", id: w.runs()[0].id, message: "this one failed" });
  await w.advance();
  assert.deepEqual(w.errors().map((message) => message.streamId), [1]);
  assert.equal(w.runs().length, 2, "the other stream's chunk runs");
  w.answer();
  await w.advance();
  assert.deepEqual(w.chunks().map((message) => message.streamId), [2]);
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }]);
  await w.advance();
  assert.equal(w.runs().length, 2, "the failed stream is not tried again");
});

test("the chunk a playing video waits for goes before another video's look-ahead", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1); // has chunk 0 already and asks for the next one
  w.feed(1, 30);
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }], { position: 5 });
  w.stream(2); // waits for the chunk at its playhead
  w.feed(2, 15);
  w.want(2, [{ k: 0, from: 0 }], { position: 0 });
  await w.advance();
  assert.equal(w.runs()[0].priority, 0);
  w.answer();
  await w.advance();
  assert.deepEqual(w.chunks().map((message) => [message.streamId, message.k]), [[2, 0]]);
  assert.equal(w.runs()[1].priority, 1, "then the look-ahead");
});

test("after a seek, the job being made gives way to the chunk now needed", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 60);
  w.want(1, [{ k: 2, from: grid.chunkStart(2) }], { position: 5 });
  await w.advance();
  assert.equal(w.runs().length, 1, "the look-ahead went to the shared model");
  w.want(1, [{ k: 4, from: grid.chunkStart(4) + 1 }], { position: grid.chunkStart(4) + 1 }); // a seek
  await w.advance();
  assert.deepEqual(w.modelPort.sent.filter((message) => message.type === "cancel").map((message) => message.id), [w.runs()[0].id],
    "the model is told to drop it");
  assert.equal(w.runs().length, 2, "the needed chunk goes to the model at once");
  assert.equal(w.runs()[1].priority, 0);
  w.fromModel({ type: "result", id: w.runs()[0].id, mask: new Float32Array(8), ms: 1 }); // it had started: its result comes anyway
  w.answer();
  await w.advance();
  assert.deepEqual(w.chunks(1).map((message) => message.k), [4], "only the needed chunk is sent");
  assert.equal(w.errors().length, 0, "a job given up is no failure");
  w.want(1, [{ k: 2, from: grid.chunkStart(2) }], { position: 5 }); // and back
  await w.advance();
  assert.equal(w.runs().length, 3, "a chunk given up is made when it is wanted again");
});

test("a job still wanted keeps its place unless a more urgent chunk is ready", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 60);
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }, { k: 2, from: grid.chunkStart(2) }], { position: 5 });
  await w.advance();
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }, { k: 2, from: grid.chunkStart(2) }], { position: 6 }); // the same, a little later
  await w.advance();
  assert.equal(w.modelPort.sent.filter((message) => message.type === "cancel").length, 0);
  w.want(1, [{ k: 0, from: 0 }, { k: 1, from: grid.chunkStart(1) }], { position: 0 }); // a seek back: chunk 0 first
  await w.advance();
  assert.equal(w.modelPort.sent.filter((message) => message.type === "cancel").length, 1);
  w.answer(1);
  await w.advance();
  w.answer(1);
  await w.advance();
  assert.deepEqual(w.chunks(1).map((message) => message.k), [0, 1], "chunk 0, then chunk 1 again");
});

test("after a seek, the look-ahead waits until the chunk at the playhead has its audio", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15, { from: grid.chunkStart(2) - 1 }); // audio still kept from before, ahead of the new position
  const at = grid.chunkStart(1) + 3;
  w.want(1, [{ k: 1, from: at - 0.25 }, { k: 2, from: grid.chunkStart(2) }], { position: at });
  await w.advance();
  assert.equal(w.runs().length, 0, "chunk 2 does not go first");
  w.feed(1, 12, { from: at - 1, header: false }); // the player's audio for the new position
  await w.advance();
  assert.equal(w.runs().length, 1);
  w.answer();
  await w.advance();
  assert.deepEqual(w.chunks(1).map((message) => message.k), [1]);
});

test("audio arriving for the chunk at a playhead takes the model from a less urgent job", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(2); // a paused video's chunk
  w.feed(2, 15);
  w.want(2, [{ k: 0, from: 0 }], { playing: false });
  w.stream(1); // a playing video seeked: its audio has not come yet
  w.want(1, [{ k: 0, from: 0 }], { position: 0 });
  await w.advance();
  assert.deepEqual(w.runs().map((message) => message.priority), [10]);
  w.feed(1, 15);
  await w.advance();
  assert.deepEqual(w.modelPort.sent.filter((message) => message.type === "cancel").map((message) => message.id), [w.runs()[0].id]);
  assert.deepEqual(w.runs().map((message) => message.priority), [10, 0], "the needed chunk goes at once");
});

test("seeking onto the chunk being made moves it up in the shared model's queue", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 60);
  const ahead = [{ k: 2, from: grid.chunkStart(2) }, { k: 3, from: grid.chunkStart(3) }];
  w.want(1, ahead, { position: 5 });
  await w.advance();
  assert.equal(w.runs()[0].priority, 2);
  w.want(1, ahead, { position: grid.chunkStart(2) + 1 }); // a seek into it
  await w.advance();
  assert.deepEqual(plain(w.modelPort.sent.filter((message) => message.type === "priority")), [{ type: "priority", id: w.runs()[0].id, priority: 0 }]);
  assert.equal(w.modelPort.sent.filter((message) => message.type === "cancel").length, 0, "kept, not made again");
  assert.equal(w.runs().length, 1);
});

test("quick seeks while the model is busy keep at most two inputs posted to it", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 60);
  for (let i = 0; i < 12; i++) {
    const k = i % 2 ? 2 : 4;
    w.want(1, [{ k, from: grid.chunkStart(k) + 1 }], { position: grid.chunkStart(k) + 1 });
    await w.advance();
  }
  assert.equal(w.runs().length, 2, "one running, one queued; the rest wait in the tab");
  const [first, second] = w.runs();
  w.fromModel({ type: "result", id: first.id, mask: new Float32Array(8), ms: 1 }); // it had started
  await w.advance();
  assert.equal(w.runs().length, 3, "the chunk now needed goes in its place");
  w.fromModel({ type: "error", id: second.id, message: "cancelled" });
  w.answer();
  await w.advance();
  assert.deepEqual(w.chunks(1).map((message) => message.k), [2], "only the last seek's chunk");
  assert.equal(w.errors().length, 0);
});

test("two given-up runs the shared model never answers do not hold the tab while it answers pings", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 90); // through chunk 6, so its run is ready and waits in the tab
  for (const k of [2, 4, 6]) {
    w.want(1, [{ k, from: grid.chunkStart(k) + 1 }], { position: grid.chunkStart(k) + 1 });
    await w.advance();
  }
  assert.equal(w.runs().length, 2, "both slots hold given-up runs; chunk 6's run waits in the tab");
  let pongs = 0;
  for (let i = 0; i < 9; i++) {
    const before = w.modelPort.sent.length;
    await w.advance(5000);
    // Alive: every ping is answered, but the two given-up runs never come back.
    for (const message of w.modelPort.sent.slice(before)) if (message.type === "ping") { w.fromModel({ type: "pong" }); pongs++; }
  }
  assert.ok(pongs > 0, "the model kept answering pings");
  assert.equal(w.runs().length, 2, "and chunk 6's run was never posted");
  const fatal = w.errors().find((message) => message.fatal);
  assert.ok(fatal, "within the silence deadline the connection is given up, so the tab starts a new worker");
  assert.match(fatal.message, /stopped/);
});

test("a real error in a job being given up still fails its video", async () => {
  let broken = true;
  const w = workerSandbox({ configure: () => { if (broken) { broken = false; throw new Error("decoder broke"); } } });
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 60);
  w.want(1, [{ k: 2, from: grid.chunkStart(2) }], { position: 5 });
  await w.advance(1); // checking the decoder config
  w.want(1, [{ k: 4, from: grid.chunkStart(4) + 1 }], { position: grid.chunkStart(4) + 1 }); // a seek: the job gives way
  await w.advance();
  assert.deepEqual(w.errors().map((message) => message.message), ["Separation failed: decoder broke"]);
  assert.equal(w.runs().length, 0, "the failed video stops");
});

test("ahead of the playhead a late start counts as part of the window; at the playhead it is kept", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  const start = grid.chunkStart(1);
  // Audio from 0.1 s into chunk 1's window (as after a seek there), to well past it.
  w.stream(1);
  w.feed(1, 15, { from: start + 0.1 });
  w.want(1, [{ k: 1, from: start }], { position: start - 2 });
  await w.advance();
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1)[0].validFrom, start, "look-ahead: valid from the window start");
  w.stream(2);
  w.feed(2, 15, { from: start + 0.1 });
  w.want(2, [{ k: 1, from: start + 0.05 }], { position: start + 0.3 });
  await w.advance();
  w.answer();
  await w.advance();
  assert.ok(Math.abs(w.chunks(2)[0].validFrom - (start + 0.1)) < 0.002, "at the playhead: from where the audio starts");
});

test("audio appended after the end reopens the stream", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.send({ type: "entries", streamId: 1, entries: [{ kind: "end" }] });
  w.feed(1, 3, { from: 15, header: false }); // the player appends again: not the end after all
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }]);
  await w.advance();
  assert.equal(w.runs().length, 0, "chunk 1 waits for its audio instead of ending in silence at 18 s");
  w.feed(1, 9, { from: 18, header: false });
  await w.advance();
  assert.equal(w.runs().length, 1);
});

// A stream with chunk 0 made from 15 s of audio.
async function madeChunk0() {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 1);
  return w;
}

test("the same audio appended again (after a seek) changes nothing", async () => {
  const w = await madeChunk0();
  w.entry(1, { kind: "abort", bufferId: 2 });
  w.feed(1, 15, { header: false });
  await w.advance();
  assert.deepEqual(w.changed(), []);
  assert.equal(w.runs().length, 1);
});

test("other audio over a made chunk (another audio track) makes it again from the new audio", async () => {
  const w = await madeChunk0();
  w.feed(1, 15, { header: false, other: true });
  await w.advance();
  assert.deepEqual(w.changed(), [[0]]);
  w.want(1, [{ k: 0, from: 0 }]); // the session dropped it and asks again
  await w.advance();
  assert.equal(w.runs().length, 2);
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 2);
});

test("removed audio is not separated again; other audio appended there changes the chunk", async () => {
  const w = await madeChunk0();
  w.entry(1, { kind: "remove", bufferId: 2, start: 0, end: Infinity });
  await w.advance();
  assert.deepEqual(w.changed(), [], "a removal alone changes no chunk (players free memory this way)");
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }], { position: 5 });
  w.feed(1, 9, { from: 15, header: false });
  await w.advance();
  assert.equal(w.runs().length, 1, "nothing left to separate chunk 1 from");
  w.feed(1, 15, { header: false, other: true }); // another track where the removed audio was
  await w.advance();
  assert.deepEqual(w.changed(), [[0]]);
});

test("removed audio appended again unchanged (a player refilling its buffer) changes nothing", async () => {
  const w = await madeChunk0();
  w.entry(1, { kind: "remove", bufferId: 2, start: 2 * PASS_SECONDS, end: Infinity });
  w.feed(1, 9.5, { from: 2 * PASS_SECONDS, header: false });
  await w.advance();
  assert.deepEqual(w.changed(), []);
  assert.equal(w.runs().length, 1, "nothing made again");
});

// A new worker (after a sleep, or a lost engine) told of the chunks the page
// kept: their cut and fingerprint as the earlier worker sent them.
async function laterWorker(kept, { chunks = [], position = 5 } = {}) {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  const have = kept.map(({ k, cut, print }) => ({ k, cut, print }));
  w.send({ type: "want", streamId: 1, chunks, forget: [], have, duration: 600, playing: false, position });
  return w;
}
const checked = (w) => w.content.sent.filter((message) => message.type === "checked").map((message) => [...message.chunks]);

test("chunks kept from an earlier worker are confirmed once the replay shows the same audio", async () => {
  const first = await madeChunk0();
  const w = await laterWorker(first.chunks(1), { chunks: [{ k: 1, from: grid.chunkStart(1) }] });
  w.feed(1, 27); // the capture's copy, replayed to the new worker
  w.send({ type: "replayed", streamId: 1 });
  await w.advance();
  assert.deepEqual(checked(w), [[0]]);
  assert.deepEqual(w.changed(), []);
  assert.equal(w.runs().length, 1, "only the chunk it asked for");
});

test("chunks kept from an earlier worker are made again if their audio changed or is gone", async () => {
  const first = await madeChunk0();
  const other = await laterWorker(first.chunks(1));
  other.feed(1, 27, { other: true }); // another track was put in while no worker watched
  other.send({ type: "replayed", streamId: 1 });
  await other.advance();
  assert.deepEqual(other.changed(), [[0]]);
  assert.deepEqual(checked(other), []);
  const gone = await laterWorker(first.chunks(1));
  gone.feed(1, 9, { from: 15 }); // the old buffer was removed; the new one starts later
  gone.send({ type: "replayed", streamId: 1 });
  await gone.advance();
  assert.deepEqual(gone.changed(), [[0]]);
});

test("a chunk an earlier worker cut short at the stream's end is made again when the stream goes on", async () => {
  const first = workerSandbox();
  first.start();
  first.ready();
  first.stream(1);
  first.feed(1, 15);
  first.entry(1, { kind: "end" });
  first.want(1, [{ k: 1, from: grid.chunkStart(1) }]);
  await first.advance();
  first.answer();
  await first.advance();
  const [made] = first.chunks(1);
  assert.ok(made.cut > 15 && made.cut < 15.2, `cut where the audio ends, ${made.cut}`);
  const w = await laterWorker([made]);
  w.feed(1, 15);
  w.entry(1, { kind: "end" });
  w.send({ type: "replayed", streamId: 1 });
  await w.advance();
  assert.deepEqual(checked(w), [[1]], "the same audio, the same end");
  w.feed(1, 3, { from: 15, header: false }); // not the end after all
  await w.advance();
  assert.deepEqual(w.changed(), [[1]]);
});

test("a chunk cut short at an end the stream went on from while no worker watched is made again", async () => {
  const first = workerSandbox();
  first.start();
  first.ready();
  first.stream(1);
  first.feed(1, 15);
  first.entry(1, { kind: "end" });
  first.want(1, [{ k: 1, from: grid.chunkStart(1) }]);
  await first.advance();
  first.answer();
  await first.advance();
  const [made] = first.chunks(1); // its audio stops at the end, ~15.1 s; silence after
  // Asleep: the player appended more from that end on. The capture's copy, with
  // the same audio up to the old end, replays to the new worker before it checks.
  const w = await laterWorker([made]);
  w.feed(1, 15);
  w.entry(1, { kind: "end" });
  w.feed(1, 12, { from: 5 * PASS_SECONDS, header: false });
  w.send({ type: "replayed", streamId: 1 });
  await w.advance();
  assert.deepEqual(w.changed(), [[1]], "its silence after the old end is wrong now");
  assert.deepEqual(checked(w), []);
});

test("a buffer replayed again to the same worker keeps following its removals", async () => {
  const w = await madeChunk0();
  w.feed(1, 15); // the same copy again (a page asked capture.js for another replay)
  w.entry(1, { kind: "remove", bufferId: 2, start: 0, end: Infinity });
  await w.advance();
  assert.equal(w.held(1).frames, 0, "all of it removed");
});

test("a removed buffer's audio is gone", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.entry(1, { kind: "removeBuffer", bufferId: 2 });
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  assert.equal(w.runs().length, 0);
});

test("a chunk whose audio changes while it is made is not sent, and is made again", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  w.feed(1, 15, { header: false, other: true }); // the player switched tracks meanwhile
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 0, "made from the old audio: dropped");
  assert.equal(w.runs().length, 2, "made again (it is still wanted)");
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 1);
});

test("the last chunk made against an end that was not the end is made again", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.entry(1, { kind: "end" });
  w.want(1, [{ k: 1, from: grid.chunkStart(1) }]);
  await w.advance();
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 1, "made with silence after 15 s");
  w.feed(1, 3, { from: 15, header: false });
  await w.advance();
  assert.deepEqual(w.changed(), [[1]]);
});

test("chunks kept from an earlier worker are watched for changes once confirmed", async () => {
  const first = await madeChunk0();
  const w = await laterWorker(first.chunks(1));
  w.feed(1, 15);
  w.send({ type: "replayed", streamId: 1 });
  await w.advance();
  assert.deepEqual(checked(w), [[0]]);
  w.feed(1, 15, { header: false, other: true });
  await w.advance();
  assert.deepEqual(w.changed(), [[0]]);
});

test("audio appended right after a made chunk does not change it", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  const end = grid.WINDOW_SECONDS - 0.004; // short of the window's end, within the tolerance
  const frames = (from, to, byte) => {
    const list = [];
    for (let t = from; t < to - 1e-9; t += 0.02) list.push(t);
    return list.map((time) => ({ time, duration: Math.min(0.02, to - time), data: new Uint8Array([byte]) }));
  };
  w.want(1, [{ k: 0, from: 0 }]);
  w.addRaw(1, frames(0, end, 1));
  await w.advance();
  w.answer();
  await w.advance();
  assert.equal(w.chunks(1).length, 1);
  w.addRaw(1, frames(end, end + 5, 2));
  await w.advance();
  assert.deepEqual(w.changed(), []);
});

test("audio far behind the playhead and past the byte limit is let go", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.want(1, [], { position: 1100 });
  const frames = (from, count, size) => Array.from({ length: count }, (_, i) => ({ time: from + i * 0.02, duration: 0.02, data: new Uint8Array(size) }));
  w.addRaw(1, frames(100, 50, 100)); // 1000 s behind
  w.addRaw(1, frames(1100, 50, 100));
  await w.advance();
  assert.equal(w.held(1).frames, 50);
  assert.equal(w.held(1).first, 1100);
  w.addRaw(1, frames(1102, 80, 2 ** 20)); // 80 MiB of "frames" right ahead of the playhead
  await w.advance();
  assert.ok(w.held(1).bytes <= 64 * 2 ** 20, `${w.held(1).bytes / 2 ** 20} MiB`);
  assert.equal(w.held(1).first, 1100, "the farthest went first");
});

test("a live stream's audio, sent while the video is still at 0, is kept for the live edge", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.want(1, [], { position: 0, duration: Infinity }); // before the player jumps to the live edge
  w.feed(1, 30, { from: 46790 });
  await w.advance();
  assert.equal(w.held(1).first, 46790);
  const k = grid.chunkIndex(46790);
  w.want(1, [{ k, from: 46790 }], { position: 46790, duration: Infinity });
  await w.advance();
  w.answer();
  await w.advance();
  assert.deepEqual(w.chunks(1).map((message) => message.k), [k], "the chunk at the live edge is made");
});

test("a decoder that fails is closed, and the stream fails", async () => {
  const w = workerSandbox({ configure: () => { throw new Error("configuration rejected"); } });
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  assert.ok(w.decoders.length > 0);
  assert.ok(w.decoders.every((decoder) => decoder.state === "closed"));
  assert.match(w.errors()[0].message, /configuration rejected/);
});

test("nothing is separated with audio this browser cannot decode", async () => {
  const w = workerSandbox({ supported: false });
  w.start();
  w.ready();
  w.stream(1);
  w.feed(1, 15);
  w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  assert.equal(w.runs().length, 0);
  assert.equal(w.content.sent.find((message) => message.type === "unsupported")?.reason, "codec");
});

test("a sample-rate switch inside a window keeps the audio after it", async () => {
  const w = workerSandbox();
  w.start();
  w.ready();
  w.stream(1);
  w.want(1, [{ k: 0, from: 0 }]);
  const frames = (from, to, rate) => {
    const list = [];
    for (let t = from; t < to - 1e-9; t += 0.02) list.push({ time: t, duration: 0.02, data: new Uint8Array([1]), config: { codec: "mp4a.40.2", sampleRate: rate, numberOfChannels: 2 } });
    return list;
  };
  w.addRaw(1, [...frames(0, 6, 48000), ...frames(6, 13, 44100)]);
  await w.advance();
  assert.equal(w.resampled.map((r) => `${r.rate}@${r.start.toFixed(2)}`).join(), "48000@0.00,44100@6.00");
  assert.equal(w.runs().length, 1);
});

test("a late model load cannot restart work after the load deadline", async () => {
  const w = workerSandbox();
  w.start();
  await w.advance(61000);
  assert.equal(w.errors().filter(message => message.fatal).length, 1);
  w.ready();
  w.stream(1); w.feed(1, 15); w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  assert.equal(w.runs().length, 0);
  assert.equal(w.content.sent.filter(message => message.type === "model").length, 0);
});

test("a failed model connection rejects subsequent work and reports failure once", async () => {
  const w = workerSandbox();
  w.start(); w.ready();
  w.env.self.onmessage({ data: { type: "shared-model-failed" } });
  w.env.self.onmessage({ data: { type: "shared-model-failed" } });
  w.stream(1); w.feed(1, 15); w.want(1, [{ k: 0, from: 0 }]);
  await w.advance();
  assert.equal(w.runs().length, 0);
  assert.equal(w.errors().filter(message => message.fatal).length, 1);
  assert.equal(w.content.sent.filter(message => message.type === "model").length, 0);
});

test("in Safari, seeking back more than 3 minutes into still-buffered audio keeps separating while bytes stay capped at 16 MiB", async () => {
  const w = workerSandbox({ safari: true });
  w.start(); w.ready();
  w.stream(1);
  w.feed(1, 250);
  w.want(1, [{ k: 19, from: 225 }], { position: 230 });
  await w.advance();
  w.answer();
  await w.advance();
  w.want(1, [{ k: 2, from: 24 }], { position: 30 });
  await w.advance();
  assert.equal(w.runs().length, 2, "backward seek to 30 s still separates without re-append");
  const frames = (from, count, size) => Array.from({ length: count }, (_, i) => ({ time: from + i * 0.02, duration: 0.02, data: new Uint8Array(size) }));
  w.addRaw(1, frames(300, 24, 2 ** 20)); // 24 MiB of frames ahead of playhead
  await w.advance();
  assert.ok(w.held(1).bytes <= 16 * 2 ** 20, `${w.held(1).bytes / 2 ** 20} MiB`);
});
