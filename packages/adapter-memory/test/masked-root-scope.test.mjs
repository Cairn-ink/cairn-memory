import { test } from "node:test";
import { checkRootScope } from "../../core/test/helpers/masked-root-scope.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

for (const same of [true, false]) for (const complete of [false, true]) {
  const name = (same ? "same" : "different") + (complete ? "-real" : "-hit");
  test("Personal roots across project scopes " + name, async t => {
    const scope = { owner: "copies", namespace: null };
    const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
    await checkRootScope(t, { storage, scope }, same, complete);
  });
}
