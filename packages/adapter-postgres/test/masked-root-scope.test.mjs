import { test } from "node:test";
import { checkRootScope } from "../../core/test/helpers/masked-root-scope.mjs";
import { createPostgresMemoryCandidates, createPostgresMemoryReads } from "../src/index.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

for (const same of [true, false]) for (const complete of [false, true]) {
  const name = (same ? "same" : "different") + (complete ? "-real" : "-hit");
  test("Personal roots across project scopes " + name, migrationDbTest, async t => {
    const { storage, scope, options } = await fixture(t, "gardener");
    const { lineageSecret, hashSessionKey, allowNonNullNamespace } = options;
    const reader = provider => {
      const config = { lineageSecret, hashSessionKey, allowNonNullNamespace, ...provider };
      return { ...storage, ...createPostgresMemoryCandidates(config), ...createPostgresMemoryReads(config) };
    };
    const readers = {
      empty: reader({ fingerprintKeys: () => [] }),
      omitted: reader({}),
      throwing: reader({ fingerprintKeys() { throw new Error("offline"); } }),
    };
    await checkRootScope(t, { storage, scope, readers }, same, complete);
  });
}
