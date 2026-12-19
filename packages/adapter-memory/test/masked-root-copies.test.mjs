import { test } from "node:test";
import { checkRootCopies } from "../../core/test/helpers/masked-root-copies.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
test("Memory resolves every retained lineage root copy", async t => {
  const scope = { owner: "copies", namespace: null };
  const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
  const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
  await checkRootCopies(t, { storage, scope, dump });
});
