import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { Report, Unavailable, debugRequest, firstAvailable } from "../harness.mjs";

function page() {
  const listeners = new Set(), timers = new Set(), messages = [];
  const window = {
    addEventListener: (type, fn) => listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    postMessage: (message) => messages.push(message),
  };
  const frame = { evaluate: (fn, args) => vm.runInNewContext(`(${fn}) (args)`, {
    args, window,
    setTimeout: (fn) => { timers.add(fn); return fn; }, clearTimeout: (fn) => timers.delete(fn),
  }) };
  return { frame, listeners, timers, messages };
}

for (const answered of [true, false]) {
  test(`a diagnostic request releases its listener and timer after ${answered ? "a reply" : "timing out"}`, async () => {
    const p = page();
    const result = debugRequest(p.frame, "state");
    if (answered) {
      const id = p.messages[0].id;
      for (const listener of p.listeners) listener({ data: { musicless: "debug-reply", id, reply: "ready" } });
    } else {
      for (const timeout of [...p.timers]) timeout();
    }
    assert.equal(await result, answered ? "ready" : undefined);
    assert.equal(p.listeners.size, 0);
    assert.equal(p.timers.size, 0);
  });
}

test("a report counts any result but a pass as a failure, a skip as neither, and a retried step once", () => {
  const report = new Report("unit");
  const log = console.log;
  console.log = () => {};
  try {
    report.record("passes", 1, {});
    for (const result of [null, undefined, 0]) report.record(`fails with ${result}`, result, { ok: true });
    report.skip("cannot run here", "no such thing");
    report.record("interrupted", false, { retried: true });
  } finally {
    console.log = log;
  }
  assert.deepEqual(report.summary(), { failed: true, text: "1/4 passed, 1 skipped" });
  assert.ok(report.rows.slice(1, 4).every((row) => row.ok === false), "details cannot pass a failure off");
});

test("firstAvailable passes over unavailable candidates and timeouts, in order", async () => {
  const tried = [];
  const timeout = Object.assign(new Error("Waiting failed: 10000ms exceeded"), { name: "TimeoutError" });
  const result = await firstAvailable(["detached", "slow", "plays", "unused"], async (candidate, index) => {
    tried.push([candidate, index]);
    if (candidate === "detached") throw new Unavailable("left the page");
    if (candidate === "slow") throw timeout;
    return `${candidate} at ${index}`;
  });
  assert.equal(result, "plays at 2");
  assert.deepEqual(tried, [["detached", 0], ["slow", 1], ["plays", 2]]);
});

test("firstAvailable names every reason when no candidate is available", async () => {
  await assert.rejects(
    firstAvailable(["a", "b"], async (candidate) => { throw new Unavailable(`${candidate} has no box`); }),
    (error) => error instanceof Unavailable && error.message === "a: a has no box; b: b has no box",
  );
  await assert.rejects(firstAvailable([], async () => "never"), { name: "Unavailable", message: "no candidates" });
});

test("firstAvailable stops at an unexpected error instead of trying the next candidate", async () => {
  const tried = [];
  const bug = new TypeError("button is null");
  await assert.rejects(firstAvailable(["broken", "fine"], async (candidate) => {
    tried.push(candidate);
    if (candidate === "broken") throw bug;
    return candidate;
  }), (error) => error === bug);
  assert.deepEqual(tried, ["broken"]);
});
