import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { MIGRATION_SCHEMA } from "../src/migrate/layout.mjs";
import { forgottenMemoryMarker, forgottenSharerReceiptDenial } from "../src/receipt-identity.mjs";
import { topicRegroupFixture } from "@cairn-ink/conformance/topics-regroup";
import { regroupTopics } from "@cairn-ink/core";
import test from "node:test";
import { DOCUMENT_CARD_ALIAS_CASES, RAW_ALIAS_CASES, SQLITE_REFORGET_CASES } from "@cairn-ink/conformance/document-card-alias";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const { title, run } of [...DOCUMENT_CARD_ALIAS_CASES, ...SQLITE_REFORGET_CASES]) {
  test(title, async t => {
    const { path, remove } = scratch();
    t.after(remove);
    const storage = await openSqliteAdapter(path, { capabilities: { documentCards: true, contextRead: true, placement: true } });
    try {
      const scope = { owner: "owner", namespace: null };
      const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
      const { documentCards, placement, contextRead, uow } = storage;
      const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
      const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
      const { readContext } = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
        contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
      const page = { limit: 10, cursor: null };
      const vector = Float32Array.of(1, 0, 0, 0);
      let prepared = false;
      let storedVector;
      async function extraReads(id, contentHash, visible, failures, reads) {
        if (!prepared) {
          const topic = await topicRegroupFixture({ ...storage, scope, regroup: regroupTopics }).topic("Records");
          const { indexRevision } = await read(tx => placement.catalog(tx, scope, page));
          await write(tx => placement.applyCardPlacement(tx, scope, { indexRevision, cards: [{ cardId: id, contentHash }] },
            { items: [{ cardId: id, parentIds: [topic.id] }] }));
          await write(tx => documentCards.putEmbedding(tx, scope, { scope, id, bodyRevision: 1 }, contentHash,
            { model: "fixture", vector, dimensions: vector.length }));
          const db = new DatabaseSync(path);
          try {
            storedVector = db.prepare("SELECT * FROM cairn_document_card_vectors").get();
          } finally {
            db.close();
          }
          prepared = true;
        }
        const { assembly } = await readContext(set, { query: "alder", types: ["card"], intent: "current" });
        reads.set("assembly", assembly);
        const backlog = await read(tx => documentCards.embeddingBacklog(tx, set,
          { model: "other", dimensions: vector.length, limit: 10 }));
        reads.set("backlog", backlog.cards);
        const topics = await read(tx => placement.list(tx, scope, page));
        const result = await read(tx => contextRead.cardVector(tx, set, vector, "fixture", 10, {}));
        for (const [key, count] of Object.entries({
          topic: topics.items[0]?.cardCount ?? 0, vector: result.rows.length,
          eligible: result.coverage.eligible, embedded: result.coverage.embedded,
          assembly: assembly.items.length, backlog: backlog.cards.length,
        })) {
          if (count !== Number(visible)) failures.push(key + "=" + count);
        }
      }
      await run(storage, scope.owner, (client, session) => storage.hashSessionKey(scope, client, session), extraReads,
        async (kind, client) => olderStore(path, kind, client, storedVector));
    } finally {
      await storage.close();
    }
  });
}

// Keep the real erase's exact key. Isolate one surviving client record at a
// time in another namespace so a second source cannot mask a missing query.
function olderStore(path, kind, client, storedVector) {
  const db = new DatabaseSync(path);
  try {
    const run = (sql, ...args) => db.prepare(sql).run(...args);
    // Current erase evicts the vector too. Restore it to test older read-time masking.
    run("INSERT OR REPLACE INTO cairn_document_card_vectors VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ...Object.values(storedVector));
    const at = { client, sessionId: "mcp-save:report", messageId: "report" };
    const key = JSON.stringify(client);
    const other = JSON.stringify("other");
    assert.equal(run("DELETE FROM cairn_legacy_denials WHERE fingerprint = ?", forgottenMemoryMarker(at)).changes, 1);
    assert.deepEqual(db.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE fingerprint LIKE 'forgotten-memory:%'")
      .all().map(row => row.fingerprint), [forgottenSharerReceiptDenial(at)]);
    run("DELETE FROM cairn_raw_messages WHERE client_key = ?", key);
    run("DELETE FROM cairn_raw_anchors WHERE client_key = ?", key);
    run("DELETE FROM cairn_capture_claims WHERE client_key = ?", key);
    assert.equal(db.prepare("SELECT 1 FROM cairn_raw_messages WHERE client_key = ?").get(key), undefined);

    if (kind === "Raw elsewhere" || kind === "other owner only") {
      run("INSERT INTO cairn_raw_messages VALUES (?, ?, ?, '1', '2', 'user', 'note', 1)",
        kind === "Raw elsewhere" ? "owner" : "someone", other, key);
    } else if (kind === "lineage") {
      run("INSERT INTO cairn_raw_anchors VALUES ('owner', ?, 'tag', ?, 'session', 'hash', '')", key, other);
    } else if (kind === "capture claim") {
      run(`INSERT INTO cairn_capture_claims (owner_id, namespace_key, client_key, event_key, session_key, payload_digest, status)
        VALUES ('owner', ?, ?, '1', '2', 'digest', 'done')`, other, key);
    } else if (kind === "migrated privacy") {
      run("INSERT INTO cairn_migrated_raw_privacy VALUES ('owner', ?, ?, 'uuid', 'hash', 'null')", other, key);
    } else if (kind === "consent" || kind === "rawControls") {
      db.exec(MIGRATION_SCHEMA);
      run("INSERT INTO cairn_migration VALUES (1, 'migration', 1, 'digest', 3, ?, 'proof')",
        JSON.stringify({ [kind]: [{ owner_id: "owner", client }] }));
    } else if (kind === "session" || kind === "window") {
      const fact = kind === "session" ? { kind, session: { client, sessionKeyHash: "hash" } } : { kind, client };
      run("INSERT INTO cairn_suppression_facts VALUES ('owner', ?, 'slot', 'id', 'inc', '1', 1, '1', ?)",
        other, JSON.stringify(fact));
    } else if (kind === "card source" || kind === "amendment") {
      run(`INSERT INTO cairn_document_cards VALUES ('owner', ?, 'other', 'manual', NULL, NULL, NULL,
        NULL, 1, 1, 1, 1, NULL, 'purged', 'removed')`, other);
      if (kind === "card source") {
        run("INSERT INTO cairn_document_card_sources VALUES ('owner', ?, 'other', 0, ?, '1', '2', NULL, NULL)", other, key);
      } else {
        run(`INSERT INTO cairn_document_card_amendments VALUES ('owner', ?, 'other', 'a', 1, '2010-01-01',
          ?, '1', '2', NULL, NULL, 'purged', 'removed')`, other, key);
      }
    } else if (["memory source", "withdrawn span", "withdrawn receipt"].includes(kind)) {
      const receipt = { client, sessionId: "other", messageId: "note", role: "user", occurredAtMs: 1 };
      const body = kind === "memory source" ? { source: { client } } :
        kind === "withdrawn span" ? { withdrawnRawSpans: [{ ...receipt, start: 0, end: 1 }] } : {};
      run("INSERT INTO cairn_memories VALUES ('owner', ?, 'm', 1, 1, 1, 0, 0, 'hash', NULL, ?)", other, JSON.stringify(body));
      if (kind === "withdrawn receipt") {
        run("INSERT INTO cairn_receipts VALUES ('owner', ?, 'm', 1, ?, NULL, ?)", other,
          JSON.stringify([client, receipt.sessionId, receipt.messageId]), JSON.stringify(receipt));
        run("INSERT INTO cairn_legacy_denials VALUES ('owner', ?, ?)", other, forgottenSharerReceiptDenial(receipt));
      }
    }
  } finally {
    db.close();
  }
}

for (const { title, run } of RAW_ALIAS_CASES) {
  test(title, async t => {
    const { path, remove } = scratch();
    t.after(remove);
    const storage = await openSqliteAdapter(path);
    try {
      await run(storage, "owner", "other");
    } finally {
      await storage.close();
    }
  });
}
