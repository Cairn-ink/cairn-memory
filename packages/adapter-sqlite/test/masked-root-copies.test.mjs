import { test } from "node:test";
import { checkRootCopies } from "../../core/test/helpers/masked-root-copies.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";
test("SQLite resolves every retained lineage root copy", async t => {
  const mode = "copies";
  const file = scratch();
  t.after(() => file.remove());
  const db = await openStorage(file.path);
  const storage = createSqliteAdapter(db, { now: clock.nowMs, capabilities: features });
  t.after(() => storage.close());
  const scope = { owner: mode, namespace: null };
  const dump = () => storage.uow.run(mode, { readOnly: true }, tx => db.port(tx, mode, {}, connection =>
    connection.prepare("SELECT id, revision, json_extract(body, '$.text') AS text FROM cairn_memories WHERE deleted = 0").all()));
  await checkRootCopies(t, { storage, scope, dump });
});
