import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { CoreError, coreDigest, factIncarnationBody } from "../../core/src/index.mjs";
import {
  createPostgresDocumentCardStore, createPostgresSuppressionStore, createPostgresTopicStore, createPostgresUnitOfWork,
  createRawVisibility, query, readVisibility, selectMemory,
} from "../src/index.mjs";
import { selectMemory as internalSelectMemory } from "../src/memory-rows.mjs";
import { readVisibility as internalReadVisibility } from "../src/memory-visibility.mjs";
import { createRawVisibility as internalCreateRawVisibility } from "../src/raw-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("the public evidence readers are the internal Postgres functions", () => {
  assert.equal(createRawVisibility, internalCreateRawVisibility);
  assert.equal(readVisibility, internalReadVisibility);
  assert.equal(selectMemory, internalSelectMemory);
});

test("public evidence readers apply the same policy on the live query during card apply", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const { run } = createPostgresUnitOfWork(source);
  const owner = "owner";
  const scope = { owner, namespace: null };
  const client = "fixture-client";
  const deniedText = "Sand the cabinet doors";
  const allowedText = "Paint the workshop shelves";
  const deniedDigest = await coreDigest(deniedText);
  const allowedDigest = await coreDigest(allowedText);
  const vector = [1, ...Array(1535).fill(0)];
  const receipt = { client, sessionId: "open", messageId: "message", role: "user", occurredAtMs: null };
  const persisted = {
    ...receipt, ref: { type: "raw", namespace: null, id: "raw-open" }, content: allowedText, score: 0,
  };
  const derived = { ...persisted, content: deniedText };
  const withheld = { ...persisted, ref: { ...persisted.ref, id: "raw-withheld" }, sessionId: "withheld" };
  const card = {
    id: "workshop", scope, origin: "manual", title: "Workshop", body: allowedText, contentHash: allowedDigest.value,
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
  };
  const topicId = "workshop-topic";
  const rawVisibility = createRawVisibility({ lineageSecret: "fixture-secret" });
  const suppressions = createPostgresSuppressionStore();
  const cards = createPostgresDocumentCardStore();

  async function readEvidence(liveQuery, owner) {
    const denied = await selectMemory(liveQuery, owner, null, "denied");
    const allowed = await selectMemory(liveQuery, owner, null, "allowed");
    const otherOwner = await selectMemory(liveQuery, "other", null, "denied");
    const otherNamespace = await selectMemory(liveQuery, owner, JSON.stringify("project\0workshop"), "denied");
    const missing = await selectMemory(liveQuery, owner, null, "missing");
    const visibility = await readVisibility(liveQuery, owner);
    const checked = await visibility.check([denied, allowed], true);
    const raw = await rawVisibility(liveQuery, owner, [client]);
    const visibleSegments = await raw.visibleBatch([persisted, derived, withheld]);
    return { denied, otherOwner, otherNamespace, missing, checked, visibleSegments, sessions: JSON.parse(raw.sessions) };
  }

  let inside;
  const placement = createPostgresTopicStore({
    documentCards: {
      async readFileableCards(liveQuery, requestedOwner, ids) {
        assert.equal(requestedOwner, owner);
        assert.deepEqual(ids, [card.id]);
        let timer;
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new CoreError("statement_timeout")), 5_000);
        });
        try {
          inside = await Promise.race([readEvidence(liveQuery, requestedOwner), deadline]);
        } finally {
          clearTimeout(timer);
        }
        const memoryVisible = inside.checked.some(({ memory, hidden }) => memory.id === "allowed" && !hidden);
        return new Map(memoryVisible && inside.visibleSegments.includes(persisted) ? [[card.id, card.contentHash]] : []);
      },
    },
  });

  await pool.query("INSERT INTO users (id) VALUES ($1), ('other')", [owner]);
  const items = [{ cardId: card.id, parentIds: [topicId] }];
  await run(owner, {}, async tx => {
    const liveQuery = (sql, values) => query(tx, sql, values);
    // Keep the evidence uncommitted through apply so the callback must see this transaction's writes.
    await liveQuery(`INSERT INTO memories (user_id, id, text, text_hash, kind, embedding, embedding_model,
      source_kind, created_at, updated_at, core_digests)
      VALUES ($1, 'denied', $2, $3, 'fact', $6, 'fixture', 'plugin', to_timestamp(1), to_timestamp(2), $7),
        ($1, 'allowed', $4, $5, 'fact', $6, 'fixture', 'plugin', to_timestamp(1), to_timestamp(2), $8)`,
    [owner, deniedText, deniedDigest.value, allowedText, allowedDigest.value, JSON.stringify(vector),
      JSON.stringify([deniedDigest]), JSON.stringify([allowedDigest])]);
    await liveQuery(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role)
      VALUES ($1, 'allowed', $2, $3, $4, $5)`, [owner, client, receipt.sessionId, receipt.messageId, receipt.role]);
    for (const { ref, sessionId, messageId, role, content } of [persisted, withheld]) {
      await liveQuery(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`, [owner, ref.id, client, sessionId, messageId, role, content]);
    }
    for (const detail of [
      { kind: "text", mode: "exact", text: { digests: [deniedDigest] } },
      { kind: "session", session: { client, sessionId: withheld.sessionId } },
    ]) {
      const fact = { ...scope, origin: "forget", actionId: detail.kind, ...detail };
      const incarnation = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
      assert.equal((await suppressions.writeFact(tx, fact, incarnation)).created, true);
    }
    await liveQuery("INSERT INTO topics (user_id, id, level, title, title_key) VALUES ($1, $2, 1, 'Workshop', 'workshop')",
      [owner, topicId]);
    assert.equal((await cards.put(tx, scope, card)).status, "inserted");

    const outside = await readEvidence(liveQuery, owner);
    assert.deepEqual(outside.denied, {
      memory: {
        id: "denied", scope, text: deniedText, textHash: `sha256:${deniedDigest.value}`, kind: "fact", origin: "inferred",
        confidence: 1, revision: 1, source: { kind: "plugin", client: null, sessionId: null },
        createdAtMs: 1_000, updatedAtMs: 2_000, updatedAtUs: 2_000_000n,
        embedding: { model: "fixture", vector }, historical: false,
      },
      digests: [deniedDigest], sourceKind: "plugin", createdAtUs: 1_000_000n,
    });
    assert.equal(outside.otherOwner, null);
    assert.equal(outside.otherNamespace, null);
    assert.equal(outside.missing, null);
    assert.deepEqual(outside.checked.map(({ memory, hidden, evidence }) => [memory.id, hidden, evidence]),
      [["denied", true, []], ["allowed", false, [receipt]]]);
    assert.deepEqual(outside.visibleSegments, [persisted]);
    assert.deepEqual(outside.sessions, [{ client, session_id: withheld.sessionId }]);

    const { indexRevision } = await placement.catalog(tx, scope, { cursor: null, limit: 10 });
    assert.equal(inside, undefined);
    const result = await placement.applyCardPlacement(tx, scope, {
      indexRevision, cards: [{ cardId: card.id, contentHash: card.contentHash }],
    }, { items });
    assert.deepEqual(result.placed, [{ cardId: card.id, topicIds: [topicId] }]);
    assert.deepEqual(inside, outside);
  });
});
