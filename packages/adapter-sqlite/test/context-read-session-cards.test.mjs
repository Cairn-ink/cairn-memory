import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runCase } from "@cairn-ink/conformance";
import { CONTEXT_READ_SESSION_CARDS_CASES } from "@cairn-ink/conformance/context-read-session-cards";
import { openSqliteAdapter } from "../src/index.mjs";
import { registerSessionCardDiagnostics } from "../../../tools/testing/session-card-diagnostics.qualification.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

function factoryFor() {
  return {
    name: "sqlite-session-cards",
    async open({ capabilities }) {
      const file = scratch();
      try {
        const adapter = await openSqliteAdapter(file.path, { capabilities, now: () => 1, monotonicMs: () => 0 });
        return { adapter, nativeErrorMap: {}, busyNativeCodes: [], embeddingDimensions: null, sessionRefs: "hashed",
          harness: { seedFact: (_owner, fact) => seedFact(adapter, fact) },
          async close() {
            try { await adapter.close(); }
            finally { file.remove(); }
          },
        };
      } catch (error) {
        file.remove();
        throw error;
      }
    },
  };
}

for (const candidate of CONTEXT_READ_SESSION_CARDS_CASES) {
  test(`${candidate.id} ${candidate.title}`, async () => {
    assert.equal(await runCase(factoryFor(), candidate), null);
  });
}

registerSessionCardDiagnostics(openSqliteAdapter);

test("the session lookup reads cards by id and receipts by Memory, with or without statistics", async () => {
  const file = scratch();
  try {
    const adapter = await openSqliteAdapter(file.path, { capabilities: { contextRead: true, documentCards: true } });
    const prepare = DatabaseSync.prototype.prepare;
    /** @type {string[]} */
    const prepared = [];
    try {
      DatabaseSync.prototype.prepare = function (/** @type {string} */ text, ...rest) {
        prepared.push(text);
        return prepare.call(this, text, ...rest);
      };
      const lookup = adapter.documentCards?.cardsForMemorySessions;
      assert.equal(typeof lookup, "function");
      assert.deepEqual(await adapter.uow.run("owner", { readOnly: true }, tx =>
        lookup.call(adapter.documentCards, tx, { owner: "owner", namespace: "personal\0" }, ["memory"], ["card"])), []);
    } finally {
      DatabaseSync.prototype.prepare = prepare;
      await adapter.close();
    }
    const [statement, ...others] = prepared.filter(text => text.includes("cairn_document_card_sources AS s"));
    assert.equal(others.length, 0);
    assert.equal(typeof statement, "string");
    const db = new DatabaseSync(file.path);
    try {
      const plan = () => db.prepare("EXPLAIN QUERY PLAN " + statement).all("owner", "personal\0", "[]", "[]")
        .map(({ detail }) => String(detail));
      const bounded = (/** @type {string} */ label) => {
        const steps = plan();
        assert.ok(steps.includes("SEARCH s USING PRIMARY KEY (owner_id=? AND namespace_key=? AND card_id=? AND ordinal=?)"),
          label + ": " + steps.join("; "));
        assert.ok(steps.some(step => /^SEARCH r USING (COVERING )?INDEX \S+ \(owner_id=\? AND namespace_key=\? AND memory_id=\?\)$/u.test(step)),
          label + ": " + steps.join("; "));
        assert.ok(!steps.some(step => /^SCAN (r|s)\b/u.test(step)), label + ": " + steps.join("; "));
      };
      bounded("without statistics");
      // Statistics like these, from a store with a few hundred session cards, favor the address index.
      db.exec("ANALYZE");
      db.exec(`DELETE FROM sqlite_stat1;
        INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES
          ('cairn_receipts', 'cairn_context_receipts_by_source', '140 140 140 2'),
          ('cairn_receipts', 'sqlite_autoindex_cairn_receipts_2', '140 140 140 1 1'),
          ('cairn_receipts', 'cairn_receipts', '140 140 140 1 1'),
          ('cairn_document_card_sources', 'cairn_document_card_source_address', '480 480 480 480 4 1 1'),
          ('cairn_document_card_sources', 'cairn_document_card_sources', '480 480 480 1 1');
        ANALYZE sqlite_schema;`);
      bounded("with statistics");
    } finally {
      db.close();
    }
  } finally {
    file.remove();
  }
});
