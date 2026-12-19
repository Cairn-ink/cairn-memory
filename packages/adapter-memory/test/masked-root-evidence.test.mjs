import { test } from "node:test";
import { checkRootEvidence } from "../../core/test/helpers/masked-root-evidence.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

for (const client of ["desk", "mcp"]) for (const complete of [false, true]) {
  const name = client + (complete ? "-real" : "-hit");
  test("Missing personal evidence " + name, async t => {
    const scope = { owner: "copies", namespace: null };
    const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
    await checkRootEvidence({ storage, scope }, client, complete);
  });
}
