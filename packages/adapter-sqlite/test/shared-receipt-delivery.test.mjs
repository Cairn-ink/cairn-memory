import assert from "node:assert/strict";
import test from "node:test";
import { dirname, join } from "node:path";
import { checkDelivery } from "../../adapter-memory/test/fixtures/shared-receipt-delivery.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { readMigrationInput } from "../src/legacy/migration-input.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { receiptAddressDenial } from "../src/receipt-identity.mjs";
import { editFixture, scratch } from "./legacy/fixtures.mjs";
import { coreScope, createLegacyBackup, legacyVisible, migratedVisible, project, service, sha256 } from "./migration-fixtures.mjs";
import { seedLiveMigration } from "./migration-live-fixtures.mjs";

const survivor = "Surviving synthetic memory";
const capabilities = { documentCards: true, contextRead: true, contextRawRead: true };
const source = { kind: "mcp", client: null, sessionId: null };
const marker = receipt => "forgotten-memory:" + receiptAddressDenial(receipt);
const legacyMarker = ({ client, sessionId, messageId, role }) =>
  "rs1:a:" + sha256(JSON.stringify(["receipt-source-address-v1", client, sessionId, messageId, role]));
const shared = { client: "manual", sessionId: "shared-session", messageId: "shared-message", role: "user" };
const keys = scope => [scope.owner, JSON.stringify(scope.namespace)];

function evidence(db, scope, id, receipt) {
  const row = db.prepare(`SELECT json_extract(r.body, '$.legacy.excerpt') AS bodyExcerpt, i.excerpt AS inspectExcerpt
    FROM cairn_receipts r JOIN cairn_inspect_receipts i USING (owner_id, namespace_key, memory_id, ordinal)
    WHERE owner_id = ? AND namespace_key = ? AND memory_id = ?`).get(...keys(scope), id);
  const has = fingerprint => !!db.prepare(`SELECT 1 FROM cairn_legacy_denials
    WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?`).get(...keys(scope), fingerprint);
  const state = db.prepare(`SELECT json_extract(source_evidence, '$.forgottenReceiptRepair') AS done
    FROM cairn_migration`).get();
  return { row: row && { ...row }, legacy: has(legacyMarker(receipt)), native: has(marker(receipt)), done: state.done };
}

async function withStorage(filename, fn) {
  const storage = await openSqliteAdapter(filename, { capabilities });
  try { return await fn(storage); }
  finally { await storage.close(); }
}

async function assertWithheld(filename, expected) {
  await withStorage(filename, async storage => {
    const visible = await migratedVisible(storage);
    assert.deepEqual(visible, expected);
    const { scope, id } = visible.find(row => row.text === survivor);
    const result = await service(storage).inspect(scope, { memoryId: id });
    assert.deepEqual(result.receipts, []);
  });
}

test("native SQLite forget withholds the sharer's receipt", async t => {
  await withStorage(join(scratch(t), "native.sqlite"), storage => checkDelivery(t, storage));
});

for (const layout of [29, 48, 53]) test(`layout ${layout} drops the shared receipt before publishing cutover`, async t => {
  const { input } = await seedLiveMigration(scratch(t), layout);
  const expected = await legacyVisible(input.path);
  await createLegacyBackup(input);
  const first = await migrateLegacyStore(input);
  const { id, scope } = expected.find(row => row.text === survivor);
  const state = editFixture(input.destination, db => evidence(db, scope, id, shared));
  assert.deepEqual(state, { row: undefined, legacy: true, native: true, done: 1 });
  assert.ok(first.withheldReceipts > 0);
  assert.deepEqual(await migrateLegacyStore(input), first);
  await assertWithheld(input.destination, expected);
  assert.deepEqual(await migrateLegacyStore(input), first);
  await assertWithheld(input.destination, expected);
});

// Build the previously published shape: the archived receipt was copied and
// attested by the old projection, which did not pass the legacy withheld set.
async function oldStore(t) {
  const directory = scratch(t);
  const { input, live } = await seedLiveMigration(directory, 29);
  const legacy = editFixture(input.path, db => {
    const { receipt_key } = db.prepare("SELECT receipt_key FROM receipts WHERE event_id = ?").get(shared.messageId);
    const original = db.prepare("SELECT * FROM suppressed WHERE fingerprint IN (?, ?)")
      .all(legacyMarker(shared), "rs1:i:" + receipt_key);
    assert.equal(original.length, 2);
    for (const row of original) db.prepare("DELETE FROM suppressed WHERE fingerprint = ?").run(row.fingerprint);
    return original;
  });
  await createLegacyBackup(input);
  const first = await migrateLegacyStore(input);
  const scope = coreScope(live.namespace);
  const id = live.memory.id;
  const receipt = editFixture(input.destination, db => {
    const body = JSON.parse(db.prepare("SELECT body FROM cairn_receipts WHERE memory_id = ?").get(id).body);
    assert.ok(body.legacy.spans.length);
    return body;
  });
  editFixture(input.path, db => {
    const put = db.prepare("INSERT INTO suppressed VALUES (?, ?, ?, ?)");
    for (const row of legacy) put.run(row.owner_id, row.scope, row.project_id, row.fingerprint);
    put.run(live.namespace.ownerId, live.namespace.scope, live.namespace.projectId ?? "", legacyMarker(receipt));
  });
  const replay = { ...input, backupDirectory: join(directory, "replay-backup") };
  await createLegacyBackup(replay);
  const { logicalDigest } = readMigrationInput(replay);
  editFixture(input.destination, db => {
    db.prepare(`UPDATE cairn_migration SET source_digest = ?,
      source_evidence = json_set(json_remove(source_evidence, '$.forgottenReceiptRepair'), '$.receiptAddressRepair', 1)`).run(logicalDigest);
    const put = db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)");
    put.run(...keys(scope), legacyMarker(receipt));
    put.run(...keys(scope), receiptAddressDenial(receipt));
    for (const row of legacy) put.run(...keys(coreScope(project)), row.fingerprint);
    put.run(...keys(coreScope(project)), receiptAddressDenial(shared));
  });
  return { input: replay, first, scope, id, receipt,
    state: () => editFixture(input.destination, db => evidence(db, scope, id, receipt)) };
}

test("the survivor of an archived legacy sharer can be forgotten after opening", async t => {
  const { input, scope, id } = await oldStore(t);
  await withStorage(input.destination, async storage => {
    const api = service(storage);
    const ref = { type: "memory", id };
    assert.deepEqual((await api.read(scope, ref)).receipts, []);
    assert.equal((await api.forget(scope, id, source)).status, "forgotten");
    assert.equal((await api.read(scope, ref)).status, "not_found");
  });
});

test("fresh cutover drops withdrawn receipt lineage and still allows forgetting its capture", async t => {
  const { input, first, scope, id, receipt } = await oldStore(t);
  const fresh = { ...input, destination: join(dirname(input.destination), "fresh.sqlite") };
  const result = await migrateLegacyStore(fresh);
  const state = editFixture(fresh.destination, db => evidence(db, scope, id, receipt));
  assert.deepEqual(state, { row: undefined, legacy: true, native: true, done: 1 });
  assert.equal(result.archived.rawMessages, first.archived.rawMessages);
  assert.equal(result.archived.rawReceiptLineage, first.archived.rawReceiptLineage - 1);
  assert.deepEqual(await migrateLegacyStore(fresh), result);
  await withStorage(fresh.destination, async storage => {
    const api = service(storage);
    assert.equal((await api.forget(scope, id, source)).status, "forgotten");
    assert.equal((await api.read(scope, { type: "memory", id })).status, "not_found");
  });
});

test("open scrubs the excerpt and its derived evidence before serving a repaired store", async t => {
  const { input, scope, id, receipt, state } = await oldStore(t);
  const before = state();
  assert.equal(typeof before.row.bodyExcerpt, "string");
  assert.equal(before.row.inspectExcerpt, before.row.bodyExcerpt);
  const excerpt = before.row.bodyExcerpt;
  editFixture(input.destination, db => {
    const coordinates = keys(scope);
    const { id: receiptId } = db.prepare(`SELECT id FROM cairn_inspect_receipts
      WHERE owner_id = ? AND namespace_key = ? AND memory_id = ?`).get(...coordinates, id);
    const anchors = [{ receiptId, quote: excerpt }];
    const anchored = JSON.stringify({ anchors });
    db.prepare(`INSERT INTO cairn_inspect_evidence VALUES (?, ?, ?, 'unfiled', ?, ?, NULL)
      ON CONFLICT (owner_id, namespace_key, memory_id) DO UPDATE SET
        qualification = excluded.qualification, procedural = excluded.procedural`)
      .run(...coordinates, id, anchored, anchored);
    db.prepare(`INSERT INTO cairn_procedural_tags VALUES (?, ?, ?, 1, 1, 'explicit', ?)
      ON CONFLICT (owner_id, namespace_key, memory_id) DO UPDATE SET anchors = excluded.anchors`)
      .run(...coordinates, id, JSON.stringify(anchors));
    const addCard = db.prepare(`INSERT INTO cairn_document_cards
      VALUES (?, ?, ?, 'manual', 'Evidence card', ?, ?, NULL, 1, 1000, 1, 1, '[]', 'active', NULL)`);
    addCard.run(...coordinates, "quoting-card", excerpt, sha256(excerpt));
    addCard.run(...coordinates, "amended-card", "Separate note", sha256("Separate note"));
    db.prepare("INSERT INTO cairn_document_card_memories VALUES (?, ?, 'quoting-card', ?, 0, 1)")
      .run(...coordinates, id);
    const address = [receipt.client, receipt.sessionId, receipt.messageId].map(value => JSON.stringify(value));
    db.prepare(`INSERT INTO cairn_document_card_amendments
      VALUES (?, ?, 'amended-card', 'amendment', 0, '2025-01-01', ?, ?, ?, ?, ?, 'active', NULL)`)
      .run(...coordinates, ...address, excerpt, excerpt);
    db.exec(`INSERT INTO cairn_context_publications VALUES ('fixture', 'fence', 'incarnation', 1, 0, 1, 0, '', 1, 1, 1, 0)`);
    db.prepare("INSERT INTO cairn_context_documents VALUES ('fixture', ?, 'quoting-card', 1, 1, 1)")
      .run(coordinates[1]);
    db.prepare("INSERT INTO cairn_context_terms VALUES ('fixture', ?, 'quoting-card', ?, 1)")
      .run(coordinates[1], sha256(excerpt));
  });
  await withStorage(input.destination, async storage => {
    const api = service(storage);
    assert.deepEqual((await api.inspect(scope, { memoryId: id })).receipts, []);
    const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
    const [context] = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.contextRead.evidence(tx, readSet, [{ type: "memory", scope, id }], "current"));
    assert.deepEqual(context.receipts, []);
    const [retained] = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.capture.retainedReceiptIds(tx, scope, id, [{ ...receipt, excerpt: before.row.bodyExcerpt }]));
    assert.equal(retained, null);
  });
  assert.deepEqual(state(), { row: { bodyExcerpt: null, inspectExcerpt: null }, legacy: true, native: true, done: 1 });
  editFixture(input.destination, db => {
    const copied = db.prepare("SELECT qualification, procedural FROM cairn_inspect_evidence WHERE memory_id = ?").get(id);
    assert.deepEqual({ ...copied }, { qualification: null, procedural: null });
    assert.equal(db.prepare("SELECT 1 FROM cairn_procedural_tags WHERE memory_id = ?").get(id), undefined);
    // A card linked only to the surviving memory, with no source rows, was not derived from the
    // withdrawn receipt; the repair keeps it.
    const card = db.prepare("SELECT state, title, body FROM cairn_document_cards WHERE id = 'quoting-card'").get();
    assert.deepEqual({ ...card }, { state: "active", title: "Evidence card", body: excerpt });
    const amendment = db.prepare("SELECT state, sentence, quote FROM cairn_document_card_amendments WHERE card_id = 'amended-card'").get();
    assert.deepEqual({ ...amendment }, { state: "purged", sentence: null, quote: null });
    for (const table of ["cairn_context_documents", "cairn_context_terms"]) {
      assert.ok(db.prepare(`SELECT 1 FROM ${table} WHERE id = 'quoting-card'`).get());
    }
    assert.deepEqual(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB '*quantity*'`).all(), []);
  });
});

test("completed cutover replay repairs an old attestation before opening the store", async t => {
  const { input, first, state } = await oldStore(t);
  assert.equal(state().done, null);
  const replay = await migrateLegacyStore({ ...input, reportCutoverEvidence: true });
  assert.equal(replay.attestation, first.attestation);
  assert.equal(replay.receipts, first.receipts);
  assert.deepEqual(state(), { row: { bodyExcerpt: null, inspectExcerpt: null }, legacy: true, native: true, done: 1 });
  assert.deepEqual(await migrateLegacyStore({ ...input, reportCutoverEvidence: true }), replay);
});

test("repair rolls back markers and scrubbing if the completion write throws", async t => {
  const { input, state } = await oldStore(t);
  const before = state();
  editFixture(input.destination, db => db.exec(`
    CREATE TRIGGER fail_repair BEFORE UPDATE OF source_evidence ON cairn_migration
    WHEN EXISTS (SELECT 1 FROM cairn_legacy_denials WHERE fingerprint GLOB 'forgotten-memory:*')
    BEGIN SELECT RAISE(ABORT, 'repair interruption'); END;`));
  await assert.rejects(openSqliteAdapter(input.destination), { code: "internal_error" });
  assert.deepEqual(state(), before);
  editFixture(input.destination, db => db.exec("DROP TRIGGER fail_repair"));
  await withStorage(input.destination, () => {});
  assert.deepEqual(state(), { row: { bodyExcerpt: null, inspectExcerpt: null }, legacy: true, native: true, done: 1 });
});

test("a malformed legacy receipt is removed without blocking open or other repair work", async t => {
  const { input, scope, id, state } = await oldStore(t);
  const corrupted = editFixture(input.destination, db => db.prepare("SELECT id FROM cairn_memories WHERE deleted = 0 AND id != ? AND namespace_key = ?").get(id, keys(coreScope(project))[1]).id);
  editFixture(input.destination, db => {
    db.prepare("UPDATE cairn_receipts SET body = ? WHERE memory_id = ?").run("{", corrupted);
    db.exec("UPDATE cairn_migration SET source_evidence = json_remove(source_evidence, '$.receiptAddressRepair')");
  });
  await withStorage(input.destination, async storage => {
    assert.deepEqual((await service(storage).inspect(coreScope(project), { memoryId: corrupted })).receipts, []);
    assert.equal((await service(storage).inspect(scope, { memoryId: id })).memory.id, id);
  });
  assert.deepEqual(state(), { row: { bodyExcerpt: null, inspectExcerpt: null }, legacy: true, native: true, done: 1 });
  editFixture(input.destination, db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM cairn_receipts WHERE memory_id = ?").get(corrupted).n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM cairn_inspect_receipts WHERE memory_id = ?").get(corrupted).n, 0);
  });
});
