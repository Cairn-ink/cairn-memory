import assert from "node:assert/strict";
import test from "node:test";
import { coreDigest } from "@cairn-ink/core";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

test("conversation visibility keeps the original namespace while checking later turns", async t => {
  const file = scratch();
  const adapter = createSqliteAdapter(await openStorage(file.path));
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const scope = { owner: "owner", namespace: null };
  await adapter.uow.run(scope.owner, { pauseLock: true }, tx => adapter.raw.archive(tx, {
    scope, client: "fixture", sessionId: "studio", eventId: "archive", payloadDigest: sha256("archive"),
  }, [1, 2].map(i => ({
    id: String(i), role: "user", content: "The kiln contact is guest@example.test.", occurredAtMs: i,
  }))));
  await seedFact(adapter, { ...scope, actionId: "contact", kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await coreDigest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });

  await adapter.uow.run(scope.owner, { readOnly: true }, async tx => {
    const [expected] = await adapter.raw.conversations(tx, scope);
    assert.equal(expected.hidden, true);
    const cursor = { ...scope };
    const pending = adapter.raw.conversations(tx, cursor);
    cursor.namespace = "project\0other";
    assert.equal((await pending)[0].hidden, expected.hidden);
  });
});
