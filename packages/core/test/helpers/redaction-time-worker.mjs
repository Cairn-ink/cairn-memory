// Times one case at a time for redaction-time-bound.test.mjs. The parent thread
// terminates this worker if a call does not return, so a slow rule cannot hang the run.
import { parentPort } from "node:worker_threads";
import { caseCall, caseInput, timeCases } from "./redaction-time-cases.mjs";

// Loaded outside a worker, for example by test discovery, it does nothing.
if (parentPort) {
  const port = parentPort;
  port.on("message", ({ index, length }) => {
    const run = caseCall(timeCases[index], caseInput(timeCases[index], length));
    run();
    const started = performance.now();
    run();
    port.postMessage({ index, length, ms: performance.now() - started });
  });
  port.postMessage({ ready: timeCases.length });
}
