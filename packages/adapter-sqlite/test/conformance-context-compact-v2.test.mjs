import assert from "node:assert/strict";
import test from "node:test";
import { CONTEXT_READ_COMPACT_V2_CASES, DOCUMENT_CARD_FOR_MEMORIES_CASES, runCase } from "@cairn-ink/conformance";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

async function openFixture(capabilities, onPrepare) {
  const { path, remove } = scratch();
  let storage;
  try {
    storage = await openStorage(path);
    const { port } = storage;
    const adapter = createSqliteAdapter({
      ...storage,
      port: onPrepare ? (tx, owner, options, work) => port(tx, owner, options, db => work({
        prepare(sql) {
          onPrepare(db, sql);
          return db.prepare(sql);
        },
        exec: db.exec,
        get isTransaction() { return db.isTransaction; },
      })) : port,
    }, { capabilities });
    return {
      adapter, nativeErrorMap: {}, busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "hashed",
      harness: { seedFact: (_owner, fact) => seedFact(adapter, fact) },
      async close() {
        try { await adapter.close(); }
        finally { remove(); }
      },
    };
  } catch (error) {
    try { await storage?.close(); }
    finally { remove(); }
    throw error;
  }
}

const factory = { name: "SQLite compact context", open: ({ capabilities }) => openFixture(capabilities) };
for (const candidate of [...DOCUMENT_CARD_FOR_MEMORIES_CASES, ...CONTEXT_READ_COMPACT_V2_CASES]) {
  test(`${candidate.id} ${candidate.title}`, async t => {
    const reason = await runCase(factory, candidate);
    if (reason !== null) t.skip(reason);
  });
}

test("linked card lookup uses the SQLite memory binding index", async t => {
  const scope = { owner: "owner", namespace: null };
  const memory = { id: "bound-memory", revision: 1 };
  const body = "Details from the original log.";
  const plans = [];
  const f = await openFixture({ documentCards: true }, (db, sql) => {
    if (sql.includes("AS memoryId") && sql.includes("cairn_document_card_memories")) {
      plans.push(db.prepare("EXPLAIN QUERY PLAN " + sql).all(scope.owner, JSON.stringify(scope.namespace), memory.id));
    }
  });
  try {
    const { uow, documentCards } = f.adapter;
    await uow.run(scope.owner, { pauseLock: true }, tx => documentCards.put(tx, scope, {
      id: "field-log", scope, title: "Field log", body, origin: "manual", contentHash: sha256(body),
      sourceMessage: null, date: null, sourceMemories: [memory], sentences: [], stale: [],
    }));
    const links = await uow.run(scope.owner, { readOnly: true }, tx => documentCards.cardsForMemories(tx, scope, [memory.id]));
    assert.deepEqual(links, [{ memoryId: memory.id, cardId: "field-log" }]);
    assert.equal(plans.length, 1);
    const plan = plans[0].map(({ detail }) => detail).join("\n");
    t.diagnostic(plan);
    assert.match(plan, /SEARCH m USING (?:COVERING )?INDEX cairn_document_card_memory_binding/u);
  } finally {
    await f.close();
  }
});
