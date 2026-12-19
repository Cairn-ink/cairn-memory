import { receiptTests } from "../../adapter-memory/test/masked-receipt-writes.test.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

receiptTests({}, async t => {
  const file = scratch();
  t.after(() => file.remove());
  const db = await openStorage(file.path);
  const storage = createSqliteAdapter(db, { now: clock.nowMs, capabilities: features });
  t.after(() => storage.close());
  const scope = { owner: "copies", namespace: null };
  const dump = () => storage.uow.run(scope.owner, { readOnly: true }, tx =>
    db.port(tx, scope.owner, {}, connection => connection.prepare(
      "SELECT id, revision, json_extract(body, '$.text') AS text FROM cairn_memories WHERE deleted = 0"
    ).all()));
  return { storage, scope, dump };
});
