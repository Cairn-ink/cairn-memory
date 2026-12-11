import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareCoreText, prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch } from "./storage-fixtures.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const source = { kind: "mcp", client: null, sessionId: null };
const contact = "The kiln phone is 202-555-0143.";
const legacyContact = "The kiln phone is 202-555-0144.";
const subjectText = "The office moved upstairs.";
const unrelated = "The kiln is inspected weekly.";
const noCandidates = { status: "skipped", reason: "no_candidates" };

async function fixture(t, duringProvider) {
  const file = scratch();
  let adapter;
  t.after(async () => {
    try { await adapter?.close(); } finally { file.remove(); }
  });
  adapter = await openSqliteAdapter(file.path, {
    capabilities: { semanticRetrieval: true, supersession: true, conflictEdges: true },
  });
  const { uow, memories, suppressions, conflicts } = adapter;
  let now = 1_700_000_000_000;
  const requests = [];
  const deps = {
    config: {},
    clock: { ...assemblyClock(), nowMs: () => ++now },
    tokens: { countTokens: () => 1 }, gate: { assertOpen() {} },
    embedder: { model: "fixture", dimensions: 2, async embed(texts) {
      return texts.map(() => Float32Array.of(0, 1));
    } },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
      requests.push(input.candidates.map(({ index, content }) => ({ index, content })));
      await duringProvider?.();
      return { transitions: duringProvider ? [{
        replacementIndex: 0, predecessorIndex: 0, evidenceIndices: [0], statementKind: "lasting_single_value",
        changeStated: "stated", predecessorRemainder: "none", relation: "contradicts", valueChange: "changed",
        adoption: "explicit",
      }] : [] };
    } },
  };
  const service = createMemoryService({ ...deps, storage: adapter });
  let writeRuns = 0;
  let conflictWrites = 0;
  const judgeService = createMemoryService({ ...deps, storage: { ...adapter,
    uow: { ...uow, run(owner, options, work) {
      if (!options.readOnly) writeRuns++;
      return uow.run(owner, options, work);
    } },
    conflicts: { ...conflicts, insert(...args) {
      conflictWrites++;
      return conflicts.insert(...args);
    } },
  } });

  // Insert pre-masking stored text via the memory port. Save masks new memories.
  async function insertStored(text, cosine) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const vector = Float32Array.of(cosine, Math.sqrt(1 - cosine ** 2));
    const { id, revision } = await uow.run(scope.owner, { pauseLock: true }, tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1, source,
      embedding: { model: "fixture", vector },
    }, [], ++now));
    return { id, revision };
  }

  async function writeTextFact(origin, input, marked) {
    const saved = await service.save(scope, input, source);
    assert.equal(saved.status, "saved");
    const { id, revision } = saved.item;
    if (origin === "forget") {
      assert.equal((await service.forget(scope, id, source, { expectedRevision: revision })).status, "forgotten");
    } else {
      const edited = await service.correct(scope, id, revision, "The kiln log is by the window.", source);
      assert.equal(edited.status, "saved");
    }
    const { passages } = await uow.run(scope.owner, { readOnly: true }, tx => suppressions.snapshot(tx, scope, {}));
    assert.deepEqual(passages.map(({ fact }) => [fact.origin, fact.kind, fact.text.maskedSpans]),
      [[origin, "text", marked ? 1 : undefined]]);
  }

  const probe = (target = scope) => uow.run(target.owner, { readOnly: true }, tx =>
    suppressions.hasMarkedTextFacts(tx, target));
  const forgetStored = async ({ id, revision }) => {
    assert.equal((await service.forget(scope, id, source, { expectedRevision: revision })).status, "forgotten");
  };
  const edges = ({ id }) => uow.run(scope.owner, { readOnly: true }, tx => conflicts.list(tx, scope, id));
  return { insertStored, writeTextFact, forgetStored, probe, requests, edges,
    judge: memory => judgeService.judgeRelations(scope, memory), writes: () => ({ writeRuns, conflictWrites }) };
}

for (const origin of ["forget", "edit"]) {
  test(`the probe finds a marked ${origin} fact in scope`, async t => {
    const { writeTextFact, probe } = await fixture(t);
    await writeTextFact(origin, contact, true);
    assert.equal(await probe(), true);
  });
}

test("the probe is false with only an original-text fact", async t => {
  const { writeTextFact, probe } = await fixture(t);
  await writeTextFact("forget", subjectText, false);
  assert.equal(await probe(), false);
});

test("the probe is false for another owner", async t => {
  const { writeTextFact, probe } = await fixture(t);
  await writeTextFact("forget", contact, true);
  assert.equal(await probe({ ...scope, owner: "other-owner" }), false);
});

test("the probe is false for another namespace of the same owner", async t => {
  const { writeTextFact, probe } = await fixture(t);
  await writeTextFact("forget", contact, true);
  assert.equal(await probe({ ...scope, namespace: "other-namespace" }), false);
});

test("the judge sends only the unrelated candidate after a masked-only match", async t => {
  assert.notEqual(prepareCoreText(legacyContact), prepareMemoryText(contact));
  assert.equal(prepareMemoryText(legacyContact), prepareMemoryText(contact));
  const { insertStored, writeTextFact, judge, requests } = await fixture(t);
  await insertStored(legacyContact, 0.60);
  await insertStored(unrelated, 0.48);
  const subject = await insertStored(subjectText, 1);

  assert.equal((await judge(subject)).status, "judged");
  assert.deepEqual(requests.splice(0), [[{ index: 0, content: legacyContact }, { index: 1, content: unrelated }]]);

  await writeTextFact("forget", contact, true);
  assert.equal((await judge(subject)).status, "judged");
  assert.deepEqual(requests, [[{ index: 0, content: unrelated }]]);
});

test("the judge skips a masked-only subject without sending a request", async t => {
  const { insertStored, writeTextFact, judge, requests } = await fixture(t);
  await insertStored(unrelated, 0.60);
  const subject = await insertStored(legacyContact, 1);
  assert.equal((await judge(subject)).status, "judged");
  assert.deepEqual(requests.splice(0), [[{ index: 0, content: unrelated }]]);

  await writeTextFact("edit", contact, true);
  assert.deepEqual(requests, []);
  const result = await judge(subject);
  assert.deepEqual(requests, []);
  assert.deepEqual(result, noCandidates);
});

test("the judge still reports a subject with an original-text match as stale", async t => {
  const { insertStored, writeTextFact, judge, requests } = await fixture(t);
  await insertStored(unrelated, 0.60);
  await writeTextFact("forget", subjectText, false);
  const subject = await insertStored(subjectText, 1);
  assert.deepEqual(await judge(subject), { status: "skipped", reason: "stale" });
  assert.deepEqual(requests, []);
});

for (const [description, original] of [["masked-only", false], ["original-text", true]]) {
  test(`subject: a ${description} forget during the provider call is stale without writes`, async t => {
    let forget;
    const { insertStored, writeTextFact, forgetStored, judge, requests, edges, writes } = await fixture(t, () => forget());
    await insertStored(unrelated, 0.60);
    const subject = await insertStored(original ? subjectText : legacyContact, 1);
    forget = original ? () => forgetStored(subject) : () => writeTextFact("forget", contact, true);

    const result = await judge(subject);
    assert.deepEqual(requests, [[{ index: 0, content: unrelated }]]);
    assert.deepEqual(result, { status: "skipped", reason: "stale" });
    assert.deepEqual(await edges(subject), []);
    assert.deepEqual(writes(), { writeRuns: 1, conflictWrites: 0 });
  });
}
