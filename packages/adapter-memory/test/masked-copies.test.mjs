import { test } from "node:test";
import { checkCopies } from "../../core/test/helpers/masked-copies.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryAdapter } from "../src/index.mjs";
test("Memory resolves every retained copy", async t => {
  const scope = { owner: "copies", namespace: null };
  const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
  const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
  await checkCopies(t, { storage, scope, dump });
});
