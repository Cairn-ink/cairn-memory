import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

test("SQLite keeps numeric counts and Core preserves an unknown observation", async t => {
  const file = scratch();
  t.after(file.remove);
  const storage = await openSqliteAdapter(file.path, { capabilities: { contextRead: true } });
  try {
    const scope = { owner: "counts", namespace: null };
    const readSet = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
    const request = { query: "albatross", types: ["memory"], intent: "current", semantic: false };
    const service = storage => createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock() });
    const result = await service(storage).findCandidates(readSet, request);
    assert.deepEqual(result.coverage.byType.memory, { eligible: 0, indexed: 0, scanned: 0, scannedFraction: 1,
      embedded: null, embeddedFraction: null });

    await storage.uow.run(scope.owner, { pauseLock: true }, tx => storage.memories.insert(tx, scope, {
      kind: "fact", origin: "explicit", confidence: 1, text: "albatross", embedding: null,
      source: { kind: "mcp", client: null, sessionId: null }, textHash: "sha256:" + sha256("albatross"),
    }, [], 1));
    const filled = await service(storage).findCandidates(readSet, request);
    assert.deepEqual(filled.coverage.byType.memory, { eligible: 1, indexed: 1, scanned: 0, scannedFraction: 0,
      embedded: null, embeddedFraction: null });

    const port = storage.contextRead;
    const unknown = await service({ ...storage, contextRead: { ...port, async observeIndex(...args) {
      const observed = await port.observeIndex(...args);
      return { ...observed, byType: { memory: { eligible: null, indexed: null } } };
    } } }).findCandidates(readSet, request);
    assert.deepEqual(unknown.coverage.byType.memory, { eligible: null, indexed: null, scanned: null, scannedFraction: null,
      embedded: null, embeddedFraction: null });
  } finally {
    await storage.close();
  }
});
