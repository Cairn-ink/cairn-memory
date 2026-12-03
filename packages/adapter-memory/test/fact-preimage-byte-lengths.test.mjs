import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { factIncarnationBody, textDigestTuple } from "@cairn-ink/core";
import { createMemoryAdapter } from "../src/index.mjs";

test("memory copies per-alias byte lengths and retries against the original slot", async () => {
  const { uow, suppressions } = createMemoryAdapter();
  const scope = { owner: "owner", namespace: null };
  const digest = { alg: "sha256", value: "a".repeat(64), pipeline: "core", redactionVersion: 2, keyId: null };
  const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: "action", text: { digests: [digest] } };
  const metadata = { version: 1, aliases: { [textDigestTuple(digest)]: 17 } };
  const annotated = { ...fact, text: { ...fact.text, preimageByteLengths: { ...metadata, attested: true } } };
  const hash = createHash("sha256").update(factIncarnationBody(fact)).digest("hex");
  const write = input => uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, input, hash));
  const written = await write(annotated);
  assert.deepEqual(await write(fact), { ...written, created: false });
  const stored = await uow.run(scope.owner, { readOnly: true }, tx => suppressions.snapshot(tx, scope, {}));
  assert.deepEqual(stored.passages[0].fact.text.preimageByteLengths, metadata);
});
