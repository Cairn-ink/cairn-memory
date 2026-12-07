import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { admission, selection } from "./helpers/service-capture-trace.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const [{ content }] = admission.messages;
const modelOutput = { items: [{ content, kind: "preference", confidence: 0.9, sourceIndices: [0] }] };
const timeLimit = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const timedOut = { status: "failed", code: "model_timeout" };

function fixture() {
  const fake = serviceFake({ writes: true, capture: true, rawArchive: true });
  let now = 0;
  fake.deps.config = { rawCapture: { onModelFailure: true }, deadlines: { extract: 10_000 } };
  fake.hooks.monotonicMs = () => now;
  const service = createMemoryService(fake.deps);
  return {
    ...fake,
    async admit() {
      assert.deepEqual(await service.enqueueCapture(scope, admission), { status: "accepted" });
      fake.calls.length = 0;
    },
    run: options => service.runCapture(scope, selection, options),
    advance: ms => { now += ms; },
  };
}

const callsOf = (f, method) => f.calls.filter(([name]) => name === method);
const abandonedWith = f => callsOf(f, "capture.abandon").map(call => call.at(-1));

/** The model call outlives the extraction deadline; `next` runs in the fallback's first transaction. */
function timeOutThen(f, next) {
  f.hooks.model = () => {
    f.advance(10_000);
    f.hooks.beforeRun = () => {
      f.hooks.beforeRun = undefined;
      next();
    };
    return modelOutput;
  };
}

async function assertRunsAgainOnce(f) {
  f.hooks.model = () => modelOutput;
  f.hooks.beforeRun = undefined;
  const done = await f.run();
  assert.equal(done.status, "done", done.code);
  assert.equal(done.result.memories.length, 1);
  assert.equal(callsOf(f, "capture.finish").length, 1);
  await f.run();
  assert.equal(callsOf(f, "capture.finish").length, 1, "a replay stores nothing more");
}

test("the host's time limit that stops the Raw fallback's lock wait leaves the capture open", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  timeOutThen(f, () => {
    caller.abort(timeLimit());
    throw new CoreError("lock_timeout");
  });
  assert.deepEqual(await f.run({ signal: caller.signal }), timedOut);
  assert.deepEqual(abandonedWith(f), [{ code: "model_timeout", retryable: true }]);
  assert.equal(callsOf(f, "raw.archive").length, 0);
  assert.equal(callsOf(f, "capture.finish").length, 0);
  await assertRunsAgainOnce(f);
});

test("the host's time limit that ends before the Raw fallback starts leaves the capture open", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  f.hooks.model = () => {
    f.advance(10_000);
    caller.abort(timeLimit());
    return modelOutput;
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), timedOut);
  assert.deepEqual(abandonedWith(f), [{ code: "model_timeout", retryable: true }]);
  assert.equal(callsOf(f, "raw.archive").length, 0);
  await assertRunsAgainOnce(f);
});

test("a Raw fallback that runs out of lock attempts leaves the capture open and a replay stores one copy", async () => {
  const f = fixture();
  await f.admit();
  f.hooks.model = () => {
    f.advance(10_000);
    let attempts = 8;
    f.hooks.beforeRun = () => {
      if (--attempts === 0) f.hooks.beforeRun = undefined;
      throw new CoreError("lock_timeout");
    };
    return modelOutput;
  };
  assert.deepEqual(await f.run(), timedOut);
  assert.deepEqual(abandonedWith(f), [{ code: "model_timeout", retryable: true }]);
  assert.equal(callsOf(f, "raw.archive").length, 0);
  assert.equal(callsOf(f, "capture.finish").length, 0);
  await assertRunsAgainOnce(f);
});

test("another abort that stops the Raw fallback closes the capture", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  timeOutThen(f, () => {
    caller.abort(new Error("private reason"));
    throw new CoreError("lock_timeout");
  });
  assert.deepEqual(await f.run({ signal: caller.signal }), timedOut);
  assert.deepEqual(abandonedWith(f), [{ code: "model_timeout", retryable: false }]);
  assert.equal(callsOf(f, "raw.archive").length, 0);
});

test("a Raw fallback refused by a privacy rule closes the capture even after the time limit", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  timeOutThen(f, () => {
    f.hooks.assertEligible = () => {
      f.hooks.assertEligible = undefined;
      caller.abort(timeLimit());
      throw new CoreError("suppressed");
    };
  });
  assert.deepEqual(await f.run({ signal: caller.signal }), timedOut);
  assert.deepEqual(abandonedWith(f), [{ code: "model_timeout", retryable: false }]);
  assert.equal(callsOf(f, "raw.archive").length, 0);
  assert.equal(callsOf(f, "capture.finish").length, 0);
  f.hooks.model = () => modelOutput;
  assert.notEqual((await f.run()).status, "done");
  assert.equal(callsOf(f, "capture.finish").length, 0);
});
