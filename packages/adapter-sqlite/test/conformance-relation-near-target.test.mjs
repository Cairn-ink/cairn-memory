import assert from "node:assert/strict";
import { test } from "node:test";
import { NEAR_DUPLICATE_DISTANCE } from "@cairn-ink/core";
import { RELATION_NEAR_TARGET_CASES, runCase } from "@cairn-ink/conformance";
import { cosineDistance } from "../../adapter-memory/src/cosine.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

function withNearMatches(memories) {
  return {
    ...memories,
    async readWritePolicy(tx, scope, batch, source, mode, editId, options) {
      const policy = await memories.readWritePolicy(tx, scope, batch, source, mode, editId);
      if (options?.nearDuplicate === false || !batch.some(query => query.embedding)) return policy;
      // SQLite supplies exact matches. Add near matches from its real rows for the service test.
      const page = await memories.exportPage(tx, scope, { cursor: null, limit: 10 });
      assert.equal(page.nextCursor, null);
      const matches = policy.matches.map((exact, position) => {
        const query = batch[position];
        if (!query.embedding) return exact;
        const near = [];
        for (const row of page.items) {
          if (row.id === editId || row.historical || !row.embedding ||
              exact.some(match => match.kind === "stored" && match.id === row.id)) continue;
          const distance = cosineDistance(query.embedding, row.embedding.vector);
          if (distance === undefined || distance > NEAR_DUPLICATE_DISTANCE) continue;
          near.push({ kind: "stored", match: "near", id: row.id, revision: row.revision,
            writeTimeUs: row.updatedAtUs, distance });
        }
        return [...exact, ...near.sort((a, b) => a.distance - b.distance)];
      });
      return { ...policy, matches };
    },
  };
}

function factory(owner) {
  return {
    name: "sqlite",
    async open({ capabilities }) {
      const { path, remove } = scratch();
      let storage;
      try {
        storage = await openStorage(path);
        const sqlite = createSqliteAdapter(storage, { capabilities });
        const adapter = {
          ...sqlite,
          capabilities: { ...sqlite.capabilities, nearDuplicate: true },
          memories: withNearMatches(sqlite.memories),
        };
        return {
          adapter,
          embeddingDimensions: null,
          sessionRefs: "hashed",
          harness: {
            hashSessionKey: (client, sessionId) => sqlite.hashSessionKey({ owner: owner(), namespace: null }, client, sessionId),
            seedFact(factOwner, fact) {
              assert.equal(factOwner, fact.owner);
              return seedFact(sqlite, fact);
            },
            dump() {
              return sqlite.uow.run(owner(), { readOnly: true }, tx => storage.port(tx, tx.owner, {}, db =>
                JSON.parse(JSON.stringify([
                  "cairn_memories", "cairn_supersessions", "cairn_conflicts", "cairn_index_revisions",
                ].map(table => db.prepare(`SELECT * FROM ${table}`).all())))));
            },
          },
          async close() {
            try { await sqlite.close(); }
            finally { remove(); }
          },
        };
      } catch (error) {
        try { await storage?.close(); }
        finally { remove(); }
        throw error;
      }
    },
  };
}

for (const testCase of RELATION_NEAR_TARGET_CASES) {
  test(`sqlite ${testCase.id} ${testCase.title}`, async () => {
    let owner;
    const reason = await runCase(factory(() => owner), {
      ...testCase,
      run(ctx) {
        owner = ctx.owner;
        return testCase.run(ctx);
      },
    });
    assert.equal(reason, null);
  });
}
