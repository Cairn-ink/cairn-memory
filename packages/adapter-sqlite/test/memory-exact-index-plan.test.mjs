import assert from "node:assert/strict";
import test from "node:test";
import { assemblyClock, fixtureCount } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import { exactCandidatesSql } from "../src/memories.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { fixture, sha256, testAccess } from "./storage-fixtures.mjs";

const scope = { owner: "writer", namespace: "notes" };
const source = { kind: "mcp", client: null, sessionId: null };

function content(text) {
  return { kind: "fact", origin: "explicit", text, textHash: "sha256:" + sha256(text),
    source, confidence: 1, embedding: null };
}

function checkPlans(db, bindings) {
  for (const legacy of [false, true]) {
    const args = legacy ? [...bindings, ...bindings] : bindings;
    const plan = db.prepare("EXPLAIN QUERY PLAN " + exactCandidatesSql(legacy))
      .all(...args).map(row => row.detail).join("\n");
    assert.match(plan, /SEARCH cairn_memories USING INDEX cairn_memory_exact .*text_hash=\?/);
    if (legacy) assert.match(plan, /SEARCH cairn_memories USING INDEX cairn_memory_legacy .*legacy_hash=\?/);
    assert.doesNotMatch(plan, /PRIMARY KEY|cairn_memory_page/);
  }
}

test("exact and legacy probes use live hash indexes with and without statistics", async t => {
  const opened = await fixture();
  t.after(opened.close);
  const { adapter } = opened;
  const writer = createMemoryService({ storage: adapter, config: {}, model: null, embedder: null,
    gate: { async assertOpen() {} }, clock: assemblyClock(), tokens: { countTokens: fixtureCount } });
  const text = "The workshop opens on Mondays.";
  const saved = await writer.save(scope, text, source);
  assert.equal(saved.status, "saved");
  await adapter.uow.run(scope.owner, {}, async tx => {
    for (let i = 0; i < 200; i++) {
      await adapter.memories.insert(tx, scope, content("note " + i), [], 1);
    }
  });
  await testAccess(opened, scope, { write: true }, db => {
    const row = db.prepare("SELECT text_hash, legacy_hash FROM cairn_memories WHERE id = ?").get(saved.item.id);
    assert.ok(row.legacy_hash);
    const bindings = [...scopeKey(scope), row.text_hash, row.legacy_hash];
    checkPlans(db, bindings);
    db.prepare("ANALYZE").run();
    checkPlans(db, bindings);
    const matches = db.prepare(exactCandidatesSql(true)).all(...bindings, ...bindings);
    assert.deepEqual(matches.map(match => match.id), [saved.item.id]);
  });
  const duplicate = await writer.save(scope, text, source);
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.item.id, saved.item.id);
});

test("replacement rejects a match on another memory's legacy hash alone", async t => {
  const opened = await fixture();
  t.after(opened.close);
  const { uow, memories } = opened.adapter;
  const next = content("replacement");
  const other = content("Replacement");
  assert.notEqual(other.textHash, next.textHash);
  const { id } = await uow.run(scope.owner, {}, async tx => {
    await memories.insert(tx, scope, other, [], 1);
    return memories.insert(tx, scope, content("original"), [], 1);
  });
  await assert.rejects(uow.run(scope.owner, {}, tx =>
    memories.replaceContent(tx, scope, id, 1, next, null, 2)), { code: "memory_conflict" });
});
