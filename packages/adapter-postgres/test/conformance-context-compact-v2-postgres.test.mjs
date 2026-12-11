import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import { CONTEXT_READ_COMPACT_V2_CASES, DOCUMENT_CARD_FOR_MEMORIES_CASES, runCase } from "@cairn-ink/conformance";
import { capabilities, factIncarnationBody } from "@cairn-ink/core";
import {
  createPostgresDocumentCardStore, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresSuppressionStore, createPostgresUnitOfWork, query,
} from "../src/index.mjs";
import { contextReadStore } from "./memory-context-read-fixture.mjs";
import { migrationDatabase } from "./migration-database.mjs";

const options = { skip: process.env.CORE_PG_TEST_URL ? false : "CORE_PG_TEST_URL is not set", timeout: 120_000 };
const hash = text => createHash("sha256").update(text).digest("hex");

// Extend the memory projection fixture with card evidence from the actual card store.
function withCardEvidence(base, documentCards, memories) {
  return {
    ...base,
    async snapshotState(tx, _readSet, types) {
      const memory = await memories.committedIndexRevision(tx);
      return [{ memory, ...(types.includes("card") && { card: memory }) }];
    },
    async evidence(tx, readSet, refs, intent) {
      const memories = await base.evidence(tx, readSet, refs.filter(({ type }) => type === "memory"), intent);
      let next = 0;
      return Promise.all(refs.map(async ref => {
        if (ref.type === "memory") return memories[next++];
        const card = await documentCards.get(tx, ref.scope, ref.id);
        if (!card) return null;
        const { rows: [version] } = await query(tx, `SELECT (extract(epoch FROM updated_at) * 1000000)::bigint AS revision
          FROM document_cards WHERE user_id = $1 AND scope_id = user_id AND id = $2`, [ref.scope.owner, ref.id]);
        const revision = Number(version.revision);
        return { type: "card", lineageStamp: null, item: {
          type: "card", ref: { ...ref, revision, bodyRevision: revision }, title: card.title, body: card.body,
          state: "active", origin: card.origin, triggerMemoryRefs: card.sourceMemories.map(link =>
            ({ ...link, type: "memory", scope: ref.scope })), bindings: [], support: {}, qualification: {}, provenance: {},
        } };
      }));
    },
  };
}

function postgresFactory(t) {
  return {
    name: "Postgres compact context",
    async open({ capabilities: requested }) {
      const { pool, source } = await migrationDatabase(t);
      const uow = createPostgresUnitOfWork(source);
      const key = randomBytes(32);
      const hashSessionKey = (client, sessionId) => createHmac("sha256", key).update(JSON.stringify([client, sessionId])).digest("hex");
      const memoryOptions = { hashSessionKey, nearDuplicate: false };
      const memories = createPostgresMemoryStore(memoryOptions);
      const reads = createPostgresMemoryReads(memoryOptions);
      const candidates = createPostgresMemoryCandidates(memoryOptions);
      const suppressions = createPostgresSuppressionStore({ ...memoryOptions, sessionRefs: "plain" });
      const documentCards = createPostgresDocumentCardStore({ hashSessionKey, sessionKey: hashSessionKey });
      const adapter = { name: "postgres", uow, memories, ...reads, ...candidates, suppressions, documentCards,
        pause: createPostgresPauseStore(),
        capabilities: capabilities({ documentCards: true, contextRead: requested.contextRead === true, embeddingRequiredOnInsert: true }),
      };
      return {
        adapter, sessionRefs: "plain", embeddingDimensions: 1536, nativeErrorMap: {}, busyNativeCodes: [],
        timeoutMs: 30_000,
        harness: {
          async seedOwners(owner, otherOwner) {
            await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, otherOwner]);
            await pool.query(`INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled)
              VALUES ($1, true, true), ($2, true, true)`, [owner, otherOwner]);
            if (requested.contextRead) adapter.contextRead = withCardEvidence(
              contextReadStore({ owner, namespace: null }, memories, candidates.lexical, reads.hydrate), documentCards, memories);
          },
          seedFact: (owner, fact) => uow.run(owner, {}, tx => suppressions.writeFact(tx, fact, hash(factIncarnationBody(fact)))),
        },
        async close() {},
      };
    },
  };
}

for (const candidate of [...DOCUMENT_CARD_FOR_MEMORIES_CASES, ...CONTEXT_READ_COMPACT_V2_CASES]) {
  test(`${candidate.id} ${candidate.title}`, options, async t => {
    const result = await runCase(postgresFactory(t), { ...candidate, async run(ctx) {
      await ctx.harness.seedOwners(ctx.owner, ctx.otherOwner);
      return candidate.run(ctx);
    } });
    assert.equal(result, null);
  });
}

test("linked card lookup probes the partial Postgres source memories GIN index", options, async t => {
  const { pool, source } = await migrationDatabase(t);
  const owner = "owner";
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query(`INSERT INTO document_cards
    (user_id, scope_id, id, content_hash, title, body, origin, source_memories, sentences, stale)
    SELECT $1, $1, 'card-' || n, 'hash', 'Field log', 'Details', 'manual',
      jsonb_build_array(jsonb_build_object('id', 'memory-' || n, 'revision', 1)), '[]', '[]'
    FROM generate_series(1, 24000) AS n`, [owner]);
  await pool.query("VACUUM ANALYZE document_cards");

  const probes = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, query(sql, values) {
        if (sql.includes('AS "memoryId"') && sql.includes("document_cards")) probes.push({ sql, values });
        return connection.query(sql, values);
      } };
    },
  });
  const cards = createPostgresDocumentCardStore();
  const links = await uow.run(owner, { readOnly: true }, tx => cards.cardsForMemories(tx, { owner, namespace: null },
    ["memory-200", "memory-15000", "missing"]));
  assert.deepEqual(links.sort((a, b) => a.memoryId.localeCompare(b.memoryId)), [
    { memoryId: "memory-15000", cardId: "card-15000" }, { memoryId: "memory-200", cardId: "card-200" },
  ]);
  assert.equal(probes.length, 1);
  const [{ sql, values }] = probes;
  const { rows } = await pool.query("EXPLAIN (ANALYZE, BUFFERS) " + sql, values);
  const plan = rows.map(row => row["QUERY PLAN"]).join("\n");
  t.diagnostic(plan);
  assert.match(plan, /Bitmap Index Scan on document_cards_source_memories_idx/u);
});
