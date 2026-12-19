import { test } from "node:test";
import { checkSigner } from "../../core/test/helpers/masked-signer.mjs";
const { createMemoryAdapter } = await import("../src/index.mjs");
test("memory withholds without comparing spellings when the signer is absent", async () => {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true, fingerprintKey: false } });
  await checkSigner({ storage, scope: { owner: "signer", namespace: null } });
});
