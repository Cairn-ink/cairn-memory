import { test } from "node:test";
import { checkRootAliases } from "../../core/test/helpers/masked-root-aliases.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

for (const alias of ["desk", "mcp"]) {
  test("Explicit save root alias " + alias, async t => {
    const scope = { owner: "copies", namespace: null };
    const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
    const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
    await checkRootAliases(t, { storage, scope, dump }, alias);
  });
}
