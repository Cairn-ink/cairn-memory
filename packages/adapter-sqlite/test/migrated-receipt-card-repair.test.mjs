import assert from "node:assert/strict";
import test from "node:test";
import { openMemoryCore } from "../../../core/index.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { legacyReceiptAddressDenial } from "../src/receipt-identity.mjs";
import { editFixture, scratch } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, project, sha256 } from "./migration-fixtures.mjs";
import { seedLiveMigration } from "./migration-live-fixtures.mjs";

const scope = coreScope(project);
const keys = [scope.owner, JSON.stringify(scope.namespace)];
const address = { client: "manual", sessionId: "shared-session", messageId: "shared-message", role: "user" };
const sourceKeys = [address.client, address.sessionId, address.messageId].map(value => JSON.stringify(value));
const excerpt = "Yes.";

async function repairedCards(t, denial, { sibling = false } = {}) {
  const { input } = await seedLiveMigration(scratch(t), 29);
  editFixture(input.path, db => {
    db.prepare(`DELETE FROM suppressed WHERE fingerprint = ? OR fingerprint IN
      (SELECT 'rs1:i:' || receipt_key FROM receipts WHERE client = ? AND session_id = ? AND event_id = ?)`)
      .run(legacyReceiptAddressDenial(address), address.client, address.sessionId, address.messageId);
  });
  const legacy = openMemoryCore({ path: input.path });
  let other;
  try {
    const { client, sessionId, messageId: eventId, role } = address;
    other = admit(legacy, "Another memory with independent source evidence", project, [
      { client, sessionId, eventId, role, excerpt: "A different receipt at the same address" },
    ]);
  } finally {
    await legacy.close();
  }
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  editFixture(input.destination, db => {
    const { memory_id: id, legacy_receipt_key: key, ordinal } = db.prepare(`SELECT memory_id, legacy_receipt_key, ordinal
      FROM cairn_receipts WHERE owner_id = ? AND namespace_key = ? AND source_key = ? AND memory_id != ?`)
      .get(...keys, JSON.stringify([address.client, address.sessionId, address.messageId]), other.id);
    const fingerprint = denial === "address" ? legacyReceiptAddressDenial(address) :
      "rs1:i:" + (denial === "identity" ? key : sha256("Unrelated retired receipt"));
    db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...keys, fingerprint);
    if (sibling) {
      db.prepare(`INSERT INTO cairn_receipts SELECT owner_id, namespace_key, memory_id, ordinal + 1,
        json_insert(source_key, '$[#]', 'sibling'), ?, json_set(body, '$.legacy.excerpt', 'Separate receipt')
        FROM cairn_receipts WHERE owner_id = ? AND namespace_key = ? AND memory_id = ? AND ordinal = ?`)
        .run(sha256("Separate receipt"), ...keys, id, ordinal);
    }
    db.prepare(`UPDATE cairn_receipts SET body = CASE WHEN ? THEN '{' ELSE json_set(body, '$.legacy.excerpt', ?) END
      WHERE owner_id = ? AND namespace_key = ? AND memory_id = ? AND ordinal = ?`)
      .run(Number(denial === "corrupt"), excerpt, ...keys, id, ordinal);
    db.prepare(`UPDATE cairn_inspect_receipts SET excerpt = ?
      WHERE owner_id = ? AND namespace_key = ? AND memory_id = ? AND ordinal = ?`).run(excerpt, ...keys, id, ordinal);
    db.exec("UPDATE cairn_migration SET source_evidence = json_remove(source_evidence, '$.forgottenReceiptRepair')");

    const card = db.prepare(`INSERT INTO cairn_document_cards
      VALUES (?, ?, ?, 'manual', 'Synthetic card', ?, ?, NULL, 1, 1000, 1, 1, '[]', 'active', NULL)`);
    const memoryLink = db.prepare("INSERT INTO cairn_document_card_memories VALUES (?, ?, ?, ?, 0, 1)");
    const sourceLink = db.prepare("INSERT INTO cairn_document_card_sources VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const coincidental = "The checklist item reads: Yes. The rest describes unrelated work.";
    card.run(...keys, "coincidental", coincidental, sha256(coincidental));
    memoryLink.run(...keys, "coincidental", id);
    card.run(...keys, "derived", excerpt, sha256(excerpt));
    memoryLink.run(...keys, "derived", id);
    sourceLink.run(...keys, "derived", 1, ...sourceKeys, 0, excerpt.length);
    const independent = "An independent card with source lineage at the same address.";
    card.run(...keys, "independent", independent, sha256(independent));
    memoryLink.run(...keys, "independent", other.id);
    sourceLink.run(...keys, "independent", 1, ...sourceKeys, 10, 20);
    const amendment = db.prepare(`INSERT INTO cairn_document_card_amendments
      VALUES (?, ?, ?, 'amendment', 0, '2025-01-01', ?, ?, ?, ?, ?, 'active', NULL)`);
    amendment.run(...keys, "coincidental", ...sourceKeys, excerpt, excerpt);
    amendment.run(...keys, "independent", ...sourceKeys, independent, independent);
  });

  const storage = await openSqliteAdapter(input.destination);
  await storage.close();
  return editFixture(input.destination, db => {
    const row = db.prepare("SELECT state, body FROM cairn_document_cards WHERE id = ?");
    const amendment = db.prepare("SELECT state, quote FROM cairn_document_card_amendments WHERE card_id = ?");
    return { coincidental: { ...row.get("coincidental") }, derived: { ...row.get("derived") },
      independent: { ...row.get("independent") }, derivedAmendment: { ...amendment.get("coincidental") },
      independentAmendment: { ...amendment.get("independent") } };
  });
}

test("repair preserves a card when an intact sibling receipt has the same memory and address", async t => {
  const cards = await repairedCards(t, "corrupt", { sibling: true });
  assert.deepEqual(cards.derived, { state: "active", body: excerpt });
  assert.deepEqual(cards.derivedAmendment, { state: "active", quote: excerpt });
});

test("repair keeps a memory-linked card that merely contains the withdrawn short excerpt", async t => {
  const cards = await repairedCards(t, "address");
  assert.deepEqual(cards.coincidental,
    { state: "active", body: "The checklist item reads: Yes. The rest describes unrelated work." });
  assert.deepEqual(cards.derived, { state: "purged", body: null });
  assert.deepEqual(cards.derivedAmendment, { state: "purged", quote: null });
  assert.deepEqual(cards.independent, { state: "purged", body: null });
});

for (const denial of ["identity", "corrupt"]) {
  test(`repair of a ${denial === "identity" ? "withdrawn identity" : "corrupt receipt"} preserves another memory's address-sourced evidence`, async t => {
    const cards = await repairedCards(t, denial);
    const independent = "An independent card with source lineage at the same address.";
    assert.deepEqual(cards.independent, { state: "active", body: independent });
    assert.deepEqual(cards.independentAmendment, { state: "active", quote: independent });
    assert.deepEqual(cards.derived, { state: "purged", body: null });
    assert.deepEqual(cards.derivedAmendment, { state: "purged", quote: null });
    assert.equal(cards.coincidental.state, "active");
  });
}
