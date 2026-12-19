import { test } from "node:test";
import { checkSigner } from "../../core/test/helpers/masked-signer.mjs";
const { fixture, migrationDbTest } = await import("./masked-fixture.mjs");
test("Postgres withholds without comparing spellings when the signer is absent", migrationDbTest, async t => {
  await checkSigner(await fixture(t, "signer"));
});
