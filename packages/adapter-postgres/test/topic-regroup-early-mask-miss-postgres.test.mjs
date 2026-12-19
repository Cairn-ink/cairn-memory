import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import {
  freshTitle, hiddenIsland, hiddenText, hiddenTitle, markedText, rawText, runFixture, visibleIsland,
} from "../../adapter-sqlite/test/regroup-mask-guard-cases.mjs";
import { factIncarnationBody, hostedV1Digest, regroupTopics } from "../../core/src/index.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import {
  createPostgresMemoryStore, createPostgresRawPorts, createPostgresSuppressionStore,
  createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { isRegroupMaskMiss } from "../src/regroup-mask-cache.mjs";
import { runOperation } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// Keep setup, the injected write, the model send and refreshes out of the apply traces.
function traceApplies(source, uow, traces) {
  return { async run(owner, options, work) {
    if (options.readOnly || options.pauseLock) return uow.run(owner, options, work);
    const trace = { statements: [] };
    traces.push(trace);
    const writer = createPostgresUnitOfWork({ async connect() {
      const connection = await source.connect();
      return { ...connection, query(sql, values) {
        trace.statements.push(sql);
        return connection.query(sql, values);
      } };
    } });
    try { return await writer.run(owner, options, work); }
    catch (error) {
      trace.error = error;
      throw error;
    }
  } };
}

async function fixture({ pool, source }, owner) {
  const scope = { owner, namespace: null };
  const options = { lineageSecret: randomUUID() };
  const uow = createPostgresUnitOfWork(source);
  const write = work => uow.run(owner, { pauseLock: true }, work);
  const placement = createPostgresTopicStore({ ...options, fingerprintKeys: () => [] });
  const memories = createPostgresMemoryStore(options);
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts(options);
  const store = topicRegroupFixture({ uow, scope, placement, memories, regroup: regroupTopics, embeddingDimensions: 1536 });
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const hidden = await store.topic(hiddenTitle, { text: hiddenText, newIsland: hiddenIsland });
  const anchor = await store.topic("Shared tools", { newIsland: visibleIsland });
  const fresh = await store.topic(freshTitle);
  const address = { client: "fixture", sessionId: "workshop", messageId: hiddenTitle };
  await write(async tx => {
    const event = { ...address, scope, eventId: hiddenTitle, payloadDigest: await sha256Hex(rawText) };
    const message = { id: hiddenTitle, role: "user", content: rawText, occurredAtMs: 1 };
    assert.equal((await raw.archive(tx, event, [message])).archived, 1);
  });

  const linkReceipt = memoryId => pool.query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role) VALUES ($1, $2, $3, $4, $5, 'user')`,
  [owner, memoryId, address.client, address.sessionId, address.messageId]);
  await linkReceipt(hidden.memoryId);
  assert.deepEqual((await store.members(hidden.id)).items.map(item => item.id), [hidden.memoryId]);

  async function mark(spelling) {
    const digest = await hostedV1Digest(spelling);
    const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: digest.value,
      text: { digests: [digest], maskedSpans: 1 } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await write(async tx => {
      // Keep the index fixed so only the masking context invalidates the refresh.
      await runOperation(tx, async (query, run) => {
        const { rows: [state] } = await query("SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner]);
        run.indexStart = BigInt(state.index_revision);
      });
      assert.equal((await suppressions.writeFact(tx, fact, incarnation)).created, true);
    });
  }
  await mark(markedText);
  assert.deepEqual((await store.members(hidden.id)).items, []);

  async function regroup(inject) {
    const traces = [];
    const outcome = await runFixture({
      scope, placement, memories, regroup: regroupTopics, fresh: fresh.id, uow: traceApplies(source, uow, traces),
    }, { beforeLock: (step, attempt) => step === "apply" && attempt === 1 ? inject() : undefined });
    const [failed] = traces;
    assert.ok(isRegroupMaskMiss(failed.error), "The first apply failed with a marked miss");
    assert.ok(failed.statements.some(sql => sql.includes("pg_advisory_xact_lock")));
    assert.ok(failed.statements.some(sql => sql.includes("core_suppression_facts")));
    assert.ok(failed.statements.includes("ROLLBACK"));
    assert.doesNotMatch(failed.statements.join("\n"), /\b(?:INSERT|UPDATE|DELETE|MERGE|COMMIT)\b/iu);
    return { ...outcome, traces };
  }
  return { store, hidden, anchor, fresh, mark, linkReceipt, regroup };
}

const evidenceTables = /\b(?:topic_title_sources|raw_messages|core_memory_receipts)\b/giu;
const touched = trace => [...new Set(trace.statements.join("\n").match(evidenceTables))].sort();

test("Postgres regroup checks the prepared masking context before reading evidence", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  await t.test("a new masked fact misses before title or receipt SQL and the retry applies", async () => {
    const f = await fixture(db, "early-fact");
    const { result, attempts, traces } = await f.regroup(() => f.mark("An unrelated delivery code is [REDACTED]."));
    assert.deepEqual(touched(traces[0]), [], "A changed masking context must miss before title-source or receipt queries");
    assert.deepEqual(attempts, { send: 1, apply: 2 });
    assert.deepEqual(touched(traces[1]), ["core_memory_receipts", "raw_messages", "topic_title_sources"]);
    assert.ok(traces[1].statements.includes("COMMIT"));
    assert.equal(result.status, "applied");
    assert.equal(result.topicsChanged, 1);
    const after = await f.store.snapshot();
    assert.deepEqual(after.topics.find(topic => topic.id === f.fresh.id).parentIds, [f.anchor.islandId]);
    assert.ok(after.topics.every(topic => topic.id !== f.hidden.id));
    assert.ok(after.modeBasis.topics.some(topic => topic.id === f.hidden.id && topic.members === 1));
    assert.deepEqual((await f.store.members(f.hidden.id)).items, []);
  });

  await t.test("unchanged facts and ring still miss on a new masked receipt for the proposed member", async () => {
    const f = await fixture(db, "late-receipt");
    const before = await f.store.snapshot();
    const { result, attempts, traces } = await f.regroup(() => f.linkReceipt(f.fresh.memoryId));
    assert.deepEqual(touched(traces[0]), ["core_memory_receipts", "raw_messages", "topic_title_sources"]);
    assert.deepEqual(attempts, { send: 1, apply: 1 });
    assert.deepEqual(result, { status: "failed", mode: "join", error: { code: "topic_index_moved", retryable: true } });
    const after = await f.store.snapshot();
    assert.equal(after.indexRevision, before.indexRevision);
    assert.deepEqual(after.modeBasis.topics.find(topic => topic.id === f.fresh.id).parentIds, []);
    assert.deepEqual((await f.store.members(f.fresh.id)).items, []);
  });
});
