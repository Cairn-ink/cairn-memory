import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { openSqliteAdapter } from "../src/adapter.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

test("compact Context Read prepares its distinct SQL plus transaction and writer overhead", async t => {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  storage = await openSqliteAdapter(file.path, { capabilities: { contextRead: true, contextRawRead: true } });
  const scope = { owner: "owner", namespace: null };
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const selection = { query: "sextant", types: ["memory"], intent: "current", semantic: false };
  await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
    for (let index = 0; index < 32; index++) {
      const text = "The sextant log records heading " + index + ".";
      const session = { client: "fixture", sessionId: "log-" + index };
      const turn = { id: "evidence", role: "user", content: text, occurredAtMs: 10 };
      await storage.raw.importArchive(tx, scope, session, [turn]);
      await storage.memories.insert(tx, scope, {
        text, kind: "fact", origin: "explicit", confidence: 1, embedding: null,
        source: { kind: "mcp", client: null, sessionId: null }, textHash: "sha256:" + sha256(text),
      }, [{ ...session, messageId: turn.id, role: turn.role, occurredAtMs: 10, excerpt: text }], index + 1);
    }
  });
  await storage.contextRead.prepareLexical(readSet, selection, {});
  const api = createMemoryService({ profile: "keyless-local", storage, clock: assemblyClock(),
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });

  const prepares = [];
  const prepare = DatabaseSync.prototype.prepare;
  const instrument = t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    prepares.push(sql);
    return prepare.call(this, sql);
  });
  const result = await api.readContext(readSet, { ...selection, raw: false, representation: "memory-compact-v1" });
  instrument.mock.restore();
  assert.equal(result.assembly.items.length, 32);
  assert.ok(prepares.some(sql => sql.startsWith("SELECT * FROM cairn_raw_messages WHERE")),
    "the trace must include a Raw message reader prepare");
  const distinct = new Set(prepares).size;
  // The small uncached lexical writer pass can repeat SQL.
  t.diagnostic(`${prepares.length} prepares for ${distinct} distinct SQL texts`);
  assert.ok(prepares.length <= distinct + 8, `${prepares.length} prepares for ${distinct} distinct SQL texts`);
});
