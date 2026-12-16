import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest } from "@cairn-ink/core";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, seedFact } from "./storage-fixtures.mjs";

test("SQLite declares snapshot-only card evidence and loads no masked-text keys for any owner", async t => {
  const file = scratch();
  const store = await openSqliteAdapter(file.path, { capabilities: { documentCards: true } });
  t.after(async () => {
    try { await store.close(); }
    finally { file.remove(); }
  });
  for (const owner of ["first", "second"]) {
    const scope = { owner, namespace: null };
    await seedFact(store, { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: "mask",
      text: { digests: [await coreDigest("unrelated text")], maskedSpans: 1 } });
    const card = { id: "bird", scope, origin: "manual", title: "Petrel", body: "The petrel nests on cliffs.",
      contentHash: "bird", date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
    await store.uow.run(owner, { pauseLock: true }, tx => store.documentCards.put(tx, scope, card));
    await store.uow.run(owner, { readOnly: true }, async tx => {
      const [input] = await store.documentCards.visibilityInputs(tx, scope, [{ type: "card", id: card.id, namespace: null }]);
      assert.equal(input.snapshotOnly, true);
      assert.equal(input.fingerprintKey, null);
      assert.equal(input.legacyFingerprint, undefined);
      assert.deepEqual(await input.maskedTextKeys(), { fingerprintKey: null });
    });
  }
});
