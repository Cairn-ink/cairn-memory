import assert from "node:assert/strict";
import test from "node:test";
import { factIncarnationBody, textDigestTuple } from "@cairn-ink/core";
import { factSlot, readFacts } from "../src/suppressions.mjs";
import { fixture, sha256, testAccess } from "./storage-fixtures.mjs";

test("SQLite copies preimage byte lengths through storage without assigning them authority", async t => {
  const opened = await fixture();
  const { adapter, close } = opened;
  t.after(close);
  const scope = { owner: "owner", namespace: null };
  const digest = { alg: "sha256", value: "a".repeat(64), pipeline: "core", redactionVersion: 2, keyId: null };
  const fact = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "action", text: { digests: [digest] } };
  const metadata = { version: 1, aliases: { [textDigestTuple(digest)]: 17 } };
  const annotated = { ...fact, text: { ...fact.text, preimageByteLengths: { ...metadata, attested: true } } };
  const hash = sha256(factIncarnationBody(fact));
  const write = input => adapter.uow.run(scope.owner, {}, tx => adapter.suppressions.writeFact(tx, input, hash));
  assert.equal(factSlot(fact), factSlot(annotated));
  const written = await write(annotated);
  assert.deepEqual(await write(fact), { ...written, created: false });
  const stored = await testAccess(opened, scope, {}, db => readFacts(db, scope));
  assert.deepEqual(stored[0].fact.text.preimageByteLengths, metadata);
});
