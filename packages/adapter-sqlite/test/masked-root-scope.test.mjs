import { test } from "node:test";
import { checkRootScope } from "../../core/test/helpers/masked-root-scope.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

for (const same of [true, false]) for (const complete of [false, true]) {
  const name = (same ? "same" : "different") + (complete ? "-real" : "-hit");
  test("Personal roots across project scopes " + name, async t => {
    const mode = "copies";
    const file = scratch();
    t.after(() => file.remove());
    const db = await openStorage(file.path);
    const storage = createSqliteAdapter(db, { now: clock.nowMs, capabilities: features });
    t.after(() => storage.close());
    const scope = { owner: mode, namespace: null };
    await checkRootScope(t, { storage, scope }, same, complete);
  });
}
