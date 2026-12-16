import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryAdapter } from "../../adapter-memory/src/index.mjs";
import { engineLegacyDigest, hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "fixture", namespace: null };
const receipt = { client: "fixture", sessionId: "capture", messageId: "turn", role: "user", occurredAtMs: 1 };

for (const [adapterName, inspect, before] of [
  ["Memory with Inspect", true, []], ["Memory without Inspect", false, ["user"]], ["SQLite", true, []],
]) {
  for (const lane of ["original", "masked"]) {
    test(`${adapterName} ${lane}: address-only receipt without archived text has the same verdict in both lanes`, async t => {
      const capabilities = { rawArchive: true, inspect, embeddingRequiredOnInsert: false };
      let adapter;
      if (adapterName.startsWith("Memory")) {
        adapter = createMemoryAdapter({ capabilities });
      } else {
        const file = scratch();
        t.after(async () => {
          try { await adapter?.close(); }
          finally { file.remove(); }
        });
        adapter = createSqliteAdapter(await openStorage(file.path), { capabilities });
      }
      const text = "The kiln is inspected weekly.";
      const inserted = await adapter.uow.run(scope.owner, { pauseLock: true }, tx => adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text.toLowerCase()), kind: "fact", origin: "inferred",
        source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: null,
      }, [receipt], 2));
      const ref = { type: "memory", id: inserted.id, namespace: null };
      const selection = { owner: scope.owner, namespaces: [null] };
      const roles = () => adapter.uow.run(scope.owner, { readOnly: true },
        async tx => (await adapter.receiptRoles.roles(tx, selection, [ref])).get(0));
      assert.deepEqual(await roles(), before);
      const fact = lane === "original" ? { digests: [await engineLegacyDigest("The kiln contact is first@example.net.")] } :
        { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 };
      await seedFact(adapter, { ...scope, actionId: "forget", origin: "forget", kind: "text", mode: "exact", text: fact });
      assert.deepEqual(await roles(), []);
    });
  }
}
