// Shared worker holding the one copy of the model for every tab (the network
// alone needs about 240 MiB of WebAssembly memory). Each tab's worker gets its own
// MessagePort here and sends separation requests with a priority: the chunk a
// playing video needs now goes before look-ahead work from any tab.

import { createModel } from "./model.js";

const model = createModel();

function serve(port) {
  const waiting = new Map(); // run id -> AbortController, until it ends
  port.onmessage = async ({ data }) => {
    if (data?.type === "load") {
      model.load().then(
        (seconds) => port.postMessage({ type: "ready", seconds }),
        (error) => port.postMessage({ type: "failed", message: error.message }),
      );
    } else if (data?.type === "ping") {
      port.postMessage({ type: "pong" });
    } else if (data?.type === "cancel") {
      waiting.get(data.id)?.abort();
    } else if (data?.type === "priority") {
      const controller = waiting.get(data.id);
      if (controller) model.prioritize(controller.signal, data.priority);
    } else if (data?.type === "run") {
      const controller = new AbortController();
      waiting.set(data.id, controller);
      try {
        const { mask, ms } = await model.run(data.magnitude, data.priority, controller.signal);
        port.postMessage({ type: "result", id: data.id, mask, ms }, [mask.buffer]);
      } catch (error) {
        port.postMessage({ type: "error", id: data.id, message: error.message });
      } finally {
        waiting.delete(data.id);
      }
    }
  };
}

const onClient = ({ data, ports }) => {
  if (data?.type === "client" && ports[0]) serve(ports[0]);
};

self.onconnect = (event) => {
  event.ports[0].onmessage = onClient;
};

// Dedicated-worker entrypoint for Safari (separator.js).
self.onmessage = onClient;
