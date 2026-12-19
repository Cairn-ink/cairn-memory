import { test } from "node:test";
import { checkRootCopies } from "../../core/test/helpers/masked-root-copies.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";
test("Postgres resolves every retained lineage root copy", migrationDbTest, async t => {
  await checkRootCopies(t, await fixture(t, "copies"));
});
