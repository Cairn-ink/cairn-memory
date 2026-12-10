import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { createCaptureDeadline } from "../src/capture/deadline.mjs";
import { admission, selection } from "./helpers/service-capture-trace.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const [{ content }] = admission.messages;
const modelOutput = { items: [{ content, kind: "preference", confidence: 0.9, sourceIndices: [0] }] };
const lockTimeout = () => { throw new CoreError("lock_timeout"); };

function fixture(config = {}) {
  const fake = serviceFake({ writes: true, capture: true, rawArchive: true });
  let now = 0;
  fake.deps.config = config;
  fake.hooks.model = () => modelOutput;
  fake.hooks.monotonicMs = () => {
    fake.calls.push(["monotonicMs"]);
    return now;
  };
  const service = createMemoryService(fake.deps);
  const enqueue = options => service.enqueueCapture(scope, admission, options);
  return {
    ...fake,
    enqueue,
    async admit() {
      assert.deepEqual(await enqueue(), { status: "accepted" });
      fake.calls.length = 0;
    },
    run: options => service.runCapture(scope, selection, options),
    advance: ms => { now += ms; },
  };
}

const callsOf = (fake, method) => fake.calls.filter(([name]) => name === method);
const cancelled = { code: "model_cancelled" };

for (const method of ["enqueue", "run"]) {
  test(`${method} rejects an invalid or already aborted signal before starting a transaction`, async () => {
    const f = fixture();
    await assert.rejects(f[method]({ signal: {} }), { code: "invalid_input" });
    await assert.rejects(f[method]({ extra: true }), { code: "invalid_input" });
    await assert.rejects(f[method]({ signal: AbortSignal.abort("private reason") }), cancelled);
    assert.equal(callsOf(f, "run").length, 0);
  });
}

test("admission aborts while waiting and its late callback does no work", { timeout: 2_000 }, async () => {
  const f = fixture();
  const caller = new AbortController();
  const options = { signal: caller.signal };
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const run = f.storage.uow.run;
  f.storage.uow.run = async (...args) => {
    try { return await run(...args); }
    finally { settled.resolve(); }
  };
  f.hooks.beforeRun = async () => {
    waiting.resolve();
    await release.promise;
  };
  const work = f.enqueue(options);
  try {
    await waiting.promise;
    options.signal = new AbortController().signal;
    caller.abort();
    await assert.rejects(work, cancelled);
  } finally {
    release.resolve();
    await settled.promise;
  }
  assert.equal(callsOf(f, "pause.get").length, 0);
  assert.equal(callsOf(f, "capture.admit").length, 0);
  assert.equal(callsOf(f, "raw.recordLineage").length, 0);
});

for (const beforeWrite of [true, false]) {
  test(`capture awaits an entered final transaction when the caller aborts ${beforeWrite ? "before" : "after"} the write check`, {
    timeout: 2_000,
  }, async () => {
    const f = fixture();
    await f.admit();
    const caller = new AbortController();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const pauseInsideCallback = async () => {
      entered.resolve();
      await release.promise;
    };
    f.hooks.embed = () => {
      if (beforeWrite) f.hooks.assertEligible = pauseInsideCallback;
      else f.hooks.finish = pauseInsideCallback;
    };
    const work = f.run({ signal: caller.signal });
    try {
      await entered.promise;
      caller.abort();
      const pending = Symbol("pending");
      assert.equal(await Promise.race([work, new Promise(resolve => setImmediate(resolve, pending))]), pending);
    } finally {
      release.resolve();
    }
    const result = await work;
    if (beforeWrite) {
      assert.deepEqual(result, { status: "failed", ...cancelled });
      assert.equal(callsOf(f, "capture.finish").length, 0);
      assert.equal(callsOf(f, "capture.abandon").length, 1);
    } else {
      assert.equal(result.status, "done");
      assert.equal(result.result.memories.length, 1);
      assert.equal(callsOf(f, "capture.abandon").length, 0);
    }
    assert.equal(callsOf(f, "raw.archive").length, beforeWrite ? 0 : 1);
  });
}

for (const beforeWrite of [true, false]) {
  test(`admission reports the transaction outcome when abort arrives ${beforeWrite ? "before" : "after"} the write check`, async () => {
    const f = fixture();
    const caller = new AbortController();
    if (beforeWrite) f.hooks.eligible = () => { caller.abort(); };
    else {
      const admit = f.storage.capture.admit;
      f.storage.capture.admit = (...args) => {
        caller.abort();
        return admit(...args);
      };
    }
    const work = f.enqueue({ signal: caller.signal });
    if (beforeWrite) await assert.rejects(work, cancelled);
    else assert.deepEqual(await work, { status: "accepted" });
    assert.equal(callsOf(f, "capture.admit").length, beforeWrite ? 0 : 1);
  });
}

test("abort allows exactly one abandon attempt even with lock budget remaining", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  let cleanupAttempts = 0;
  f.hooks.model = () => {
    f.hooks.beforeRun = () => {
      cleanupAttempts++;
      f.advance(5_000);
      lockTimeout();
    };
    caller.abort();
    return modelOutput;
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
  assert.equal(cleanupAttempts, 1);
  assert.equal(callsOf(f, "capture.finish").length, 0);
});

const timeLimit = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const abandonedWith = f => callsOf(f, "capture.abandon").map(call => call.at(-1));

test("a capture stopped by the host's time limit can be run again and stores one copy", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  f.hooks.model = () => {
    caller.abort(timeLimit());
    return modelOutput;
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
  assert.deepEqual(abandonedWith(f), [{ ...cancelled, retryable: true }]);
  assert.equal(callsOf(f, "capture.finish").length, 0);

  f.hooks.model = () => modelOutput;
  const done = await f.run();
  assert.equal(done.status, "done", done.code);
  assert.equal(done.result.memories.length, 1);
  assert.equal(callsOf(f, "capture.finish").length, 1);
});

test("an abort reason that only claims to be a time limit closes the capture", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  const reason = new DOMException("private reason", "AbortError");
  Object.defineProperty(reason, "name", { get: () => "TimeoutError" });
  f.hooks.model = () => {
    caller.abort(reason);
    return modelOutput;
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
  assert.deepEqual(abandonedWith(f), [{ ...cancelled, retryable: false }]);
});

for (const [label, reason, retryable] of [
  ["a time limit with its own name property", Object.defineProperty(new DOMException("limit", "TimeoutError"), "name", { value: "TimeoutError" }), false],
  ["a subclass of a time limit", new (class extends DOMException {})("limit", "TimeoutError"), true],
]) {
  test(`${label} ${retryable ? "leaves the capture open" : "closes the capture"}`, async () => {
    const f = fixture();
    await f.admit();
    const caller = new AbortController();
    f.hooks.model = () => {
      caller.abort(reason);
      return modelOutput;
    };
    assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
    assert.deepEqual(abandonedWith(f), [{ ...cancelled, retryable }]);
  });
}

test("a capture the caller cancelled for another reason stays closed", async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  f.hooks.model = () => {
    caller.abort(Object.assign(new Error("private reason"), { name: "TimeoutError" }));
    return modelOutput;
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
  assert.deepEqual(abandonedWith(f), [{ ...cancelled, retryable: false }]);
  assert.notEqual((await f.run()).status, "done");
  assert.equal(callsOf(f, "capture.finish").length, 0);
});

for (const reason of [timeLimit(), new Error("private reason")]) {
  test(`a pause during the model call closes the capture even when it is aborted by ${reason.name}`, async () => {
    const f = fixture();
    await f.admit();
    const caller = new AbortController();
    const pause = f.storage.pause.get;
    let generation = 0;
    f.storage.pause.get = async (...args) => ({ ...await pause(...args), paused: false, generation });
    f.hooks.model = () => {
      generation++;
      caller.abort(reason);
      return modelOutput;
    };
    assert.deepEqual(await f.run({ signal: caller.signal }), { status: "paused" });
    assert.deepEqual(abandonedWith(f), [{ code: "capture_paused", retryable: false }]);
    assert.equal(callsOf(f, "capture.finish").length, 0);
  });
}

for (const reason of [timeLimit(), new Error("private reason")]) {
  test(`a final transaction that fails after its last check keeps its own code when aborted by ${reason.name}`, async () => {
    const f = fixture();
    await f.admit();
    const caller = new AbortController();
    const finish = f.storage.capture.finish;
    f.storage.capture.finish = async (...args) => {
      f.storage.capture.finish = finish;
      caller.abort(reason);
      throw new CoreError("storage_error");
    };
    assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", code: "storage_error" });
    assert.deepEqual(abandonedWith(f), [{ code: "storage_error", retryable: true }]);
  });
}

test("a transport that came due during a lock wait is aborted as soon as the wait ends", () => {
  let now = 0;
  const deadline = createCaptureDeadline(40_000, { monotonicMs: () => now });
  const due = deadline.transportTimeout();
  now = 20_000;
  const open = deadline.transportTimeout();
  deadline.beginLockWait();
  now = 35_000;
  deadline.endLockWait(1_000, now);
  assert.equal(due.aborted, true);
  assert.equal(open.aborted, false);
});

test("abandon stops waiting at the post-abort limit and its late callback does no work", { timeout: 2_000 }, async t => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  const grace = new AbortController();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const settled = Promise.withResolvers();
  const timeout = AbortSignal.timeout;
  const timers = t.mock.method(AbortSignal, "timeout", ms => ms === 5_000 ? grace.signal : timeout(ms));
  let cleanupAttempts = 0;
  f.hooks.model = () => {
    const run = f.storage.uow.run;
    f.storage.uow.run = async (...args) => {
      try { return await run(...args); }
      finally { settled.resolve(); }
    };
    f.hooks.beforeRun = async () => {
      cleanupAttempts++;
      waiting.resolve();
      await release.promise;
    };
    throw new CoreError("provider_error");
  };
  const work = f.run({ signal: caller.signal });
  try {
    await waiting.promise;
    caller.abort();
    assert.deepEqual(timers.mock.calls.at(-1).arguments, [5_000]);
    grace.abort();
    assert.deepEqual(await work, { status: "failed", code: "extraction_failed" });
  } finally {
    release.resolve();
    await settled.promise;
  }
  assert.equal(cleanupAttempts, 1);
  assert.equal(callsOf(f, "capture.abandon").length, 0);
});

test("capture shares lock wait across transactions and always attempts a new transaction", async () => {
  const f = fixture();
  await f.admit();
  let attempts = 0;
  f.hooks.beforeRun = () => {
    attempts++;
    if (attempts <= 4 || (attempts >= 6 && attempts <= 8)) {
      f.advance(5_000);
      lockTimeout();
    }
    if (attempts === 5) f.advance(2_000);
    if (attempts === 9) f.advance(3_000);
    if (attempts === 10) lockTimeout();
  };
  assert.deepEqual(await f.run(), { status: "failed", code: "lock_timeout" });
  assert.equal(attempts, 11, "five preflight attempts, four claim attempts, one screen and one abandon");
  assert.equal(callsOf(f, "capture.claim").length, 1);
  assert.equal(callsOf(f, "capture.abandon").length, 1);
  assert.equal(callsOf(f, "model.call").length, 0);
});

test("capture retries the transaction that abandons a failed claim", async () => {
  const f = fixture();
  await f.admit();
  let cleanupAttempts = 0;
  f.hooks.model = () => {
    f.hooks.beforeRun = () => {
      if (++cleanupAttempts === 1) {
        f.advance(5_000);
        lockTimeout();
      }
    };
    throw new CoreError("provider_error");
  };
  assert.deepEqual(await f.run(), { status: "failed", code: "extraction_failed" });
  assert.equal(cleanupAttempts, 2);
  assert.equal(callsOf(f, "capture.abandon").length, 1);
});

test("capture does not replay an entered callback that throws lock_timeout", async () => {
  const f = fixture();
  f.storage.pause.get = lockTimeout;
  await assert.rejects(f.enqueue(), { code: "lock_timeout" });
  assert.equal(callsOf(f, "run").length, 1);
  assert.equal(callsOf(f, "lock").length, 2);
});

for (const code of ["commit_outcome_unknown", "statement_timeout"]) {
  test(`capture does not retry a pre-callback ${code}`, async () => {
    const f = fixture();
    f.hooks.beforeRun = () => { throw new CoreError(code); };
    await assert.rejects(f.enqueue(), { code });
    assert.equal(callsOf(f, "run").length, 1);
    assert.equal(callsOf(f, "lock").length, 0);
  });
}

for (const [change, outcome] of [
  ["pause", { status: "paused" }],
  ["generation", { status: "paused" }],
  ["forget window", { status: "failed", code: "ingest_inputs_changed" }],
]) {
  test(`capture sees a ${change} that took effect while its send-time refresh waited`, async () => {
    const f = fixture();
    await f.admit();
    const pause = f.storage.pause.get;
    let paused = false;
    let generation = 0;
    let runsBeforeDispatch;
    f.storage.pause.get = async (...args) => ({ ...await pause(...args), paused, generation });
    f.hooks.gate = phase => {
      if (phase !== "dispatch") return;
      runsBeforeDispatch = callsOf(f, "run").length;
      f.hooks.beforeRun = () => {
        f.hooks.beforeRun = undefined;
        f.advance(5_000);
        if (change === "forget window") {
          f.seedFact({ ...scope, kind: "window", origin: "forget", actionId: "forget-window",
            client: selection.client, window: { startMs: 0, endMs: 100 } });
        } else {
          paused = change === "pause";
          generation++;
        }
        lockTimeout();
      };
    };
    assert.deepEqual(await f.run(), outcome);
    assert.equal(callsOf(f, "model.call").length, 0);
    assert.equal(callsOf(f, "capture.abandon").length, 1);
    assert.equal(callsOf(f, "run").length - runsBeforeDispatch, 3, "two refresh attempts and one abandon");
  });
}

test("caller cancellation settles capture while the next lock wait is still pending", {
  timeout: 2_000,
}, async () => {
  const f = fixture();
  await f.admit();
  const caller = new AbortController();
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.hooks.embed = () => {
    f.hooks.beforeRun = async () => {
      f.hooks.beforeRun = undefined;
      waiting.resolve();
      await release.promise;
    };
  };
  const work = f.run({ signal: caller.signal });
  const pending = Symbol("pending");
  let timer;
  try {
    await waiting.promise;
    caller.abort();
    assert.deepEqual(await Promise.race([work, new Promise(resolve => {
      timer = setTimeout(resolve, 500, pending);
    })]), { status: "failed", code: "model_cancelled" });
  } finally {
    clearTimeout(timer);
    release.resolve();
    await work;
  }
  assert.equal(callsOf(f, "capture.finish").length, 0);
  assert.equal(callsOf(f, "capture.abandon").length, 1);
});

for (const [site, arm] of [
  ["the send-time refresh", (f, wait) => {
    f.hooks.gate = phase => {
      if (phase === "dispatch") f.hooks.beforeRun = wait;
    };
  }],
  ["the embedding batch refresh", (f, wait) => {
    f.hooks.model = () => {
      f.hooks.gate = phase => {
        if (phase === "dispatch") f.hooks.beforeRun = wait;
      };
      return modelOutput;
    };
  }],
]) {
  test(`a time limit during ${site}'s lock wait leaves the capture open after the deadline passed`, async () => {
    const f = fixture({ deadlines: { extract: 10_000 } });
    await f.admit();
    const caller = new AbortController();
    arm(f, () => {
      f.hooks.beforeRun = undefined;
      f.advance(10_000);
      caller.abort(timeLimit());
      lockTimeout();
    });
    assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
    assert.deepEqual(abandonedWith(f), [{ ...cancelled, retryable: true }]);
    assert.equal(callsOf(f, "capture.finish").length, 0);
  });
}

test("a transport timer that fired before the host aborted reports model_timeout", { timeout: 5_000 }, async () => {
  const f = fixture({ deadlines: { extract: 10_000 } });
  await f.admit();
  const caller = new AbortController();
  f.hooks.gate = phase => {
    if (phase === "pre-send") f.advance(9_950);
  };
  // The transport timer (50 ms) fires while the dispatch gate is pending, then the host aborts.
  const assertOpen = f.deps.gate.assertOpen;
  let delayed = false;
  f.deps.gate.assertOpen = async (owner, phase) => {
    if (phase === "dispatch" && !delayed) {
      delayed = true;
      await new Promise(resolve => setTimeout(resolve, 200));
      caller.abort();
    }
    return assertOpen(owner, phase);
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", code: "model_timeout" });
  assert.equal(delayed, true);
  assert.equal(callsOf(f, "model.call").length, 0);
  assert.equal(callsOf(f, "capture.finish").length, 0);
});

test("a transport timer that came due while the send-time refresh waited reports model_timeout", { timeout: 5_000 }, async () => {
  const f = fixture({ deadlines: { extract: 10_000 } });
  await f.admit();
  let runsAfterPreSend;
  f.hooks.gate = phase => {
    if (phase !== "pre-send") return;
    f.advance(9_950);
    runsAfterPreSend = 0;
    // The first run checks the send generation; the second is the send-time refresh.
    f.hooks.beforeRun = async () => {
      if (++runsAfterPreSend < 2) return;
      f.hooks.beforeRun = undefined;
      await new Promise(resolve => setTimeout(resolve, 200));
    };
  };
  const assertOpen = f.deps.gate.assertOpen;
  f.deps.gate.assertOpen = async (owner, phase) => {
    if (phase === "dispatch") throw new CoreError("capability_unavailable");
    return assertOpen(owner, phase);
  };
  assert.deepEqual(await f.run(), { status: "failed", code: "model_timeout" });
  assert.equal(runsAfterPreSend, 2);
  assert.equal(callsOf(f, "model.call").length, 0);
});

test("a host abort inside the send-time refresh ends the send before the dispatch gate answers", async () => {
  const f = fixture({ deadlines: { extract: 10_000 } });
  await f.admit();
  const caller = new AbortController();
  const pause = f.storage.pause.get;
  let readsAfterPreSend;
  f.hooks.gate = phase => {
    if (phase === "pre-send") readsAfterPreSend = 0;
  };
  // The first pause read checks the send generation; the second runs inside the send-time refresh.
  f.storage.pause.get = async (...args) => {
    if (readsAfterPreSend !== undefined && ++readsAfterPreSend === 2) caller.abort();
    return pause(...args);
  };
  const assertOpen = f.deps.gate.assertOpen;
  f.deps.gate.assertOpen = async (owner, phase) => {
    if (phase === "dispatch") throw new CoreError("capability_unavailable");
    return assertOpen(owner, phase);
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), { status: "failed", ...cancelled });
  assert.equal(readsAfterPreSend >= 2, true);
  assert.equal(callsOf(f, "model.call").length, 0);
});

for (const modelTime of [4_999, 5_000]) {
  test(`capture excludes retry wait and charges ${modelTime} ms spent on the model`, async () => {
    const f = fixture({ deadlines: { extract: 10_000 } });
    await f.admit();
    let refreshAttempts = 0;
    f.hooks.gate = phase => {
      if (phase !== "dispatch" || refreshAttempts) return;
      f.hooks.beforeRun = () => {
        if (++refreshAttempts <= 4) {
          f.advance(5_000);
          lockTimeout();
        }
        f.advance(2_000);
        f.hooks.beforeRun = undefined;
      };
    };
    f.hooks.model = () => {
      f.advance(modelTime);
      return modelOutput;
    };
    const result = await f.run();
    assert.equal(callsOf(f, "model.call").length, 1, result.code);
    assert.equal(refreshAttempts, 5);
    if (modelTime < 5_000) assert.equal(result.status, "done", result.code);
    else assert.deepEqual(result, { status: "failed", code: "model_timeout" });
  });
}

test("instant lock timeouts exhaust a finite attempt cap even with a frozen clock", async () => {
  const f = fixture();
  let attempts = 0;
  f.hooks.beforeRun = () => {
    assert.ok(++attempts <= 8, "instant timeouts must leave the loop");
    lockTimeout();
  };
  await assert.rejects(f.enqueue(), { code: "lock_timeout" });
  assert.equal(attempts, 8);
});

test("uncontended capture preserves the transaction and clock trace", async () => {
  const f = fixture();
  const clockMethods = ["nowMs", "monotonicMs", "sha256Hex", "hmacHex"];
  for (const method of clockMethods.filter(method => method !== "monotonicMs")) {
    const original = f.deps.clock[method];
    f.deps.clock[method] = (...args) => {
      f.calls.push([method]);
      return original(...args);
    };
  }
  const trace = () => f.calls.filter(([method]) => method === "run" || clockMethods.includes(method))
    .map(([method, owner, options]) => method === "run" ? [owner, options] : method);
  const transaction = [scope.owner, { pauseLock: true }];
  const clock = "monotonicMs";
  assert.deepEqual(await f.enqueue(), { status: "accepted" });
  assert.deepEqual(trace(), ["sha256Hex", transaction]);
  f.calls.length = 0;
  assert.equal((await f.run()).status, "done");
  assert.deepEqual(trace(), [
    transaction, transaction, transaction, transaction,
    clock, clock, clock, transaction,
    clock, transaction, clock, transaction, clock, clock, "sha256Hex", "nowMs",
    transaction, clock, clock, clock, transaction, clock, clock,
    transaction, clock, clock,
  ]);
  assert.equal(callsOf(f, "model.call").length, 1);
  assert.equal(callsOf(f, "embed").length, 1);
});
