// Network time and masks of candidate models on the extension's own runtime:
// the bundled ONNX Runtime Web (WebAssembly, one thread) with model.js's
// session options, in Node.
//
//   node bench.mjs time INPUT.f32 MODEL...      interleaved CPU ms per run (rounds x runs per model)
//   node bench.mjs memory MODEL                 the WebAssembly memory after two runs (one model per process)
//   node bench.mjs masks INPUT.f32 OUTDIR MODEL...   each model's mask as OUTDIR/<i>.f32 (parity with Python)
//
// INPUT.f32 holds float32 inputs of shape [2, 1, 512, 1024] back to back
// (evaluate.py writes them). Environment: ROUNDS (4), RUNS (3).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Find the runtime's WebAssembly memory, however Emscripten makes it.
const memories = [];
const NativeMemory = WebAssembly.Memory;
WebAssembly.Memory = function Memory(descriptor) {
  const memory = new NativeMemory(descriptor);
  memories.push(memory);
  return memory;
};
for (const name of ["instantiate", "instantiateStreaming"]) {
  const native = WebAssembly[name];
  WebAssembly[name] = async (...args) => {
    const result = await native(...args);
    for (const value of Object.values((result.instance ?? result).exports ?? {})) {
      if (value instanceof NativeMemory) memories.push(value);
    }
    return result;
  };
}

const EXTENSION = fileURLToPath(new URL("../../extension/", import.meta.url));
const ort = await import(join(EXTENSION, "vendor/ort.wasm.min.mjs"));
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = join(EXTENSION, "vendor/");
ort.env.logLevel = "error";

const SHAPE = [2, 1, 512, 1024];
const SIZE = SHAPE.reduce((a, b) => a * b);
const path = (model) => (model === "shipped" ? join(EXTENSION, "model/spleeter-2stems.onnx") : model);

// model.js's options.
const open = (model) => ort.InferenceSession.create(readFileSync(path(model)), {
  executionProviders: ["wasm"],
  graphOptimizationLevel: "all",
  freeDimensionOverrides: { num_splits: 1 },
  executionMode: "parallel",
});

function inputs(file) {
  const all = new Float32Array(readFileSync(file).buffer.slice(0));
  const out = [];
  for (let i = 0; i + SIZE <= all.length; i += SIZE) out.push(all.slice(i, i + SIZE));
  return out;
}

const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const [command, ...args] = process.argv.slice(2);
if (command === "time") {
  const [input, ...models] = args;
  const xs = inputs(input);
  const sessions = [];
  for (const model of models) sessions.push(await open(model));
  const rounds = Number(process.env.ROUNDS ?? 4);
  const runs = Number(process.env.RUNS ?? 3);
  const times = models.map(() => []);
  for (const s of sessions) await s.run({ x: new ort.Tensor("float32", xs[0], SHAPE) }); // warm up
  for (let r = 0; r < rounds; r++) {
    for (let j = 0; j < models.length; j++) {
      const m = (j + r) % models.length; // rotate the order
      for (let k = 0; k < runs; k++) {
        const x = new ort.Tensor("float32", xs[k % xs.length], SHAPE);
        const t = cpuMs();
        await sessions[m].run({ x });
        times[m].push(cpuMs() - t);
      }
    }
  }
  console.log(JSON.stringify(models.map((model, m) => ({ model, cpu_ms_median: median(times[m]), runs: times[m].length }))));
} else if (command === "memory") {
  const [model] = args;
  const s = await open(model);
  const x = new ort.Tensor("float32", new Float32Array(SIZE).fill(0.01), SHAPE);
  await s.run({ x });
  await s.run({ x });
  const mib = Math.max(0, ...memories.map((m) => m.buffer.byteLength)) / 2 ** 20;
  console.log(JSON.stringify({ model, wasm_memory_mib: mib, memories: memories.length }));
} else if (command === "masks") {
  const [input, outdir, ...models] = args;
  const xs = inputs(input);
  for (const [i, model] of models.entries()) {
    const s = await open(model);
    const chunks = [];
    for (const x of xs) chunks.push(new Float32Array((await s.run({ x: new ort.Tensor("float32", x, SHAPE) })).mask.data));
    const all = new Float32Array(chunks.length * SIZE);
    chunks.forEach((c, k) => all.set(c, k * SIZE));
    writeFileSync(join(outdir, `${i}.f32`), all);
    await s.release();
  }
} else {
  console.error("usage: node bench.mjs time|memory|masks ...");
  process.exit(1);
}
