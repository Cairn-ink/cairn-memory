import { test } from "node:test";
import { checkRootAliases } from "../../core/test/helpers/masked-root-aliases.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

for (const alias of ["desk", "mcp"]) {
  test("Explicit save root alias " + alias, migrationDbTest, async t => {
    await checkRootAliases(t, await fixture(t, "copies"), alias);
  });
}
