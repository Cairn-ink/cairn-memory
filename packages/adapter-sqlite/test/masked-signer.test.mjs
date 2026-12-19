import { test } from "node:test";
import { checkSigner } from "../../core/test/helpers/masked-signer.mjs";
const { fixture } = await import("./storage-fixtures.mjs");
test("SQLite withholds without comparing spellings when the signer is absent", async t => {
  const { adapter: storage, close } = await fixture();
  t.after(close);
  await checkSigner({ storage, scope: { owner: "signer", namespace: null } });
});
