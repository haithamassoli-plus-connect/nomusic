// A tab worker's connection to the shared model. Owns readiness, outstanding
// requests and liveness; audio scheduling only sees load/run and lifecycle callbacks.
// A MessagePort never reports that its remote worker has died.

const LOAD_TIMEOUT_MS = 60000;
const RUN_TIMEOUT_MS = 120000;
const MODEL_PING_MS = 5000;
const MODEL_SILENT_MS = 30000; // longer than the shared model ever runs one job
// Runs posted and not answered yet, given up or not: one running and one
// queued. While a run blocks the shared model, quick seeks would otherwise
// queue an input (4 MiB) each on its port; the next one waits here instead.
const MAX_POSTED = 2;

export function connectModel(modelPort, { onReady, onFailure }) {
  const pending = new Map(); // id -> { resolve, reject, timer, signal, priority, magnitude (until posted) }
  const posted = new Set(); // ids posted and not answered, given up or not
  const held = []; // ids waiting for fewer posted runs
  let nextId = 1;
  let started = false;
  let failure = null;
  let pinged = 0;
  let settle;
  const ready = new Promise((resolve, reject) => {
    settle = { resolve, reject };
  });
  const failed = (message) => {
    if (failure) return;
    failure = new Error(message);
    clearTimeout(loadTimer);
    clearInterval(watch);
    if (!started) settle.reject(failure);
    else onFailure(`The shared model stopped: ${message}`);
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(failure);
    }
    pending.clear();
    held.length = 0;
  };
  const post = () => {
    while (held.length && posted.size < MAX_POSTED) {
      const id = held.shift();
      const job = pending.get(id);
      posted.add(id);
      modelPort.postMessage({ type: "run", id, priority: job.priority, magnitude: job.magnitude }, [job.magnitude.buffer]);
      job.magnitude = null;
    }
  };
  const loadTimer = setTimeout(() => failed("it took too long"), LOAD_TIMEOUT_MS);
  ready.then((seconds) => {
    if (failure) return;
    clearTimeout(loadTimer);
    onReady(seconds);
  }, (error) => onFailure(`The model failed to load: ${error.message}`));
  // While results are due, ask now and then: a shared model that stays silent has stopped.
  const watch = setInterval(() => {
    if (!started || !pending.size) {
      pinged = 0;
    } else if (!pinged) {
      pinged = performance.now();
      modelPort.postMessage({ type: "ping" });
    } else if (performance.now() - pinged > MODEL_SILENT_MS) {
      failed("it stopped answering");
    }
  }, MODEL_PING_MS);
  modelPort.onmessage = ({ data }) => {
    if (failure) return; // a late answer cannot revive a failed connection
    pinged = 0;
    if (data.type === "ready") {
      started = true;
      settle.resolve(data.seconds);
    } else if (data.type === "failed") {
      failed(data.message);
    } else if (data.type === "result" || data.type === "error") {
      posted.delete(data.id);
      post();
      const job = pending.get(data.id);
      if (!job) return;
      pending.delete(data.id);
      clearTimeout(job.timer);
      if (data.type === "result") job.resolve({ mask: data.mask, ms: data.ms });
      else job.reject(new Error(data.message));
    }
  };
  modelPort.postMessage({ type: "load" });
  return {
    failed,
    load: () => failure ? Promise.reject(failure) : ready,
    // Aborting `signal` gives the job up at once: the model drops it if it has
    // not started it, and a result that still comes is ignored.
    async run(magnitude, priority, signal) {
      await ready;
      if (failure) throw failure;
      signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const drop = (error) => {
          pending.delete(id);
          clearTimeout(timer);
          if (posted.has(id)) {
            modelPort.postMessage({ type: "cancel", id });
            // Dropped or not, a running job ends and a queued one is withdrawn
            // with an answer: one that never comes holds a slot, so the
            // connection has stopped even while pings are answered.
            setTimeout(() => posted.has(id) && failed("it stopped answering"), MODEL_SILENT_MS);
          } else held.splice(held.indexOf(id), 1);
          reject(error);
        };
        const timer = setTimeout(() => drop(new Error("the shared model stopped answering")), RUN_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer, signal, priority, magnitude });
        held.push(id);
        post();
        signal?.addEventListener("abort", () => pending.has(id) && drop(signal.reason), { once: true });
      });
    },
    // The run made with `signal` changes places in the shared model's queue.
    prioritize(signal, priority) {
      for (const [id, job] of pending) {
        if (job.signal !== signal || job.priority === priority) continue;
        job.priority = priority;
        if (posted.has(id)) modelPort.postMessage({ type: "priority", id, priority });
      }
    },
  };
}
