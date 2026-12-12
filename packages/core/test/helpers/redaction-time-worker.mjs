// Times one case at a time for redaction-time-bound.test.mjs. The parent thread
// terminates this worker if a call does not return, so a slow rule cannot hang the run.
import { parentPort } from "node:worker_threads";
import { caseCall, caseInput, timeCases } from "./redaction-time-cases.mjs";

parentPort.on("message", ({ index, length }) => {
  const run = caseCall(timeCases[index], caseInput(timeCases[index], length));
  run();
  const started = performance.now();
  run();
  parentPort.postMessage({ index, length, ms: performance.now() - started });
});
parentPort.postMessage({ ready: timeCases.length });
