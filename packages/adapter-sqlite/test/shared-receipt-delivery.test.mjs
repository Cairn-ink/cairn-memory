import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { checkDelivery } from "../../adapter-memory/test/fixtures/shared-receipt-delivery.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { receiptAddressDenial } from "../src/receipt-identity.mjs";
import { editFixture, scratch } from "./legacy/fixtures.mjs";
import { coreScope, createLegacyBackup, legacyVisible, migratedVisible, project, service, sha256 } from "./migration-fixtures.mjs";
import { seedLiveMigration } from "./migration-live-fixtures.mjs";

const survivor = "Surviving synthetic memory";
const excerpt = "A shared synthetic receipt";
const scope = coreScope(project);

function receiptDenialState(db, memoryId) {
  const row = db.prepare("SELECT body FROM cairn_receipts WHERE memory_id = ?").get(memoryId);
  const receipt = JSON.parse(row.body);
  const { client, sessionId, messageId, role } = receipt;
  const legacy = "rs1:a:" + sha256(JSON.stringify(["receipt-source-address-v1", client, sessionId, messageId, role]));
  const native = receiptAddressDenial(receipt);
  const denials = db.prepare("SELECT count(*) AS n FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?");
  const count = fingerprint => denials.get(scope.owner, JSON.stringify(scope.namespace), fingerprint).n;
  const repaired = db.prepare("SELECT json_extract(source_evidence, '$.receiptAddressRepair') AS done FROM cairn_migration").get().done;
  return { native, nativeCount: count(native), legacyCount: count(legacy), repaired };
}

async function assertWithheld(filename, expected) {
  const storage = await openSqliteAdapter(filename);
  try {
    const visible = await migratedVisible(storage);
    assert.deepEqual(visible, expected);
    const row = visible.find(row => row.text === survivor);
    assert.deepEqual(row.receipts, []);
    const delivered = await Promise.all(visible.map(({ scope, id }) => service(storage).inspect(scope, { memoryId: id })));
    assert.deepEqual(delivered.find(item => item.memory.id === row.id).receipts, []);
    assert.equal(JSON.stringify(delivered).includes(excerpt), false);
  } finally {
    await storage.close();
  }
}

test("native SQLite forget withholds the sharer's receipt", async t => {
  const storage = await openSqliteAdapter(join(scratch(t), "native.sqlite"));
  t.after(() => storage.close());
  await checkDelivery(t, storage);
});

for (const layout of [29, 48, 53]) test(`layout ${layout} shared receipt stays withheld after opening and rerunning cutover`, async t => {
  const { input } = await seedLiveMigration(scratch(t), layout);
  const expected = await legacyVisible(input.path);
  await createLegacyBackup(input);
  const first = await migrateLegacyStore(input);
  const memoryId = expected.find(row => row.text === survivor).id;
  const evidence = editFixture(input.destination, db => receiptDenialState(db, memoryId));
  assert.deepEqual([evidence.legacyCount, evidence.nativeCount, evidence.repaired], [1, 1, 1]);
  await assertWithheld(input.destination, expected);
  await assertWithheld(input.destination, expected);
  assert.deepEqual(await migrateLegacyStore(input), first);
  await assertWithheld(input.destination, expected);
});

for (const layout of [29, 48, 53]) test(`opening an already migrated layout ${layout} repairs its shared receipt`, async t => {
  const { input } = await seedLiveMigration(scratch(t), layout);
  const expected = await legacyVisible(input.path);
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const memoryId = expected.find(row => row.text === survivor).id;
  editFixture(input.destination, db => {
    const { native } = receiptDenialState(db, memoryId);
    db.prepare("DELETE FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ? AND fingerprint = ?")
      .run(scope.owner, JSON.stringify(scope.namespace), native);
    db.exec("UPDATE cairn_migration SET source_evidence = json_remove(source_evidence, '$.receiptAddressRepair')");
  });
  const evidence = () => editFixture(input.destination, db => receiptDenialState(db, memoryId));
  const before = evidence();
  assert.deepEqual([before.legacyCount, before.nativeCount, before.repaired], [1, 0, null]);
  await assertWithheld(input.destination, expected);
  const after = evidence();
  assert.deepEqual(after, { ...before, nativeCount: 1, repaired: 1 });
  await assertWithheld(input.destination, expected);
  assert.deepEqual(evidence(), after);
});
