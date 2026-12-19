import { test } from "node:test";
import { checkCaptureDelivery } from "../../core/test/helpers/masked-capture-delivery.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

test("Capture source delivery", async t => {
  await checkCaptureDelivery(t, async t => {
    const mode = "copies";
    const file = scratch();
    t.after(() => file.remove());
    const db = await openStorage(file.path);
    const storage = createSqliteAdapter(db, { now: clock.nowMs, capabilities: features });
    t.after(() => storage.close());
    const scope = { owner: mode, namespace: null };
    const dump = () => storage.uow.run(mode, { readOnly: true }, tx => db.port(tx, mode, {}, connection =>
      connection.prepare("SELECT id, revision, json_extract(body, '$.text') AS text FROM cairn_memories WHERE deleted = 0").all()));
    return { storage, scope, dump };
  });
});
