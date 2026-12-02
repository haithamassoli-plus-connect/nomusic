// Test-only hooks added to a disposable extension copy, never the shipped tree.
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// What the page-world capture keeps, for the tests (the release has no way to
// read it). `media` counts kept audio other than format headers.
const CAPTURE_DEBUG = `window.__musiclessCaptureDebug = () => [...streams].map(([id, s]) => ({ id, url: s.url,
  buffers: [...s.buffers.values()], bytes: s.bytes, stored: s.log.length, subscribed: s.subscribed, dropped: !!s.dropped,
  missed: !!s.missed, media: s.log.reduce((sum, e) => sum + (e.kind === "append" && !e.header ? e.bytes.length : 0), 0), consented }));\n`;

// The test copy's requests for state and recordings (main.js). The recorder
// taps each routed session's audio; the release has neither.
const mainDebug = (benchmark) => `
// (test copy) state, sessions and recordings on request
${benchmark ? 'import { observeBenchmark, benchmarkRequest } from "./benchmark-observer.js";' : ""}
const startSourceForTests = Session.prototype.startSource;
Session.prototype.startSource = function () {
  ${benchmark ? "const observation = observeBenchmark(this);" : ""}
  startSourceForTests.call(this);
  if (!this.graph || this.recorder) return;
  import("./recorder.js").then(({ Recorder }) => {
    if (!this.recorder && !this.disposed) this.recorder = new Recorder(this.graph.ctx, this.graph.element, this.graph.output, this.video${benchmark ? ", observation.onOutput" : ""});
  });
};
${benchmark ? `
const addChunkForTests = Session.prototype.addChunk;
if (addChunkForTests) Session.prototype.addChunk = function (message) {
  observeBenchmark(this).recordWindow(message);
  return addChunkForTests.call(this, message);
};
` : ""}
window.addEventListener("message", (event) => {
  if (event.source !== window || event.data?.musicless !== "debug") return;
  const sessions = [...controllers.values()].map((controller) => controller.session);
  const session = sessions.find((s) => s.attached) ?? sessions.find((s) => s.on) ?? sessions[0];
  let reply = null;
  if (event.data.type === "dump") reply = session?.recorder?.dump(event.data.seconds ?? 20) ?? null;
  else if (event.data.type === "state") reply = session ? session.snapshot() : null;
  else if (event.data.type === "sessions") reply = sessions.map((s) => s.snapshot());
  ${benchmark ? 'else if (event.data.type === "benchmark") reply = benchmarkRequest(session, event.data);' : ""}
  window.postMessage({ musicless: "debug-reply", id: event.data.id, reply }, "*");
});
`;

// In Firefox, everything a copy sends to the speakers passes one gain per
// AudioContext, which the page can reach (window.__musiclessOutlets) even
// after Firefox has stopped that copy: the tests listen for a stopped copy's
// sound. Chrome's graph stays as it is.
const AUDIO_DEBUG = `
// (test copy) Firefox: one gain per context before the speakers, reachable from the page
const outletsForTests = new WeakMap();
function outletForTests(ctx) {
  if (!IN_FIREFOX) return ctx.destination;
  let outlet = outletsForTests.get(ctx);
  if (!outlet) {
    outlet = ctx.createGain();
    outlet.connect(ctx.destination);
    outletsForTests.set(ctx, outlet);
    const page = window.wrappedJSObject;
    page.__musiclessOutlets ??= cloneInto([], window);
    page.__musiclessOutlets.push(outlet);
  }
  return outlet;
}
`;

// Which model instance serves a frame, and how many tab workers it serves:
// the browser tests check that every tab shares one model.
const MODEL_DEBUG = `
// (test copy) this model's identity and the tab workers it serves
const modelForTests = { id: Math.random().toString(36).slice(2), clients: 0 };
const connectForTests = self.onconnect;
self.onconnect = (event) => {
  connectForTests(event);
  const serveClient = event.ports[0].onmessage;
  event.ports[0].onmessage = (message) => {
    if (message.data?.type === "client") modelForTests.clients++;
    if (message.data?.type === "test-model") event.ports[0].postMessage(modelForTests);
    else serveClient(message);
  };
};
`;

export function instrumentExtension(dir, { benchmark = false } = {}) {
  const files = ["recorder.js", "recorder-tap.js"];
  if (benchmark) files.push("benchmark-observer.js");
  for (const file of files) cpSync(new URL(`./${file}`, import.meta.url), join(dir, file));
  const model = readFileSync(join(dir, "model-worker.js"), "utf8");
  if (!/^self\.onconnect = \(event\) => \{$/m.test(model)) throw new Error("model-worker.js no longer sets `self.onconnect`: update the harness");
  writeFileSync(join(dir, "model-worker.js"), model + MODEL_DEBUG);
  const capture = readFileSync(join(dir, "capture.js"), "utf8");
  const inspected = capture.replace(/^( *const streams = new Map\(\);.*\n)/m, `$1${CAPTURE_DEBUG}`)
    .replace(/^( *function trim\(stream, limit\) \{\n)/m, "$1    stream.dropped = true; // (test copy) older audio was let go\n");
  if (!inspected.includes(CAPTURE_DEBUG) || !inspected.includes("(test copy)")) {
    throw new Error("capture.js no longer declares `const streams = new Map();` or `function trim(stream, limit) {`: update the harness");
  }
  writeFileSync(join(dir, "capture.js"), inspected);
  const audio = readFileSync(join(dir, "audio.js"), "utf8");
  const routing = audio.match(/^export function routeElement\(video\) \{\n[\s\S]*?\n\}\n/m)?.[0];
  if (!routing?.includes("ctx.destination")) throw new Error("audio.js no longer routes to `ctx.destination` in routeElement: update the harness");
  writeFileSync(join(dir, "audio.js"), audio.replace(routing, routing.replaceAll("ctx.destination", "outletForTests(ctx)")) + AUDIO_DEBUG);
  const main = readFileSync(join(dir, "main.js"), "utf8");
  if (!/^import \{[^}]*\bSession\b[^}]*\} from "\.\/session\.js";$/m.test(main) || !main.includes("const controllers = new Map();")) {
    throw new Error("main.js no longer imports Session or declares `const controllers = new Map();`: update the harness");
  }
  writeFileSync(join(dir, "main.js"), main + mainDebug(benchmark));
}
