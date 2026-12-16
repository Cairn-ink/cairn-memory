import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { capabilities } from "../../core/src/capabilities.mjs";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { prepareCoreText, prepareMemoryText } from "../../core/src/privacy/text.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { buildFactStorage } from "../src/facts.mjs";
import {
  createPostgresConflictEdgeStore, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresSupersessionStore, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const otherOwner = { ...scope, owner: "other-owner" };
const otherNamespace = { ...scope, namespace: "other-namespace" };
const source = { kind: "mcp", client: null, sessionId: null };
const contact = "The kiln phone is 202-555-0143.";
const legacyContact = "The kiln phone is 202-555-0144.";
const unrelated = "The kiln is inspected weekly.";
const dimensions = 1536;

function vectorAt(cosine) {
  const vector = new Float32Array(dimensions);
  vector[0] = cosine;
  vector[1] = Math.sqrt(1 - cosine ** 2);
  return vector;
}

async function fixture(t) {
  const { pool, source: connection } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [scope.owner, otherOwner.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true), ($2, true)",
    [scope.owner, otherOwner.owner]);

  const options = { allowNonNullNamespace: true };
  const uow = createPostgresUnitOfWork(connection);
  const memories = createPostgresMemoryStore({ ...options, nearDuplicate: false });
  const suppressions = createPostgresSuppressionStore(options);
  const storage = {
    name: "postgres", uow, memories, suppressions,
    ...createPostgresMemoryReads(options), ...createPostgresMemoryCandidates(options),
    pause: createPostgresPauseStore(), supersession: createPostgresSupersessionStore(options),
    conflicts: createPostgresConflictEdgeStore(options),
    capabilities: capabilities({ embeddingRequiredOnInsert: true, semanticRetrieval: true,
      supersession: true, conflictEdges: true }),
  };
  let now = 1_700_000_000_000;
  const requests = [];
  const service = createMemoryService({
    storage, config: {},
    clock: { ...assemblyClock(), nowMs: () => ++now },
    tokens: { countTokens: () => 1 }, gate: { assertOpen() {} },
    embedder: { model: "fixture", dimensions, async embed(texts) {
      return texts.map(() => vectorAt(0));
    } },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, async call(_stage, { input }) {
      requests.push(input.candidates.map(({ index, content }) => ({ index, content })));
      return { transitions: [] };
    } },
  });

  async function writeTextFact(target, origin, input, marked) {
    const saved = await service.save(target, input, source);
    assert.equal(saved.status, "saved");
    const { id, revision } = saved.item;
    if (origin === "forget") {
      assert.equal((await service.forget(target, id, source, { expectedRevision: revision })).status, "forgotten");
    } else {
      const edited = await service.correct(target, id, revision, "The kiln log is by the window.", source);
      assert.equal(edited.status, "saved");
    }
    const { passages } = await uow.run(target.owner, { readOnly: true }, tx => suppressions.snapshot(tx, target, {}));
    assert.deepEqual(passages.map(({ fact }) => [fact.origin, fact.kind, fact.text.maskedSpans]),
      [[origin, "text", marked ? 1 : undefined]]);
  }

  // Insert pre-masking stored text via the memory port. Save masks new memories.
  async function insertStored(text, cosine) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id, revision } = await uow.run(scope.owner, { pauseLock: true }, tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1, source,
      embedding: { model: "fixture", vector: vectorAt(cosine) },
    }, [], ++now));
    return { id, revision };
  }

  const probe = target => uow.run(target.owner, { readOnly: true }, tx => suppressions.hasMarkedTextFacts(tx, target));
  const writeMarkedFact = async () => {
    const fact = { ...scope, actionId: "marked-control", kind: "text", origin: "edit", mode: "exact",
      text: { digests: [await coreDigest(prepareMemoryText(contact))], maskedSpans: 1 } };
    return uow.run(scope.owner, { pauseLock: true }, tx => suppressions.writeFact(tx, fact, "0".repeat(64)));
  };
  return { pool, writeTextFact, writeMarkedFact, probe, insertStored, requests,
    judge: memory => service.judgeRelations(scope, memory) };
}

test("the probe finds a marked forget fact only in its owner and namespace", migrationDbTest, async t => {
  const { writeTextFact, probe } = await fixture(t);
  await writeTextFact(scope, "forget", contact, true);
  assert.equal(await probe(scope), true);
  assert.equal(await probe(otherOwner), false);
  assert.equal(await probe(otherNamespace), false);
});

test("the probe finds a marked edit fact in a named namespace", migrationDbTest, async t => {
  const { writeTextFact, probe } = await fixture(t);
  await writeTextFact(otherNamespace, "edit", contact, true);
  assert.equal(await probe(otherNamespace), true);
  assert.equal(await probe(scope), false);
});

test("the probe is false with only an original-text fact", migrationDbTest, async t => {
  const { writeTextFact, probe } = await fixture(t);
  await writeTextFact(scope, "forget", "The office moved upstairs.", false);
  assert.equal(await probe(scope), false);
});

test("the judge sends only the unrelated candidate after a masked-only match", migrationDbTest, async t => {
  assert.notEqual(prepareCoreText(legacyContact), prepareMemoryText(contact));
  assert.equal(prepareMemoryText(legacyContact), prepareMemoryText(contact));
  const { insertStored, writeTextFact, judge, requests } = await fixture(t);
  await insertStored(legacyContact, 0.60);
  await insertStored(unrelated, 0.48);
  const subject = await insertStored("The office moved upstairs.", 1);

  assert.equal((await judge(subject)).status, "judged");
  assert.deepEqual(requests.splice(0), [[{ index: 0, content: legacyContact }, { index: 1, content: unrelated }]]);

  await writeTextFact(scope, "forget", contact, true);
  assert.equal((await judge(subject)).status, "judged");
  assert.deepEqual(requests, [[{ index: 0, content: unrelated }]]);
});

test("the judge runs above the snapshot limit when the owner has no marked text facts", migrationDbTest, async t => {
  const { pool, writeMarkedFact, probe, insertStored, judge, requests } = await fixture(t);
  await insertStored(unrelated, 0.60);
  const subject = await insertStored("The office moved upstairs.", 1);
  const expectedRequest = [[{ index: 0, content: unrelated }]];
  const smallOwnerResult = await judge(subject);
  assert.equal(smallOwnerResult.status, "judged");
  assert.deepEqual(requests.splice(0), expectedRequest);

  const factCount = 4097;
  const facts = await Promise.all(Array.from({ length: factCount }, async (_, i) => {
    const digest = await coreDigest(`Unrelated workshop note ${i + 1}.`);
    const { slot, slotHash, body } = await buildFactStorage({
      ...scope, actionId: "unmarked-bulk", kind: "text", origin: "forget", mode: "exact", text: { digests: [digest] },
    });
    return { epoch: i + 1, slot, slot_hash: slotHash, body: JSON.parse(body) };
  }));
  const { rowCount } = await pool.query(`WITH inserted AS (
    INSERT INTO core_suppression_facts
      (user_id, fact_id, slot, slot_hash, incarnation, action_id, epoch, origin, kind, mode, body)
    SELECT $1, 'unmarked-' || epoch, slot, slot_hash, repeat('0', 64), 'unmarked-bulk',
      epoch, 'forget', 'text', 'exact', body
    FROM jsonb_to_recordset($2::jsonb) AS f(epoch bigint, slot text, slot_hash text, body jsonb)
    RETURNING user_id, fact_id, body #> '{text,digests,0}' AS digest
  )
  INSERT INTO core_fact_digests (user_id, fact_id, alg, value, pipeline, redaction_version, key_id, label)
  SELECT user_id, fact_id, digest->>'alg', digest->>'value', digest->>'pipeline',
    (digest->>'redactionVersion')::integer, digest->>'keyId', digest->>'pipeline' FROM inserted`,
  [scope.owner, JSON.stringify(facts)]);
  assert.equal(rowCount, factCount);
  await pool.query("UPDATE core_owner_state SET fact_epoch = $2 WHERE user_id = $1", [scope.owner, factCount]);
  assert.equal(await probe(scope), false);
  assert.deepEqual(await judge(subject), smallOwnerResult);
  assert.deepEqual(requests.splice(0), expectedRequest);

  assert.equal((await writeMarkedFact()).created, true);
  assert.equal(await probe(scope), true);
  await assert.rejects(judge(subject), { code: "ineligible" });
  assert.deepEqual(requests, []);
});
