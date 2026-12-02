// Session's lifecycle against stand-ins for the video element, Web Audio, the
// capture bus and the engine, on a clock the test moves.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as grid from "../../extension/grid.js";
import * as silence from "../../extension/silence.js";
import { PlaybackIntent } from "../../extension/playback-intent.js";
import { StretchedPlayback as Stretched } from "../../extension/stretch.js";
import { flush, load, plain } from "./sandbox.mjs";

class Video extends EventTarget {
  constructor(props = {}) {
    super();
    Object.assign(this, {
      currentSrc: "blob:a", src: "blob:a", srcObject: null, currentTime: 8, duration: 200, paused: false, ended: false,
      seeking: false, readyState: 4, volume: 1, muted: false, playbackRate: 1, preservesPitch: true, dataset: {},
      buffered: { length: 1, start: () => 0, end: () => 200 }, ad: false,
    }, props);
  }
  closest(selector) {
    return selector === ".ad-showing" && this.ad ? this : null;
  }
  // Like a browser, the events come after the call returns.
  pause() {
    if (this.paused) return;
    this.paused = true;
    queueMicrotask(() => this.dispatchEvent(new Event("pause")));
  }
  play() {
    if (this.paused) {
      this.paused = false;
      queueMicrotask(() => this.dispatchEvent(new Event("play")));
    }
    return Promise.resolve();
  }
}

function sessionSandbox({ video: props, settings = {}, streams = { "blob:a": 1 }, StretchedPlayback = Stretched, safari = false, document = { hidden: false } } = {}) {
  let now = 1000;
  const param = () => ({ value: 1, setTargetAtTime() {}, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} });
  const started = [];
  const makeContext = () => {
    const c = {
      currentTime: 0, state: "running", sampleRate: 48000,
      createBuffer: (channels, length, rate) => {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          duration: length / rate, length, sampleRate: rate, numberOfChannels: channels,
          getChannelData: (channel) => data[channel],
          copyToChannel(source, channel) { if (ArrayBuffer.isView(source)) data[channel].set(source.subarray(0, length)); },
          copyFromChannel(target, channel, from = 0) { target.set(data[channel].subarray(from, from + target.length)); },
        };
      },
      createGain: () => ({ gain: param(), context: c, connect() {}, disconnect() {} }),
      createBufferSource: () => {
        const source = {
          context: c,
          playbackRate: { value: 1 },
          connect(dest) {
            if (dest?.context && dest.context !== c) throw new Error("InvalidAccessError: mismatched AudioContext");
          },
          disconnect() {},
          stop() {},
          start: (when, offset) => started.push({ source, when, offset }),
        };
        return source;
      },
    };
    return c;
  };
  let ctx = makeContext();
  const graph = { ctx, original: { gain: param() }, output: { gain: param() }, element: {} };
  const reloads = [];
  const setOriginalAudible = (g, audible) => {
    if (!g) return;
    g.original.gain.value = audible ? 1 : 0;
    if (safari && g.video) {
      if (!audible) {
        if (g.video.dataset.musiclessUserMuted === undefined) g.video.dataset.musiclessUserMuted = g.video.muted ? "1" : "0";
        g.video.dataset.musiclessNativeSilence = "1";
        g.video.muted = true;
      } else {
        const userMuted = g.video.dataset.musiclessUserMuted === "1";
        delete g.video.dataset.musiclessNativeSilence;
        delete g.video.dataset.musiclessUserMuted;
        g.video.muted = userMuted;
      }
    }
  };
  const env = {
    ...grid, ...silence, PlaybackIntent,
    IN_SAFARI: safari,
    isMuted: (v) => (safari && v.dataset.musiclessUserMuted !== undefined ? v.dataset.musiclessUserMuted === "1" : v.muted),
    setOriginalAudible,
    originalGain: (g) => g?.original.gain.value ?? null,
    releaseRoute: (v) => { if (graph.video === v) setOriginalAudible(graph, true); },
    refreshSafariAudio: () => {
      env.refreshed = (env.refreshed ?? 0) + 1;
      graph.ctx.state = "closed";
      ctx = makeContext();
      graph.ctx = ctx;
      return ctx;
    },
    settings: { autoStart: true, consented: true, ...settings },
    resumeAudio() {},
    routeElement: (v) => {
      env.routed = (env.routed ?? 0) + 1;
      graph.video = v;
      if (safari && graph.ctx.state === "closed") graph.ctx = ctx;
      return graph;
    },
    performance: { now: () => now },
    chrome: { runtime: { id: "test", getManifest: () => ({}), getURL: (file) => file } },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    location: {
      hostname: "www.youtube.com", pathname: "/watch", href: "https://www.youtube.com/watch?v=abc",
      reload: () => reloads.push("reload"), replace: (url) => reloads.push(String(url)),
    },
    URL,
    t: (key) => key, // i18n.js: failure messages by key
    StretchedPlayback,
    document,
  };
  const { settings: preferences, ...globals } = env;
  Object.assign(globals, load("failures.js", { t: env.t }), load("navigation.js", env));
  const { Session } = load("session.js", globals);
  const capture = {
    urls: new Map(Object.entries(streams)),
    subscribed: new Map(),
    watch() {},
    unwatch() {},
    streamFor(url) { return this.urls.get(url) ?? null; },
    subscribe(streamId, session) { this.subscribed.set(streamId, session); },
    unsubscribe(streamId) { this.subscribed.delete(streamId); },
  };
  const engine = {
    sessions: new Map(),
    posts: [],
    model: null,
    ids: 0,
    attach(session) { this.sessions.set(++this.ids, session); return this.ids; },
    detach(streamId) { this.sessions.delete(streamId); },
    post(message) { this.posts.push(message); },
    wants() { return this.posts.filter((message) => message.type === "want"); },
    // A message from the worker, routed like the engine does.
    deliver(message) { this.sessions.get(message.streamId)?.onEngine(message); },
  };
  const video = new Video(props);
  const session = new Session(video, { capture, engine, settings: preferences });
  return {
    session, video, capture, engine, ctx, graph, env, started, reloads,
    advance(ms) { now += ms; },
  };
}

// A separated chunk as the worker sends it.
function chunk(k, validFrom = grid.chunkStart(k)) {
  const samples = { length: grid.WINDOW_SAMPLES }; // only its length is read here
  return { type: "chunk", k, validFrom, cut: Infinity, print: 100 + k, left: samples, right: samples, timing: {} };
}

test("a closed stream for the source still playing holds the video, then fails closed", () => {
  const { session, capture, advance } = sessionSandbox();
  assert.equal(session.attached, true);
  capture.urls.delete("blob:a");
  session.onCaptureClosed(1);
  assert.equal(session.streamId, null);
  assert.equal(session.intent.held, true, "held rather than playing on in silence");
  assert.equal(session.status, "starting");
  advance(2500);
  session.tick();
  assert.equal(session.failure?.reason, "uncaptured");
  assert.equal(session.intent.held, true);
});

test("a stream that reopens under the same URL is attached again", () => {
  const { session, capture, advance } = sessionSandbox();
  capture.urls.delete("blob:a");
  session.onCaptureClosed(1);
  capture.urls.set("blob:a", 7);
  session.checkSource(); // the bus tells every session about a new stream
  assert.equal(session.streamId, 7);
  assert.equal(session.attached, true);
  advance(2500);
  session.tick();
  assert.equal(session.failure, null);
});

test("a stream that closed and reopened under the same URL while the session slept is found again", async () => {
  const { session, video, capture, engine, advance } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  video.pause(); // the user pauses
  await flush();
  session.tick();
  advance(2 * 60 * 1000 + 1000);
  session.tick();
  assert.equal(session.attached, false, "asleep");
  capture.urls.set("blob:a", 7); // stream 1 closed unseen; the player opened 7 under the same URL
  session.checkSource(); // the bus announces it
  video.play();
  await flush();
  assert.equal(session.attached, true);
  session.onCaptureClosed(1); // what capture.js answers to subscribing to the closed stream
  assert.equal(session.streamId, 7);
  assert.equal(session.attached, true);
  assert.equal(capture.subscribed.has(7), true);
  advance(2500);
  session.tick();
  assert.equal(session.failure, null, "not uncaptured");
});

test("a closed stream that is not the session's changes nothing", () => {
  const { session } = sessionSandbox();
  session.onCaptureClosed(99);
  assert.equal(session.streamId, 1);
  assert.equal(session.attached, true);
});

test("a seek inside the chunk still being made asks for it from the new position", () => {
  const { session, video, engine } = sessionSandbox(); // playing at 8 s, chunk 0 not made yet
  assert.equal(engine.wants().at(-1).chunks[0].from, 7.75);
  video.currentTime = 10;
  video.dispatchEvent(new Event("seeking"));
  session.tick();
  const want = engine.wants().at(-1);
  assert.equal(want.chunks[0].k, 0);
  assert.equal(want.chunks[0].from, 9.75);
});

test("a new source gets a fresh hold deadline", () => {
  const { session, video, capture, advance } = sessionSandbox();
  assert.equal(session.intent.held, true, "held for the first chunk");
  advance(29500);
  session.tick();
  capture.urls.set("blob:b", 3);
  video.currentSrc = video.src = "blob:b";
  session.checkSource();
  advance(1000);
  session.tick();
  assert.equal(session.failure, null, "B is not failed for A's wait");
  advance(30000);
  session.tick();
  assert.equal(session.failure?.reason, "slow");
});

test("a changed duration is passed on to the worker", () => {
  const { session, video, engine } = sessionSandbox({ video: { duration: Infinity } });
  const before = engine.wants().length;
  session.tick();
  assert.equal(engine.wants().length, before, "nothing new to ask");
  video.duration = 500;
  session.tick();
  assert.equal(engine.wants().at(-1).duration, 500);
});

test("a lost engine is joined again once, then the session fails closed", () => {
  const { session, engine, capture } = sessionSandbox();
  assert.equal(session.attached, true);
  engine.sessions.clear();
  session.onEngineLost();
  assert.equal(session.attached, true, "attached to a new engine");
  assert.equal(engine.sessions.get(session.workerId), session);
  assert.equal(capture.subscribed.get(1), session, "subscribed again, so the new worker gets the audio");
  assert.equal(session.failure, null);
  engine.sessions.clear();
  session.onEngineLost();
  assert.equal(session.failure?.reason, "engine");
  assert.equal(session.intent.held, true);
});

test("after Retry, a late error or chunk for the earlier attachment does not reach the session", () => {
  const { session, engine, advance } = sessionSandbox();
  const first = session.workerId;
  advance(31000);
  session.tick();
  assert.equal(session.failure?.reason, "slow");
  session.retry();
  assert.equal(session.failure, null);
  assert.notEqual(session.workerId, first, "the same captured stream gets a new worker id");
  engine.deliver({ type: "error", streamId: first, message: "Separation failed: the earlier job" });
  engine.deliver({ ...chunk(0), streamId: first });
  assert.equal(session.failure, null);
  assert.equal(session.chunks.size, 0);
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  assert.equal(session.chunks.size, 1);
});

// A speed change at the playhead.
async function speedUp(sandbox, rate = 1.5) {
  sandbox.video.playbackRate = rate;
  sandbox.video.dispatchEvent(new Event("ratechange"));
  await flush();
}

test("a speed change plays the voice stretched from where playback is, at once and at its own pitch", async () => {
  const sandbox = sessionSandbox({ video: { currentTime: 30 } });
  const { session, engine, started } = sandbox;
  const k = grid.chunkIndex(30);
  engine.deliver({ ...chunk(k), streamId: session.workerId });
  session.tick();
  const before = started.length;
  await speedUp(sandbox);
  const playback = session.sources.get(k);
  assert.ok(playback?.fill, "a stretched playback");
  const after = started.slice(before);
  assert.ok(after.length >= 2, "its first slices are made at once");
  assert.ok(after.every(({ source }) => source.playbackRate.value === 1), "no sped-up, higher-pitched stand-in");
  assert.ok(Math.abs(after[0].when - 0.01) < 1e-9, `from now, ${after[0].when}`);
  // From the playhead: what is left of the chunk, at 1.5x.
  const left = grid.WINDOW_SAMPLES - Math.round((30 + 0.01 * 1.5 - grid.chunkStart(k)) * grid.RATE);
  assert.equal(playback.target, Math.ceil(left / 1.5));
  assert.deepEqual(plain(session.snapshot().stretched), [`${k}:1.5`]);
});

test("stretched audio is made as playback nears it, a little each tick", async () => {
  const time = grid.chunkStart(2) + 0.5; // with most of the chunk to come
  const sandbox = sessionSandbox({ video: { currentTime: time } });
  const { session, engine, ctx } = sandbox;
  const k = grid.chunkIndex(time);
  engine.deliver({ ...chunk(k), streamId: session.workerId });
  session.tick();
  await speedUp(sandbox);
  const playback = session.sources.get(k);
  const made = playback.made;
  session.tick();
  assert.ok(playback.next >= 2.5, `made ahead of the clock, to ${playback.next}`);
  assert.ok(playback.made > made);
  ctx.currentTime = 2;
  session.tick();
  assert.ok(playback.next >= 4.5, `and further as the clock moves, to ${playback.next}`);
  assert.ok(playback.next < 4.5 + 0.38, "but not much further");
});

test("a speed change that cannot be stretched fails closed", async () => {
  class StretchedPlayback {
    constructor() { throw new Error("no stretch"); }
  }
  const sandbox = sessionSandbox({ video: { currentTime: 30 }, StretchedPlayback });
  sandbox.engine.deliver({ ...chunk(grid.chunkIndex(30)), streamId: sandbox.session.workerId });
  sandbox.session.tick();
  await speedUp(sandbox);
  assert.equal(sandbox.session.failure?.reason, "error");
});

test("without pitch correction the chunk plays sped up, as the page's own audio would", async () => {
  const sandbox = sessionSandbox({ video: { currentTime: 30, preservesPitch: false } });
  const { session, engine, started } = sandbox;
  const k = grid.chunkIndex(30);
  engine.deliver({ ...chunk(k), streamId: session.workerId });
  session.tick();
  await speedUp(sandbox);
  assert.equal(session.sources.get(k).fill, undefined);
  assert.equal(started.at(-1).source.playbackRate.value, 1.5);
});

test("a chunk ahead that starts late (made after a seek) is asked for again, and the video holds before it", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 1 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1, grid.chunkStart(1) + 2), streamId: session.workerId }); // made for a playhead 2 s into it
  session.tick();
  assert.equal(session.chunks.has(1), false, "dropped");
  assert.equal(session.sources.has(1), false, "and not scheduled");
  const want = engine.wants().at(-1);
  assert.deepEqual(plain(want.forget), [1]);
  assert.equal(want.chunks[0].k, 1);
  assert.equal(want.chunks[0].from, grid.chunkStart(1));
  video.currentTime = grid.chunkStart(1) - 0.4;
  session.tick();
  assert.equal(session.intent.held, true, "held before the seam until chunk 1 is whole");
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
});

test("a chunk is scheduled from where its audio starts", () => {
  const { session, engine, started } = sessionSandbox({ video: { currentTime: 30 } });
  const k = grid.chunkIndex(30);
  engine.deliver({ ...chunk(k, 30.04), streamId: session.workerId }); // its audio starts 40 ms after the playhead
  session.tick();
  const first = started.at(-1);
  assert.ok(first, "scheduled");
  assert.ok(Math.abs(first.offset - (30.04 - grid.chunkStart(k))) < 1e-6, `from validFrom, offset ${first.offset}`);
  assert.ok(Math.abs(first.when - 0.04) < 1e-6, `at validFrom on the clock, ${first.when}`);
  engine.deliver({ ...chunk(k + 1), streamId: session.workerId });
  session.tick();
  const next = started.at(-1);
  assert.equal(next.offset, 0, "the next chunk from its start");
  assert.ok(Math.abs(next.when - (grid.chunkStart(k + 1) - 30)) < 1e-6);
});

test("chunks whose audio changed are made again, and the video holds instead of playing the old voice", () => {
  const { session, video, engine, started } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
  assert.equal(started.length >= 2, true);
  engine.deliver({ type: "changed", streamId: session.workerId, chunks: [0, 1] });
  assert.equal(session.chunks.size, 0);
  assert.equal(session.intent.held, true);
  assert.equal(video.paused, true);
  const want = engine.wants().at(-1);
  assert.equal(want.chunks.slice(0, 2).map((c) => c.k).join(), "0,1", "asked for again");
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
});

test("the worker is told which chunks the page has, where they were cut and what they were made from", () => {
  const { session, engine } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), cut: 20, streamId: session.workerId });
  session.tick();
  assert.deepEqual(plain(engine.wants().at(-1).have), [{ k: 0, cut: null, print: 100 }, { k: 1, cut: 20, print: 101 }]); // (Infinity as JSON: null)
});

test("chunks kept from an earlier worker play only once the new one has checked them", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 3 } });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  assert.equal(session.intent.held, false);
  engine.sessions.clear();
  session.onEngineLost(); // a new worker, which has not seen the audio yet
  session.onEntries(1, [{ kind: "buffer", bufferId: 2, mime: "audio/webm" }], { missed: false }); // the capture's replay
  assert.deepEqual(engine.posts.slice(-2).map((message) => message.type), ["entries", "replayed"]);
  session.tick();
  assert.equal(session.intent.held, true, "held until they are checked");
  assert.equal(video.paused, true);
  assert.deepEqual(plain(engine.wants().at(-1).have.map((h) => h.k)), [0, 1], "the new worker is told of them");
  engine.deliver({ type: "checked", streamId: session.workerId, chunks: [0] });
  engine.deliver({ type: "changed", streamId: session.workerId, chunks: [1] }); // its audio is not the same
  session.tick();
  assert.equal(session.intent.held, false, "chunk 0 plays");
  assert.equal(session.chunks.has(1), false);
  assert.equal(engine.wants().at(-1).chunks[0].k, 1, "chunk 1 is made again");
});

test("Retry reloads the page for failures only a reload can help, keeping a watch page's position", () => {
  const watch = sessionSandbox({ video: { currentTime: 75.6 } });
  watch.session.fail("uncaptured");
  assert.equal(watch.session.failure.action, "reload", "what the button says");
  watch.session.retry();
  assert.deepEqual(watch.reloads, ["https://www.youtube.com/watch?v=abc&t=75s"]);
  const embed = sessionSandbox();
  embed.env.location.pathname = "/embed/abc";
  embed.session.fail("engine");
  embed.session.retry();
  assert.deepEqual(embed.reloads, ["reload"]);
  const slow = sessionSandbox();
  slow.session.fail("slow");
  assert.equal(slow.session.failure.action, "retry");
  slow.session.retry();
  assert.deepEqual(slow.reloads, [], "other failures try again in place");
  assert.equal(slow.session.failure, null);
});


test("before consent a session shows setup and leaves the video alone", () => {
  const { session, video, engine, capture, env } = sessionSandbox({ settings: { consented: false } });
  assert.equal(session.status, "setup");
  assert.equal(env.routed ?? 0, 0, "its audio is not routed");
  assert.equal(session.attached, false);
  assert.equal(engine.sessions.size, 0);
  assert.equal(capture.subscribed.size, 0);
  assert.equal(session.intent.held, false);
  assert.equal(video.paused, false);
  video.dispatchEvent(new Event("encrypted"));
  session.toggle();
  assert.equal(session.failure, null);
  assert.equal(session.status, "setup");
});

test("consenting starts the session; withdrawing it stops and gives the original back", () => {
  const { session, env, graph } = sessionSandbox({ settings: { consented: false } });
  env.settings.consented = true;
  session.consentChanged();
  assert.equal(session.attached, true);
  assert.equal(graph.original.gain.value, 0);
  assert.equal(session.status, "starting");
  env.settings.consented = false;
  session.consentChanged();
  assert.equal(session.attached, false);
  assert.equal(graph.original.gain.value, 1);
  assert.equal(session.intent.held, false);
  assert.equal(session.status, "setup");
});

test("a stream whose audio went by before consent holds the video and asks for a reload", () => {
  const { session } = sessionSandbox();
  session.onEntries(1, [{ kind: "buffer", bufferId: 2, mime: "audio/webm" }], { missed: true });
  assert.equal(session.failure?.reason, "missed");
  assert.equal(session.failure.message, "failure_missed");
  assert.equal(session.failure.action, "reload", "the dialog's main action reloads the page");
  assert.equal(session.intent.held, true);
});

test("while the browser keeps the sound from playing, the video is held (not failed) until it can", () => {
  for (const state of ["suspended", "interrupted"]) {
    const { session, video, engine, ctx, advance } = sessionSandbox({ video: { currentTime: 3 } });
    engine.deliver({ ...chunk(0), streamId: session.workerId });
    engine.deliver({ ...chunk(1), streamId: session.workerId });
    session.tick();
    assert.equal(session.intent.held, false);
    ctx.state = state; // no click yet, or another app took the audio device
    session.tick();
    assert.equal(session.intent.held, true, state);
    assert.equal(video.paused, true);
    assert.equal(session.status, "blocked");
    advance(40000);
    session.tick();
    assert.equal(session.failure, null, "waiting for a click is not too slow");
    ctx.state = "running";
    session.tick();
    assert.equal(session.intent.held, false);
    assert.equal(session.status, "on");
  }
});

test("if the sound still cannot start shortly after a click, the session fails closed with a way out", () => {
  const blocked = () => {
    const env = sessionSandbox({ video: { currentTime: 3 } });
    env.engine.deliver({ ...chunk(0), streamId: env.session.workerId });
    env.engine.deliver({ ...chunk(1), streamId: env.session.workerId });
    env.ctx.state = "interrupted";
    env.session.tick();
    assert.equal(env.session.status, "blocked");
    env.session.toggle(); // "Click to start the sound"
    return env;
  };
  const stuck = blocked(); // the context does not start
  stuck.advance(2000);
  stuck.session.tick();
  assert.equal(stuck.session.failure, null, "it gets a moment");
  stuck.advance(1500);
  stuck.session.tick();
  assert.equal(stuck.session.failure?.reason, "audio");
  assert.equal(stuck.session.status, "failed");
  assert.equal(stuck.session.failure.action, "reload", "only a new page gets a new audio context");
  assert.equal(stuck.session.intent.held, true, "still silent and paused until the user chooses");
  const started = blocked(); // the click lets it play
  started.ctx.state = "running";
  started.advance(4000);
  started.session.tick();
  assert.equal(started.session.failure, null);
  assert.equal(started.session.status, "on");
});

for (const autoStart of [true, false]) {
  test(`a player override resets to default ${autoStart} for the next video`, () => {
    const { session, video, capture, graph } = sessionSandbox({ settings: { autoStart } });
    assert.equal(session.on, autoStart);
    session.toggle();
    assert.equal(session.on, !autoStart);
    capture.urls.set("blob:b", 3);
    video.currentSrc = video.src = "blob:b";
    session.checkSource();
    assert.equal(session.on, autoStart);
    assert.equal(graph.original.gain.value, autoStart ? 0 : 1);
    if (!autoStart) {
      assert.equal(session.intent.held, false, "the previous video's processing hold is released");
      assert.equal(session.attached, false);
    }
  });

  test(`changing default to ${!autoStart} leaves this video alone and applies to the next`, () => {
    const { session, video, capture, env } = sessionSandbox({ settings: { autoStart } });
    env.settings.autoStart = !autoStart;
    session.tick();
    assert.equal(session.on, autoStart);
    capture.urls.set("blob:b", 3);
    video.currentSrc = video.src = "blob:b";
    session.checkSource();
    assert.equal(session.on, !autoStart);
  });
}

// Chunk k with a voice except in the quiet spans (media time).
// A seek as a browser reports it: seeking, timeupdate (the clock moves), seeked.
function seek(video, time) {
  if (time !== undefined) video.currentTime = time;
  video.seeking = true;
  video.dispatchEvent(new Event("seeking"));
  video.dispatchEvent(new Event("timeupdate"));
  video.seeking = false;
  video.dispatchEvent(new Event("seeked"));
}

function spoken(k, quiet = []) {
  const samples = new Float32Array(grid.WINDOW_SAMPLES);
  for (let i = 0; i < samples.length; i++) {
    const time = grid.chunkStart(k) + i / grid.RATE;
    if (!quiet.some(([from, to]) => from <= time && time < to)) samples[i] = 0.1 * Math.sin(i / 7);
  }
  return { ...chunk(k), left: samples, right: samples };
}

test("with Skip long silences on, a silence the voice is ready after is jumped over, and Undo plays it", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 2.5 }, settings: { skipSilence: true } });
  engine.deliver({ ...spoken(0, [[2, 9]]), streamId: session.workerId });
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  session.tick();
  assert.ok(Math.abs(video.currentTime - (9 - silence.KEEP_AFTER)) < 0.05, `jumped to ${video.currentTime}`);
  assert.equal(session.lastSkip, null, "shown once the seek lands");
  seek(video);
  assert.equal(Math.round(session.lastSkip.to - session.lastSkip.at), 6, "how far it jumped, for the notice");
  const skipped = session.lastSkip;
  seek(video, 30);
  assert.equal(session.lastSkip, null, "a seek elsewhere closes the notice");
  session.lastSkip = skipped;
  video.currentTime = skipped.to;
  session.undoSkip();
  assert.ok(Math.abs(video.currentTime - 2) < 0.05, "back to where it began");
  seek(video);
  video.currentTime = 3;
  session.tick();
  assert.equal(video.currentTime, 3, "and it plays this time");
});

test("cached audio is checked for silence when the setting is enabled during playback", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 2.5 } });
  engine.deliver({ ...spoken(0, [[2, 9]]), streamId: session.workerId });
  assert.equal(session.chunks.get(0).quiet, undefined, "no scan while the option is off");
  assert.equal(video.currentTime, 2.5);
  session.settings.skipSilence = true;
  session.tick();
  assert.ok(session.chunks.get(0).quiet.length, "the cached chunk was scanned");
  assert.ok(Math.abs(video.currentTime - (9 - silence.KEEP_AFTER)) < 0.05, "the same cached chunk can be skipped");
});

test("silences are not skipped with the setting off, in a silence the user seeked to, during an ad, or before the audio is ready", () => {
  const off = sessionSandbox({ video: { currentTime: 2.5 } });
  off.engine.deliver({ ...spoken(0, [[2, 9]]), streamId: off.session.workerId });
  off.session.tick();
  assert.equal(off.video.currentTime, 2.5, "off by default");

  const shorts = sessionSandbox({ video: { currentTime: 2.5 }, settings: { skipSilence: true } });
  shorts.env.location.pathname = "/shorts/abc";
  shorts.engine.deliver({ ...spoken(0, [[2, 9]]), streamId: shorts.session.workerId });
  shorts.session.tick();
  assert.equal(shorts.video.currentTime, 2.5, "not in Shorts");

  const sought = sessionSandbox({ video: { currentTime: 1 }, settings: { skipSilence: true } });
  seek(sought.video, 5);
  sought.engine.deliver({ ...spoken(0, [[2, 9]]), streamId: sought.session.workerId });
  sought.session.tick();
  assert.equal(sought.video.currentTime, 5, "the user went there");

  const ad = sessionSandbox({ video: { currentTime: 2.5, ad: true }, settings: { skipSilence: true } });
  ad.engine.deliver({ ...spoken(0, [[2, 9]]), streamId: ad.session.workerId });
  ad.session.tick();
  assert.equal(ad.video.currentTime, 2.5, "an ad plays as it is");

  const unloaded = sessionSandbox({ video: { currentTime: 2.5, buffered: { length: 1, start: () => 0, end: () => 6 } }, settings: { skipSilence: true } });
  unloaded.engine.deliver({ ...spoken(0, [[2, 9]]), streamId: unloaded.session.workerId });
  unloaded.session.tick();
  assert.equal(unloaded.video.currentTime, 2.5, "the video has not loaded where it would land");
});

test("a seek that replaces a skip is the user's: its silence plays, and no notice shows", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 2.5 }, settings: { skipSilence: true } });
  engine.deliver({ ...spoken(0, [[2, 11]]), streamId: session.workerId });
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  session.tick();
  assert.ok(session.skipping, "on its way");
  video.seeking = true;
  video.dispatchEvent(new Event("seeking")); // ours
  seek(video, 4); // the user scrubbed before it landed
  assert.equal(session.lastSkip, null);
  session.tick();
  assert.equal(video.currentTime, 4, "the user's silence plays");
});

test("a silence the user went to plays to its end, even after its start is forgotten; the next one is skipped", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 1 }, settings: { skipSilence: true } });
  seek(video, 3); // the user went into the silence
  const seam = grid.chunkStart(1);
  engine.deliver({ ...spoken(1, [[seam, seam + 5], [seam + 7, seam + 11]]), streamId: session.workerId });
  engine.deliver({ ...spoken(2), streamId: session.workerId });
  video.currentTime = seam + 1; // chunk 0, where it began, is gone
  session.tick();
  assert.equal(video.currentTime, seam + 1, "still the user's silence");
  video.currentTime = seam + 6; // the voice
  session.tick();
  video.currentTime = seam + 7.5;
  session.tick();
  assert.ok(Math.abs(video.currentTime - (seam + 11 - silence.KEEP_AFTER)) < 0.05, `the next silence is skipped: ${video.currentTime}`);
});

test("a skip waits when it would land just before a chunk that is not ready", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 2.5 }, settings: { skipSilence: true } });
  const seam = grid.chunkStart(1);
  engine.deliver({ ...spoken(0, [[2, seam - 0.05]]), streamId: session.workerId }); // chunk 1 not made yet
  session.tick();
  assert.equal(video.currentTime, 2.5, "no jump into a hold");
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  session.tick();
  assert.ok(video.currentTime > seam - 1, `then it jumps: ${video.currentTime}`);
});

test("a user's seek that lands near where a skip was going still counts as the user's", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 2.5 }, settings: { skipSilence: true } });
  engine.deliver({ ...spoken(0, [[2, 9]]), streamId: session.workerId });
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  session.tick();
  video.seeking = true;
  video.dispatchEvent(new Event("seeking")); // ours
  seek(video, video.currentTime - 0.2); // the user's, replacing it
  assert.equal(session.lastSkip, null, "no notice for a skip that did not land");
});

test("a user's silence protects only itself: a short word between two pauses ends it, even between ticks", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 1 }, settings: { skipSilence: true } });
  engine.deliver({ ...spoken(0, [[2, 6], [6.1, 11]]), streamId: session.workerId }); // a 100 ms word at 6 s
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  seek(video, 3);
  session.tick();
  assert.equal(video.currentTime, 3, "the user's pause plays");
  video.currentTime = 6.6; // the next tick is already past the word
  session.tick();
  assert.ok(Math.abs(video.currentTime - (11 - silence.KEEP_AFTER)) < 0.05, `the next pause is skipped: ${video.currentTime}`);
});

test("a skip waits until the video has a few seconds loaded where it lands", () => {
  const { session, video, engine } = sessionSandbox({
    video: { currentTime: 2.5, buffered: { length: 1, start: () => 0, end: () => 8.7 } }, settings: { skipSilence: true },
  });
  engine.deliver({ ...spoken(0, [[2, 9]]), streamId: session.workerId });
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  session.tick();
  assert.equal(video.currentTime, 2.5, "8.6 s is loaded, but only just");
});

test("a seek to where the video already was (Firefox's routing) does not stop a skip", () => {
  const { session, video, engine } = sessionSandbox({ video: { currentTime: 2.5 }, settings: { skipSilence: true } });
  seek(video, 2.5);
  engine.deliver({ ...spoken(0, [[2, 9]]), streamId: session.workerId });
  engine.deliver({ ...spoken(1), streamId: session.workerId });
  session.tick();
  assert.ok(video.currentTime > 8, `skipped: ${video.currentTime}`);
});

test("in Safari, logical user mute drives output gain and hidden paused tabs release the engine quickly", async () => {
  const doc = { hidden: true };
  const { session, video, graph, engine, advance } = sessionSandbox({
    safari: true,
    document: doc,
    video: { currentTime: 3, muted: true, volume: 0.75, dataset: { musiclessUserMuted: "0" } },
  });
  assert.equal(graph.output.gain.value, 0.75, "native muted does not mute separated output when logical user is unmuted");
  assert.equal(session.attached, true);
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  session.tick();
  video.pause();
  await flush();
  session.tick();
  advance(6000);
  session.tick();
  assert.equal(session.attached, false, "hidden paused Safari tab sleeps after 5 s");
});

test("in Safari, a frozen AudioContext clock refreshes at 1x and 0.5x without false positives, and fails closed past the retry cap", () => {
  for (const rate of [1, 0.5]) {
    const { session, video, graph, engine, env, advance } = sessionSandbox({
      safari: true,
      video: { currentTime: 3, playbackRate: rate, muted: false, volume: 1 },
    });
    engine.deliver({ ...chunk(0), streamId: session.workerId });
    engine.deliver({ ...chunk(1), streamId: session.workerId });
    session.tick();
    assert.equal(session.sources.size > 0, true);

    // Rapid ticks within a single audio buffer must NOT falsely refresh.
    for (let i = 0; i < 4; i++) {
      advance(10);
      video.currentTime += 0.01 * rate;
      session.tick();
    }
    assert.equal(env.refreshed ?? 0, 0, `no false refresh on rapid ticks (${rate}x)`);

    // Sustained 1 s with AudioContext.currentTime stuck at 0 while video plays
    // (including intervening drift resyncs) refreshes the context.
    for (let i = 0; i < 4; i++) {
      advance(250);
      video.currentTime += 0.25 * rate;
      session.tick();
    }
    assert.equal(env.refreshed, 1, `refreshed frozen Safari AudioContext at ${rate}x`);
    assert.equal(session.anchor.context, graph.ctx, "anchor re-created on the fresh context");

    // If recreated contexts remain frozen, refresh at most MAX_CTX_REFRESHES then fail closed.
    for (let i = 0; i < 12 && !session.failure; i++) {
      advance(250);
      video.currentTime += 0.25 * rate;
      session.tick();
    }
    assert.equal(env.refreshed, 2, `capped Safari AudioContext refreshes at ${rate}x`);
    assert.equal(session.failure?.reason, "audio", `failed closed after persistent frozen clock at ${rate}x`);
  }
});

test("in Safari, a chunk arriving right after AudioContext replacement re-anchors instead of scheduling on the old clock", () => {
  const { session, graph, engine, env, started } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  session.tick();
  graph.ctx.currentTime = 120;
  session.resync();
  assert.equal(session.anchor.ctx, 120);

  // Simulate gesture-triggered refresh between ticks: new ctx starts at 0.
  env.refreshSafariAudio();
  started.length = 0;
  engine.deliver({ ...chunk(1), streamId: session.workerId });
  assert.equal(session.anchor.context, graph.ctx, "re-anchored to fresh context");
  assert.equal(session.anchor.ctx, 0);
  assert.ok(started.every((s) => s.when < 20), "chunks scheduled on the new clock, not minutes ahead");
});

test("in Safari, tick re-asserts native silence if a page script removes the attribute", () => {
  const { session, video } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  assert.equal(video.dataset.musiclessNativeSilence, "1");
  assert.equal(video.muted, true);
  delete video.dataset.musiclessNativeSilence;
  video.muted = false;
  session.tick();
  assert.equal(video.dataset.musiclessNativeSilence, "1");
  assert.equal(video.muted, true);
});

test("in Safari, a context swap after the last source ended clears the stale bus and schedules cleanly", () => {
  const { session, graph, engine, env } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  session.tick();
  assert.equal(session.sources.size, 1);
  // Last source ends naturally, leaving sources empty while this.bus is still set.
  for (const source of session.sources.values()) source.onended();
  assert.equal(session.sources.size, 0);
  assert.notEqual(session.bus, null);

  env.refreshSafariAudio();
  session.resync();
  assert.equal(session.bus.context, graph.ctx, "re-created bus on the fresh AudioContext");
});

test("in Safari, a session whose video missed refresh rebinds its closed AudioContext on the next tick", () => {
  const { session, graph, engine, env } = sessionSandbox({
    safari: true,
    video: { currentTime: 3, muted: false, volume: 1 },
  });
  engine.deliver({ ...chunk(0), streamId: session.workerId });
  session.tick();
  const staleCtx = graph.ctx;
  const freshCtx = env.refreshSafariAudio();
  // Simulate a video that was transiently detached during refreshSafariAudio(),
  // so its graph still holds the closed context until tick() calls routeElement().
  graph.ctx = staleCtx;
  session.tick();
  assert.equal(session.graph.ctx, freshCtx, "rebound closed context via routeElement()");
  assert.notEqual(session.status, "blocked");
});

test("in Safari, a hidden audio-interrupted tab detaches without calling play() and survives a >30 s sleep on wake", async () => {
  for (const viaWake of [false, true]) {
    const doc = { hidden: true };
    let playCalls = 0;
    const { session, video, graph, engine, advance } = sessionSandbox({
      safari: true,
      document: doc,
      video: { currentTime: 3, muted: false, volume: 1 },
    });
    const origPlay = video.play.bind(video);
    video.play = () => { playCalls++; return origPlay(); };

    engine.deliver({ ...chunk(0), streamId: session.workerId });
    session.tick();
    await flush();
    assert.equal(session.attached, true);
    assert.equal(session.intent.held, false, "playing normally before interruption");
    playCalls = 0;

    // Safari interrupts the AudioContext while the tab is hidden -> Musicless holds the video.
    graph.ctx.state = "interrupted";
    session.tick();
    await flush();
    assert.equal(session.intent.held, true);
    assert.equal(video.paused, true);
    assert.equal(session.status, "blocked");

    // After HIDDEN_SLEEP_MS (5 s), the session detaches its engine while keeping the hold.
    advance(6000);
    session.tick();
    assert.equal(session.attached, false, "released engine on hidden interrupted tab");
    assert.equal(session.asleep, true);
    assert.equal(session.intent.held, true, "kept playback hold while dormant");
    assert.equal(session.intent.wantsPlay, true, "preserved user play intent");

    // Sleeping past HOLD_LIMIT_MS (60 s > 30 s) must NOT call play() while dormant.
    advance(60000);
    session.tick();
    await flush();
    assert.equal(session.attached, false);
    assert.equal(playCalls, 0, "did not resume video while dormant");

    // Returning with a running AudioContext reattaches with a fresh hold deadline
    // (no immediate "slow" failure) and resumes once the worker confirms cached chunks.
    doc.hidden = false;
    graph.ctx.state = "running";
    if (viaWake) session.wake();
    else session.tick();
    assert.equal(session.attached, true, `re-attached on return (viaWake=${viaWake})`);
    assert.equal(session.asleep, false);
    assert.equal(session.failure, null, `fresh hold deadline prevents immediate slow failure (viaWake=${viaWake})`);

    engine.deliver({ type: "checked", streamId: session.workerId, chunks: [0] });
    await flush();
    assert.equal(session.intent.held, false, `resumed playback once chunks confirmed (viaWake=${viaWake})`);
    assert.equal(session.status, "on");
  }
});
