import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { largeCaseNames, timeCases } from "./helpers/redaction-time-cases.mjs";

// A linear rule handles each input in well under a millisecond per kilobyte.
// The bound leaves room for slow runners and still fails a polynomial rule.
const BOUND_MS = 500;
const KILL_MS = 10_000;
const LENGTH = 65_536;
// Some cases also run on a larger input, where a quadratic scan is far past the bound.
const LARGE = 524_288;
const largeCases = new Set(largeCaseNames);

function startWorker() {
  const worker = new Worker(new URL("./helpers/redaction-time-worker.mjs", import.meta.url));
  const ready = new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
  });
  return { worker, ready };
}

/** @param {{ worker: Worker }} current @param {number} index @param {number} length */
function timeOne(current, index, length) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve({ ms: Infinity, killed: true });
    }, KILL_MS);
    function cleanup() {
      clearTimeout(timer);
      current.worker.off("message", onMessage);
      current.worker.off("error", onError);
    }
    function onMessage(result) { cleanup(); resolve(result); }
    function onError(error) { cleanup(); reject(error); }
    current.worker.on("message", onMessage).on("error", onError);
    current.worker.postMessage({ index, length });
  });
}

test(`every mask-path rule handles its ${LENGTH}-unit adversarial input within ${BOUND_MS} ms`, async () => {
  let current = startWorker();
  assert.equal((await current.ready).ready, timeCases.length);
  const jobs = timeCases.flatMap(({ name }, index) =>
    [[index, LENGTH], ...(largeCases.has(name) ? [[index, LARGE]] : [])]);
  assert.equal(jobs.length, timeCases.length + largeCases.size);
  const slow = [];
  try {
    for (const [index, length] of jobs) {
      const { ms, killed } = await timeOne(current, index, length);
      if (killed) {
        await current.worker.terminate();
        current = startWorker();
        await current.ready;
      }
      if (!(ms <= BOUND_MS)) {
        const { name, note } = timeCases[index];
        slow.push(`${name} (${note}) at ${length}: ${killed ? `stopped after ${KILL_MS} ms` : `${ms.toFixed(1)} ms`}`);
      }
    }
  } finally {
    await current.worker.terminate();
  }
  assert.deepEqual(slow, []);
});
