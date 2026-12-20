import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { freshTitle, hiddenIsland, hiddenText, hiddenTitle, instrument, page, rawText,
  verifyRegroupMaskGuard, visibleIsland } from "../../adapter-sqlite/test/regroup-mask-guard-cases.mjs";

const skip = !process.env.CORE_PG_TEST_URL;
const source = { kind: "mcp", client: null, sessionId: null };
const vector = Float32Array.from({ length: 1536 }, (_, index) => Number(index === 0));
const rowTables = ["topics", "topic_edges", "topic_title_sources", "topic_title_card_provenance",
  "memory_topics", "memory_placements", "card_topics", "card_placements", "topic_index_state"];

test("Postgres regroup writer verdict guard", { skip, timeout: 900_000 }, async t => {
  // fingerprint.mjs loads the passage scanner through text.mjs.
  const hook = instrument();
  const [pg, { runOperation }, { migrationDatabase }, { topicRegroupFixture }, api, { buildDocumentCard },
    { REGROUP_MASK_ENTRIES: entries, REGROUP_MASK_OWNERS: owners }, { sha256Hex }] = await Promise.all([
    import("../src/index.mjs"), import("../src/uow.mjs"), import("./migration-database.mjs"),
    import("@cairn-ink/conformance/topics-regroup"), import("../../core/src/index.mjs"),
    import("../../core/src/routing/index.mjs"), import("../src/regroup-mask-cache.mjs"),
    import("../../core/src/privacy/fingerprint.mjs"),
  ]).finally(() => hook.deregister());
  const db = await migrationDatabase(t);
  const uow = pg.createPostgresUnitOfWork(db.source);
  const options = { lineageSecret: randomUUID() };
  const documentCards = pg.createPostgresDocumentCardStore({ ...options, fingerprintKeys: () => [] });
  const placement = pg.createPostgresTopicStore({ ...options, documentCards, fingerprintKeys: () => [] });
  const memories = pg.createPostgresMemoryStore(options);
  const suppressions = pg.createPostgresSuppressionStore(options);
  const { raw } = pg.createPostgresRawPorts(options);
  let sequence = 0;

  async function ownerFixture() {
    const scope = { owner: "regroup-guard-" + sequence++, namespace: null };
    const { owner } = scope;
    await db.pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await db.pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
    const read = action => uow.run(owner, { readOnly: true }, action);
    const write = action => uow.run(owner, { pauseLock: true }, action);
    const store = topicRegroupFixture({ scope, uow, placement, memories, regroup: api.regroupTopics, embeddingDimensions: 1536 });
    async function fileReceipt(title, name, content, islandTitle) {
      const address = { client: "fixture", sessionId: "workshop", messageId: title };
      const textHash = "sha256:" + (await api.coreDigest(name)).value;
      const { id: memoryId, revision } = await write(async tx => {
        assert.equal((await raw.archive(tx, { ...address, scope, eventId: title, payloadDigest: await sha256Hex(content) },
          [{ id: title, role: "user", content, occurredAtMs: 1 }])).archived, 1);
        return memories.insert(tx, scope, {
          text: name, textHash, source, origin: "explicit", kind: "fact", confidence: 1,
          embedding: { model: "fixture", vector },
        }, [{ ...address, role: "user", occurredAtMs: 1 }], 2);
      });
      const { createdTopics } = await store.file({ memoryId, revision }, {
        parentIds: [], newL1: { title, parentL2Ids: [], ...(islandTitle && { newL2Title: islandTitle }) },
      });
      return { id: createdTopics.find(({ level }) => level === "L1").id, memoryId,
        island: createdTopics.find(({ level }) => level === "L2")?.id };
    }
    const hidden = await fileReceipt(hiddenTitle, hiddenText, rawText, hiddenIsland);
    const anchor = await fileReceipt("Shared tools", "The shared shelves carry supplies.", "The shelves carry spare trays.", visibleIsland);
    const fresh = await fileReceipt(freshTitle, "The studio team wrote a new plan.", "The team drafted a workshop plan.");

    async function addReceiptCard() {
      const sourceMessage = { client: "fixture", sessionId: "workshop", messageId: hiddenTitle };
      const { client, sessionId, messageId } = sourceMessage;
      const { card: routed } = await buildDocumentCard({ id: messageId, role: "user", content: rawText, occurredAtMs: 1 },
        { scope, client, canonicalSessionKey: JSON.stringify([client, sessionId]) });
      assert.ok(routed);
      const title = "Studio reference card";
      const body = "The studio keeps its equipment instructions near the door.";
      const contentHash = "sha256:" + await sha256Hex(body);
      await write(async tx => {
        const card = { id: routed.id, contentHash, scope, origin: "router", title, body, date: null, sourceMessage,
          sourceMemories: [{ id: hidden.memoryId, revision: 1 }], sentences: [], stale: [] };
        assert.equal((await documentCards.put(tx, scope, card)).status, "inserted");
        const { indexRevision } = await placement.catalog(tx, scope, page);
        await placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId: card.id, contentHash }] },
          { items: [{ cardId: card.id, parentIds: [], newL1: { title, parentL2Ids: [] } }] });
      });
      assert.ok((await store.snapshot()).topics.some(topic => topic.title === title && topic.members === 1));
    }

    async function mark(spelling, { preserveIndex = false } = {}) {
      const digest = await api.hostedV1Digest(spelling);
      const fact = { ...scope, kind: "text", origin: "forget", mode: "exact", actionId: digest.value,
        text: { digests: [digest], maskedSpans: 1 } };
      const incarnation = await sha256Hex(api.factIncarnationBody(fact));
      const { created } = await write(async tx => {
        if (preserveIndex) await runOperation(tx, async (query, run) => {
          const { rows: [state] } = await query("SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner]);
          run.indexStart = BigInt(state.index_revision);
        });
        return suppressions.writeFact(tx, fact, incarnation);
      });
      assert.equal(created, true);
    }

    async function rows({ ignoreIndex = false } = {}) {
      const byTable = Object.fromEntries(await Promise.all(rowTables.map(async table => [table,
        (await db.pool.query(`SELECT to_jsonb(t) AS data, xmin::text, ctid::text FROM ${table} t
          WHERE user_id = $1 ORDER BY to_jsonb(t)::text`, [owner])).rows])));
      if (!ignoreIndex) {
        byTable.coreIndex = (await db.pool.query("SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner])).rows;
      }
      return byTable;
    }
    const withoutIndex = ({ coreIndex: _revision, ...other }) => other;
    async function protectedRows() {
      const ids = new Set([hidden.id, hidden.memoryId, hidden.island]);
      return Object.fromEntries(Object.entries(withoutIndex(await rows())).map(([table, entries]) => [table,
        entries.filter(({ data }) => [data.id, data.parent_id, data.child_id, data.topic_id, data.memory_id]
          .some(id => ids.has(id)))]));
    }
    const readTopics = () => read(async tx => ({
      catalog: await placement.catalog(tx, scope, page),
      list: await placement.list(tx, scope, page),
      hidden: await placement.members(tx, scope, hidden.id, { ...page, projection: "hosted" }),
      island: await placement.members(tx, scope, hidden.island, { ...page, projection: "hosted" }),
    }));
    // The copy runs in batches so that each statement stays well inside the 30 s statement timeout, which still
    // applies. A single 16k-row INSERT INTO memories spends its time updating the memories indexes (hnsw, pgroonga),
    // and on a busy CI runner it can take more than 30 s on its own.
    const fillBatch = 4096;
    async function fillCapacity(count) {
      const prefix = owner + "-archive-copy-";
      await write(tx => runOperation(tx, async query => {
        for (let first = 1; first <= count; first += fillBatch) {
          const last = Math.min(count, first + fillBatch - 1);
          await query(`INSERT INTO memories
            (id, user_id, text, kind, text_hash, embedding, embedding_model, source_kind, confidence, origin)
            SELECT $5::text || n, user_id, 'archive inventory record ' || n, kind,
              'sha256:' || encode(sha256(convert_to('archive inventory record ' || n, 'UTF8')), 'hex'),
              embedding, embedding_model, source_kind, confidence, origin
            FROM memories CROSS JOIN generate_series($3::int, $4::int) AS n WHERE user_id = $1 AND id = $2`,
          [owner, anchor.memoryId, first, last, prefix]);
          await query(`INSERT INTO core_memory_receipts
            (user_id, memory_id, client, session_id, message_id, role, occurred_at, core_occurred_at_ms)
            SELECT user_id, $5::text || n, client, session_id, message_id, role, occurred_at, core_occurred_at_ms
            FROM core_memory_receipts CROSS JOIN generate_series($3::int, $4::int) AS n
            WHERE user_id = $1 AND memory_id = $2`,
          [owner, anchor.memoryId, first, last, prefix]);
          await query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
            SELECT $1, $4::text || n, 1, 'filed' FROM generate_series($2::int, $3::int) AS n`,
          [owner, first, last, prefix]);
          await query(`INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision)
            SELECT $1, $4::text || n, $5, 1 FROM generate_series($2::int, $3::int) AS n`,
          [owner, first, last, prefix, anchor.id]);
        }
      }));
      // Refresh planner statistics after the bulk copy, as autovacuum does on a live table. The case that fills
      // capacity checks that an oversized refresh prepares its verdicts outside the writer; it is not a query-plan
      // or timing test. Without statistics a freshly filled table gets a plan picked blind (a nested loop that
      // rescans this owner's index range for each member), so a single statement can cross the transaction's
      // statement timeout depending on when autoanalyze happens to start. Large-owner query timing is measured
      // separately, on tables that have statistics.
      await db.pool.query("ANALYZE memories, core_memory_receipts, memory_placements, memory_topics");
    }
    return { scope, uow, placement, memories, regroup: api.regroupTopics, mark, addReceiptCard, rows, withoutIndex,
      protectedRows, readTopics, snapshot: store.snapshot, hidden: hidden.id, hiddenParent: hidden.island,
      hiddenMemory: hidden.memoryId, fresh: fresh.id, otherOwner: ownerFixture, fillCapacity,
      receiptChecks: async () => (await db.pool.query("SELECT count(*)::int AS n FROM core_memory_receipts WHERE user_id = $1", [owner])).rows[0].n,
    };
  }

  await verifyRegroupMaskGuard(t, ownerFixture, { entries, owners });
});
