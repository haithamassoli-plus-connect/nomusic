// The shared model's queue (model.js) with a stand-in for ONNX Runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { load } from "./sandbox.mjs";

const settle = () => new Promise((resolve) => setTimeout(resolve, 5)); // the queue lets messages in first

test("a waiting job runs at the priority it was moved to", async () => {
  const order = [];
  const finish = [];
  const ort = {
    env: { wasm: {} },
    InferenceSession: { create: async () => ({ run: ({ x }) => { order.push(x.data.id); return new Promise((resolve) => finish.push(() => resolve({ mask: { data: [] } }))); } }) },
    Tensor: class { constructor(type, data) { this.data = data; } },
  };
  const { createModel } = load("model.js", { ort, URL, performance, setTimeout, MessageChannel, BINS: 1, FRAMES: 1 },
    { rewrite: (source) => source.replaceAll("import.meta.url", '"file:///x/"') });
  const model = createModel();
  const signals = [1, 2, 3].map(() => new AbortController().signal);
  const runs = [[1, 0], [2, 3], [3, 4]].map(([id, priority], i) => model.run({ id }, priority, signals[i]));
  await settle();
  assert.deepEqual(order, [1]);
  model.prioritize(signals[2], 0); // its video seeked onto it
  finish.shift()();
  await settle();
  assert.deepEqual(order, [1, 3]);
  finish.shift()();
  await settle();
  finish.shift()();
  await Promise.all(runs);
  assert.deepEqual(order, [1, 3, 2]);
});
