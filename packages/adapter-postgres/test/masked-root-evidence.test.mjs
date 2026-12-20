import { test } from "node:test";
import { checkRootEvidence } from "../../core/test/helpers/masked-root-evidence.mjs";
import { createPostgresImportStore, createPostgresMemoryCandidates, createPostgresMemoryReads } from "../src/index.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

for (const client of ["desk", "mcp"]) for (const complete of [false, true]) {
  const name = client + (complete ? "-real" : "-hit");
  test("Missing personal evidence " + name, migrationDbTest, async t => {
    const { storage, scope, pool, options } = await fixture(t, "gardener");
    storage.imports = createPostgresImportStore();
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
    await checkRootEvidence({ storage, scope, pool, readers }, client, complete);
  });
}
