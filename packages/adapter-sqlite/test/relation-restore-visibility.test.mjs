import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { openMemoryCore } from "../../../core/index.mjs";
import { rationaleModel } from "../../../core/testing/rationale-model.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { fixture, scratch } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, ok, personal, prepareInput, service } from "./migration-fixtures.mjs";

const scope = coreScope(personal);
const selection = { owner: scope.owner, namespaces: [scope.namespace] };
const source = { kind: "mcp", client: null, sessionId: null };

async function migratedPair(t) {
  const directory = scratch(t);
  const input = prepareInput(directory, await fixture(directory, 29));
  const engine = openMemoryCore({ path: input.path, model: rationaleModel(), rawSearch: false });
  let previous, replacement;
  try {
    previous = admit(engine, "The supply room closes at noon.");
    replacement = ok(engine.supersede({
      namespace: personal, memoryId: previous.id, expectedRevision: previous.revision,
      replacement: { content: "Access to the supply room ends at dusk.", kind: "fact" },
      receipts: [{ client: "manual", sessionId: "fixture", eventId: "new-hours", role: "user", excerpt: "New hours" }],
    })).memory;
  } finally {
    await engine.close();
  }
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const adapter = await openSqliteAdapter(input.destination, { capabilities: { supersession: true, inspect: true } });
  t.after(() => adapter.close());
  const ref = { type: "memory", namespace: scope.namespace, id: previous.id };
  const visible = (...intent) => adapter.uow.run(scope.owner, { readOnly: true }, tx =>
    adapter.fence.assertVisible(tx, selection, [ref], ...intent));

  function snapshot() {
    const db = new DatabaseSync(input.destination, { readOnly: true });
    try {
      const key = scopeKey(scope);
      return {
        row: db.prepare("SELECT * FROM cairn_memories WHERE owner_id = ? AND namespace_key = ? AND id = ?")
          .get(...key, previous.id),
        edge: db.prepare("SELECT * FROM cairn_supersessions WHERE owner_id = ? AND namespace_key = ? AND previous_id = ?")
          .get(...key, previous.id),
        index: db.prepare("SELECT revision FROM cairn_index_revisions WHERE owner_id = ?").get(scope.owner).revision,
        inspect: db.prepare("SELECT epoch FROM cairn_inspect_epochs WHERE owner_id = ? AND namespace_key = ?")
          .get(...key).epoch,
      };
    } finally {
      db.close();
    }
  }

  return { api: service(adapter), ref, replacement, snapshot, visible };
}

test("restore rolls back a migrated predecessor hidden by its legacy fingerprint", async t => {
  const { api, ref, replacement, snapshot, visible } = await migratedPair(t);
  const before = snapshot();
  assert.equal(before.row.historical, 1);
  assert.equal(before.row.revision, 2);
  assert.equal(before.edge.replacement_id, replacement.id);
  assert.deepEqual(await visible("read"), [ref]);

  assert.deepEqual(await api.restore(scope, ref.id, before.row.revision, source),
    { status: "not_found", indexRevision: before.index });
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(await visible("read"), [ref]);
});

test("forget leaves a migrated predecessor historical when its legacy fingerprint would hide it", async t => {
  const { api, ref, replacement, snapshot, visible } = await migratedPair(t);
  const before = snapshot();
  assert.deepEqual(await visible("read"), [ref]);

  assert.equal((await api.forget(scope, replacement.id, source)).status, "forgotten");
  const { row, edge } = snapshot();
  assert.equal(row.historical, 1);
  assert.equal(row.revision, before.row.revision + 2);
  assert.equal(edge, undefined);
  assert.deepEqual(await visible(), []);
  assert.deepEqual(await visible("read"), [ref]);
});
