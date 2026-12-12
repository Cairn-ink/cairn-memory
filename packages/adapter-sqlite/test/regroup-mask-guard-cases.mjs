import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";

export const page = { limit: 50, cursor: null };
export const hiddenText = "The confidential kiln checklist lives in the blue cabinet.";
export const hiddenTitle = "Private kiln checklist";
export const hiddenIsland = "Private kiln workshop";
export const visibleIsland = "Shared studio";
export const freshTitle = "New studio plan";
export const rawText = "The kiln contact is fixture@example.net.";
export const markedText = "The kiln contact is [REDACTED].";

const runs = new AsyncLocalStorage();

const probeKey = Symbol.for("cairn.test.regroup-mask-guard");
globalThis[probeKey] = (kind = "comparisons") => {
  const measured = runs.getStore();
  if (measured?.[kind]) measured[kind][measured.step]++;
};

export function instrument() {
  const anchors = new Map([
    ["/privacy/withholds.mjs", [
      ["const outcome = await compare(texts, legacyTexts, inputs, skips);", "comparisons"],
    ]],
    ["/privacy/legacy-passages.mjs", [
      ["const variants = maskedComparisonTexts(raw, undefined, workLimit);", "comparisons"],
      ["const stream = new StreamingSha256();", "passageScans"],
    ]],
    ["/adapter-sqlite/src/topics.mjs", [
      ["return prepared.projection;", "preparedProjections"],
    ]],
    ["/adapter-sqlite/src/raw-facts.mjs", [
      ["if (facts.length === 0) return false;", "originalReceiptChecks"],
      ["const texts = facts.map(({ fact }) => fact).filter(fact => fact.kind === \"text\");",
        "originalReceiptChecks", "if (facts.length) "],
    ]],
    ["/adapter-postgres/src/regroup-mask-cache.mjs", [
      ["const verdict = compare();", "preparedCardPassageScans"],
    ]],
  ]);
  return registerHooks({
    load(url, context, next) {
      const loaded = next(url, context);
      const probes = [...anchors].find(([path]) => url.endsWith(path))?.[1];
      if (!probes) return loaded;
      let source = Buffer.from(loaded.source).toString();
      for (const [anchor, kind, condition = ""] of probes) {
        const call = `${condition}globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(probeKey))})](${JSON.stringify(kind)}); `;
        assert.equal(source.split(anchor).length, 2);
        source = source.replace(anchor, call + anchor);
      }
      return { ...loaded, source };
    },
  });
}

const moved = { status: "failed", mode: "join", error: { code: "topic_index_moved", retryable: true } };
const zero = { status: "applied", mode: "join", topicsChanged: 0, islandsCreated: 0, islandsRenamed: 0, islandsDeleted: 0 };
const changed = { ...zero, topicsChanged: 1 };

export async function runFixture(f, { beforeLock, duringModel, noOffer = false, decline = false, large = false } = {}) {
  const attempts = { send: 0, apply: 0 };
  const comparisons = { send: 0, apply: 0, read: 0 };
  const originalReceiptChecks = { send: 0, apply: 0, read: 0 };
  const passageScans = { send: 0, apply: 0, read: 0 };
  const preparedCardPassageScans = { send: 0, apply: 0, read: 0 };
  const preparedProjections = { send: 0, apply: 0, read: 0 };
  const requests = [];
  const diagnostics = [];
  const uow = { async run(owner, options, work) {
    const step = options.readOnly ? "read" : options.pauseLock ? "send" : "apply";
    if (step !== "read") {
      const attempt = ++attempts[step];
      await runs.exit(() => beforeLock?.(step, attempt));
    }
    return runs.run({ comparisons, originalReceiptChecks, passageScans, preparedCardPassageScans, preparedProjections, step },
      () => f.uow.run(owner, options, work));
  } };
  const end = Date.now() + 900_000;
  const deadline = {
    check() { assert.ok(Date.now() < end); },
    expired: () => Date.now() >= end,
    remainingMs: () => end - Date.now(),
  };
  const result = await f.regroup({ uow, scope: f.scope, placement: f.placement, memories: f.memories,
    newTopicIds: noOffer ? undefined : [f.fresh], ...(large && { deadline }),
    gate: { async assertOpen() {} }, onDiagnostic: event => diagnostics.push(event),
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(stage, request, { startSend }) {
      assert.equal(stage, "regroup");
      requests.push(request.input);
      const output = await startSend(async () => {
        const topic = request.input.topics.find(({ title }) => title === freshTitle);
        const destination = request.input.islands.find(({ title }) => title === visibleIsland);
        assert.ok(topic && destination);
        return { assignments: decline ? [] : [{ t: topic.id, p: [destination.id] }], newIsland: null };
      });
      await runs.exit(() => duringModel?.());
      return output;
    } },
  });
  assert.deepEqual([comparisons.send, comparisons.apply], [0, 0], "All writers only look up masked verdicts");
  assert.deepEqual(diagnostics, [], "The internal miss stays out of diagnostics");
  return { result, attempts, comparisons, originalReceiptChecks, passageScans, preparedCardPassageScans, preparedProjections, requests };
}

const viewBytes = value => JSON.stringify(value, (_key, value) => typeof value === "bigint" ? value.toString() : value);

async function assertHidden(f) {
  const view = await f.readTopics();
  const bytes = viewBytes(view);
  for (const secret of [hiddenTitle, hiddenIsland, hiddenText, f.hiddenMemory]) {
    assert.equal(bytes.includes(secret), false, "Topic reads withhold hidden evidence");
  }
  const snapshot = await f.snapshot();
  assert.ok(snapshot.topics.every(({ id }) => id !== f.hidden));
  assert.ok(snapshot.islands.every(({ id }) => id !== f.hiddenParent));
  assert.ok(snapshot.modeBasis.topics.some(({ id }) => id === f.hidden));
}

export async function verifyRegroupMaskGuard(t, makeFixture, { entries, owners }) {
  for (const lane of ["model", "prelock"]) {
    await t.test(`a masked forget in ${lane} survives deferral and recovery`, async t => {
      const f = await makeFixture(t);
      const before = await f.rows();
      const beforeHidden = await f.protectedRows();
      const initial = viewBytes(await f.readTopics());
      assert.ok(initial.includes(hiddenTitle) && initial.includes(f.hiddenMemory));
      let afterForget;
      async function forget() {
        await f.mark(markedText, { preserveIndex: lane === "prelock" });
        afterForget = await f.rows();
      }
      const outcome = await runFixture(f, lane === "model" ? { duringModel: forget } :
        { beforeLock: (step, attempt) => step === "apply" && attempt === 1 ? forget() : undefined });
      assert.deepEqual(outcome.result, moved, "The old proposal cannot apply against a newly hidden member");
      assert.deepEqual(await f.rows(), afterForget, "Regroup made no writes after the forget");
      if (lane === "prelock") assert.deepEqual(afterForget, before);
      else assert.deepEqual(f.withoutIndex(afterForget), f.withoutIndex(before));
      await assertHidden(f);
      const recovery = await runFixture(f, { noOffer: true });
      assert.deepEqual(recovery.result, changed);
      assert.deepEqual(recovery.requests[0].topics, outcome.requests[0].topics);
      assert.deepEqual(await f.protectedRows(), beforeHidden);
      await assertHidden(f);
    });
  }

  for (const lane of ["model", "prelock"]) {
    await t.test(`an unrelated marked fact in ${lane} keeps receipt scans out of writers`, async t => {
      const f = await makeFixture(t);
      await f.addReceiptCard?.();
      await f.mark("The unrelated drying rack is [REDACTED].", { preserveIndex: true });
      const inject = () => f.mark("An unrelated delivery code is [REDACTED].", { preserveIndex: true });
      const outcome = await runFixture(f, lane === "model" ? { duringModel: inject } :
        { beforeLock: (step, attempt) => step === "apply" && attempt === 1 ? inject() : undefined });
      const { attempts, comparisons, originalReceiptChecks, passageScans, preparedCardPassageScans, preparedProjections } = outcome;
      t.diagnostic(JSON.stringify({ attempts, comparisons, originalReceiptChecks, passageScans, preparedCardPassageScans, preparedProjections }));
      assert.deepEqual(outcome.result, changed);
      assert.deepEqual(outcome.attempts, { send: 1, apply: lane === "model" ? 1 : 2 });
      assert.deepEqual([outcome.originalReceiptChecks.send, outcome.originalReceiptChecks.apply], [0, 0],
        "The writer does not run original receipt text comparisons");
      assert.deepEqual([outcome.passageScans.send, outcome.passageScans.apply], [0, 0],
        "The writer does not scan legacy text passages");
      assert.ok(outcome.comparisons.read > 0, "The read-only refresh computes masked comparisons");
      if (f.addReceiptCard) {
        assert.ok(outcome.passageScans.read > 0, "The read-only refresh scans the card source");
        assert.ok(preparedCardPassageScans.read > 0, "A prepared Postgres read scans the card's Raw source on a cache miss");
        assert.deepEqual([preparedCardPassageScans.send, preparedCardPassageScans.apply], [0, 0]);
      } else {
        assert.ok(outcome.originalReceiptChecks.read > 0, "The read-only refresh computes original receipt comparisons");
        assert.deepEqual(outcome.preparedProjections, { send: 1, apply: 2, read: 0 },
          "A matching SQLite writer reuses the read-only projection for both apply checks");
      }
    });
  }

  for (const stepToMiss of ["send", "apply"]) {
    await t.test(`persistent ${stepToMiss} invalidation releases the writer and keeps the batch pending`, async t => {
      const f = await makeFixture(t);
      await f.mark(markedText, { preserveIndex: true });
      const before = await f.rows();
      const { result, attempts, requests } = await runFixture(f, { async beforeLock(step, attempt) {
        if (step === stepToMiss) await f.mark(`Unrelated alpine workshop equipment ${attempt} [REDACTED].`, { preserveIndex: true });
      } });
      assert.deepEqual(result, moved);
      assert.deepEqual(attempts, stepToMiss === "send" ? { send: 3, apply: 0 } : { send: 1, apply: 3 });
      assert.deepEqual(await f.rows(), before, "Deferral leaves topic and index state byte-identical");
      await assertHidden(f);
      const later = await runFixture(f, { noOffer: true });
      assert.deepEqual(later.result, changed);
      assert.deepEqual(later.requests, requests);
    });
  }

  await t.test("an owner keeps an oversized refresh while other owners regroup", async t => {
    const f = await makeFixture(t);
    await f.fillCapacity(entries + 1);
    await f.mark("The unrelated station contact is [REDACTED].", { preserveIndex: true });
    assert.ok(await f.receiptChecks() > entries);
    const cold = { read: 0 };
    await runs.run({ comparisons: cold, step: "read" }, () => f.snapshot());
    assert.ok(cold.read > entries, "One refresh evaluates more verdicts than the retained owner limit");
    const outcome = await runFixture(f, { large: true, async beforeLock(step, attempt) {
      if (step !== "apply" || attempt !== 1) return;
      for (let index = 0; index <= owners; index++) {
        const other = await f.otherOwner();
        await other.mark("The unrelated station contact is [REDACTED].", { preserveIndex: true });
        const otherRun = await runFixture(other);
        assert.deepEqual(otherRun.result, changed);
        assert.ok(otherRun.comparisons.read > 0);
      }
    } });
    assert.deepEqual(outcome.result, changed);
    assert.deepEqual(outcome.attempts, { send: 1, apply: 1 });
    assert.ok(outcome.comparisons.read > entries, "The refresh computes verdicts outside the writer");
  });

  await t.test("an unmarked no-op retains its join request and exact stored rows", async t => {
    const f = await makeFixture(t);
    const rows = await f.rows();
    const baseline = await f.snapshot();
    const outcome = await runFixture(f, { decline: true });
    assert.deepEqual(outcome.result, zero);
    assert.deepEqual(outcome.comparisons, { send: 0, apply: 0, read: 0 });
    assert.equal(outcome.requests.length, 1);
    assert.deepEqual(outcome.requests[0], {
      nameLanguage: "English",
      topics: [{ id: "t0", title: freshTitle, members: 1 }],
      islands: baseline.islands.map(({ title }, index) => ({ id: "i" + index.toString(36), title })),
      newIslands: 1,
    });
    assert.deepEqual(await f.rows(), rows);
  });
}
