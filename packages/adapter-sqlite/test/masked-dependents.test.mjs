import { test } from "node:test";
import { clock, exercise, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { addressReceipt } from "../src/context-raw-read.mjs";
import { receiptProjector } from "../src/inspect.mjs";
import { createRawLineage } from "../src/raw-lineage.mjs";
import { createReceiptReadSafety } from "../src/receipt-read-safety.mjs";
import { readMaskedProjection } from "../src/masked-read.mjs";
import { scopedSuppression, sessionHasher } from "../src/suppressions.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const mode of ["maskImport", "maskLate"]) {
  test("SQLite masked dependents " + mode, async t => {
    const file = scratch();
    t.after(() => file.remove());
    const db = await openStorage(file.path);
    const storage = createSqliteAdapter(db, { now: clock.nowMs, capabilities: features });
    t.after(() => storage.close());
    const scope = { owner: mode, namespace: null };
    const dump = () => storage.uow.run(mode, { readOnly: true }, tx => db.port(tx, mode, {}, connection =>
      connection.prepare("SELECT id, revision, json_extract(body, '$.text') AS text FROM cairn_memories WHERE deleted = 0").all()));
    const hash = sessionHasher(db.sessionHashKey);
    const safety = createReceiptReadSafety(hash, createRawLineage(db.sessionHashKey, hash));
    const project = (tx, ids) => readMaskedProjection(masked => db.port(tx, mode, {}, connection => {
      const policy = scopedSuppression(connection, scope, hash);
      const projector = receiptProjector(connection, scope, policy, safety, masked);
      const rows = connection.prepare(`SELECT i.id, i.memory_id, i.excerpt, i.position, CAST(i.created_at_us AS TEXT) AS time,
          r.body, r.legacy_receipt_key FROM cairn_inspect_receipts i JOIN cairn_receipts r
          USING (owner_id, namespace_key, memory_id, ordinal) WHERE i.owner_id = ? AND i.memory_id = ?`);
      return ids.map(id => rows.all(mode, id).flatMap(row => (row.excerpt === null
        ? addressReceipt(connection, scope, id, policy, safety, row, undefined, undefined, masked)
        : projector(row)?.receipt) ?? []));
    }));
    const denials = () => storage.uow.run(mode, { readOnly: true }, tx => db.port(tx, mode, {}, connection =>
      connection.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE owner_id = ? AND fingerprint LIKE 'forget-%' ORDER BY fingerprint").all(mode)));
    await exercise(t, mode, { storage, dump, scope, project, denials });
  });
}
