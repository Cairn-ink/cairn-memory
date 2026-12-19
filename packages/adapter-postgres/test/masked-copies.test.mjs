import { test } from "node:test";
import { checkCopies } from "../../core/test/helpers/masked-copies.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";
test("Postgres resolves every retained copy", migrationDbTest, async t => {
  await checkCopies(t, await fixture(t, "copies"));
});
