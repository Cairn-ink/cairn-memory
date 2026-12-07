import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";
import { allDigests, coreFingerprintLabels, fingerprintLegacyCapture } from "../src/privacy/fingerprint.mjs";
import { admission, selection } from "./helpers/service-capture-trace.mjs";
import { hostedScope as scope, serviceFake } from "./helpers/service-fake.mjs";

const [{ content }] = admission.messages;
const modelOutput = { items: [{ content, kind: "preference", confidence: 0.9, sourceIndices: [0] }] };
const timeLimit = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
const timedOut = { status: "failed", code: "model_timeout" };

function fixture({ rawArchive = true } = {}) {
  const fake = serviceFake({ writes: true, capture: true, rawArchive });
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

const forgotten = "The lantern is stored beneath the western staircase.";
const kept = "Log small purchases in the blue notebook.";

async function withheldFixture({ forget = true } = {}) {
  const fake = serviceFake({ writes: true, capture: true, rawArchive: true, forgetting: {}, compliantCapturePrefilter: true });
  const key = await fake.storage.keys.userKey(scope.owner);
  const { shingles } = await fingerprintLegacyCapture(forgotten, key, coreFingerprintLabels);
  const fact = { ...scope, kind: "text", mode: "full", origin: "forget", actionId: "forget-lantern",
    text: { digests: await allDigests(forgotten, key), shingles, keyId: key.id } };
  fake.hooks.eligible = rows => rows.map((_, index) => index);
  fake.deps.config = { rawCapture: { onModelFailure: true }, deadlines: { extract: 10_000 } };
  const service = createMemoryService(fake.deps);
  const sources = [
    { id: "paraphrase", role: "user", content: "Where did the caretaker put the lamp? Under the west stairs.", occurredAtMs: 10 },
    { id: "plain", role: "user", content: kept, occurredAtMs: 20 },
  ];
  const address = { client: "client", sessionId: "withheld-session", eventId: "event" };
  assert.deepEqual(await service.enqueueCapture(scope, { ...address, messages: sources }), { status: "accepted" });
  if (forget) fake.seedFact(fact);
  // One candidate restates the forgotten text from the paraphrasing source; the other survives.
  fake.hooks.model = () => ({ items: [
    { content: forgotten, kind: "fact", confidence: 0.9, sourceIndices: [0] },
    { content: kept, kind: "fact", confidence: 0.9, sourceIndices: [1] },
  ] });
  fake.calls.length = 0;
  return { ...fake, run: options => service.runCapture(scope, address, options) };
}

for (const [label, fail] of [
  ["the host's time limit", (f, caller) => { f.hooks.embed = () => caller.abort(timeLimit()); }],
  ["a transient storage failure", f => { f.hooks.embed = () => { throw new CoreError("storage_busy"); }; }],
]) {
  test(`a capture that withheld a source closes after ${label}`, async () => {
    const f = await withheldFixture();
    const caller = new AbortController();
    fail(f, caller);
    const result = await f.run({ signal: caller.signal });
    assert.equal(result.status, "failed");
    assert.deepEqual(abandonedWith(f).map(({ retryable }) => retryable), [false]);
    assert.equal(callsOf(f, "capture.finish").length, 0);
  });
}

for (const forget of [true, false]) {
  test(`a key change before the last write ${forget ? "closes a capture that withheld a source" : "leaves the capture open"}`, async () => {
    const f = await withheldFixture({ forget });
    const signingKey = await crypto.subtle.importKey("raw", new TextEncoder().encode("rotated key"),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    f.hooks.embed = () => {
      f.hooks.userKey = async () => ({ id: "rotated-key", signingKey });
    };
    assert.deepEqual(await f.run(), { status: "failed", code: "fingerprint_key_mismatch" });
    assert.deepEqual(abandonedWith(f), [{ code: "fingerprint_key_mismatch", retryable: !forget }]);
    assert.equal(callsOf(f, "capture.finish").length, 0);
  });
}

test("a Raw fallback refused by an error that will not pass closes a capture whose extraction may retry", async () => {
  const f = fixture();
  await f.admit();
  f.hooks.model = () => {
    f.hooks.assertEligible = () => {
      f.hooks.assertEligible = undefined;
      throw new CoreError("suppressed");
    };
    throw new CoreError("provider_error");
  };
  assert.deepEqual(await f.run(), { status: "failed", code: "extraction_failed" });
  assert.deepEqual(abandonedWith(f), [{ code: "extraction_failed", retryable: false }]);
  assert.equal(callsOf(f, "raw.archive").length, 0);
});

test("without a Raw archive the host's time limit does not reopen a timed-out capture", async () => {
  const f = fixture({ rawArchive: false });
  await f.admit();
  const caller = new AbortController();
  f.hooks.model = () => {
    f.advance(10_000);
    caller.abort(timeLimit());
    return modelOutput;
  };
  assert.deepEqual(await f.run({ signal: caller.signal }), timedOut);
  assert.deepEqual(abandonedWith(f), [{ code: "model_timeout", retryable: false }]);
});
