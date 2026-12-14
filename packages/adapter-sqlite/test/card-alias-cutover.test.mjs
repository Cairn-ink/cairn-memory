import assert from "node:assert/strict";
import test from "node:test";
import { openMemoryCore } from "../../../core/index.mjs";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { forgottenMemoryMarker, forgottenSharerReceiptDenial, legacyReceiptAddressDenial } from "../src/receipt-identity.mjs";
import { scopedSuppression } from "../src/suppressions.mjs";
import { editFixture, scratch } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, project } from "./migration-fixtures.mjs";
import { seedLiveMigration } from "./migration-live-fixtures.mjs";

const scope = coreScope(project);
const address = { client: "desktop", sessionId: "mcp-save:report", messageId: "report", role: "user" };
const token = legacyReceiptAddressDenial(address);
const exact = forgottenSharerReceiptDenial(address);
const logical = forgottenMemoryMarker(address);

for (const repair of [false, true, "completed"]) test(`alias on cutover repair=${repair}`, async t => {
  const { input } = await seedLiveMigration(scratch(t), 29);
  const engine = openMemoryCore({ path: input.path });
  try {
    const { client, sessionId, messageId: eventId, role } = address;
    admit(engine, "A separate explicit save", project, [{ client, sessionId, eventId, role, excerpt: "Independent evidence" }]);
  } finally {
    await engine.close();
  }
  if (!repair) editFixture(input.path, db => db.prepare("INSERT INTO suppressed VALUES (?, ?, ?, ?)")
    .run(project.ownerId, project.scope, project.projectId, token));
  await createLegacyBackup(input);
  const result = await migrateLegacyStore(input);
  if (repair) editFixture(input.destination, db => {
    for (const key of repair === true ? [token] : [token, exact]) db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)")
      .run(scope.owner, JSON.stringify(scope.namespace), key);
    db.exec(`UPDATE cairn_migration SET source_evidence =
      json_set(json_remove(source_evidence, '$.forgottenAliasRepair'), '$.forgottenReceiptRepair', ${Number(repair === "completed")})`);
  });
  const verify = () => editFixture(input.destination, db => {
    const policy = scopedSuppression(db, scope, () => "unused");
    assert.deepEqual({
      exact: policy.legacy.has(exact), logical: policy.legacy.has(logical),
      denied: policy.withholdsForgottenSource({ ...address, client: "mcp" }),
    }, { exact: true, logical: true, denied: true });
  });
  if (!repair) verify();
  await (await openSqliteAdapter(input.destination)).close();
  verify();
  // An older cutover can omit the receipt entirely. Replaying the source
  // must restore its logical denial even after serving-open repair ran.
  if (!repair) editFixture(input.destination, db => {
    assert.equal(db.prepare("DELETE FROM cairn_legacy_denials WHERE fingerprint = ?").run(logical).changes, 1);
  });
  assert.deepEqual(await migrateLegacyStore(input), result);
  verify();
  editFixture(input.destination, db => db.exec(`CREATE TRIGGER already_done BEFORE UPDATE OF source_evidence
    ON cairn_migration BEGIN SELECT RAISE(ABORT, 'repeated repair'); END`));
  await (await openSqliteAdapter(input.destination)).close();
  verify();
});
