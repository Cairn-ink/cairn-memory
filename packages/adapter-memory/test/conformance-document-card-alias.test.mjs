import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { DOCUMENT_CARD_ALIAS_CASES, RAW_ALIAS_CASES } from "@cairn-ink/conformance/document-card-alias";
import { createMemoryAdapter } from "../src/index.mjs";

const hashSessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");

for (const { title, run } of DOCUMENT_CARD_ALIAS_CASES) {
  // Memory retains a logical withdrawal and cannot load a legacy SQLite exact-only denial.
  const skip = /, (SQLite limitation, unknown client|other owner only)$/u.test(title)
    ? "No legacy SQLite exact-only denial store" : false;
  test(title, { skip }, async () => {
    const storage = createMemoryAdapter({ hashSessionKey, capabilities: {
      documentCards: true, documentCardSearch: true, rawArchive: true, contextRead: true,
    } });
    const scope = { owner: "owner", namespace: null };
    await run(storage, scope.owner, hashSessionKey, undefined, async (_kind, client) => {
      const result = await storage.uow.run(scope.owner, { pauseLock: true }, tx =>
        storage.raw.eraseSessions(tx, scope, [{ client, sessionId: "mcp-save:report" }]));
      assert.equal(result.rawDeleted, 1);
    });
  });
}

for (const { title, run } of RAW_ALIAS_CASES) {
  test(title, async () => {
    const storage = createMemoryAdapter({ hashSessionKey, capabilities: { rawArchive: true } });
    await run(storage, "owner", "other");
  });
}
