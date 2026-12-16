import test from "node:test";
import { deniedCatalog, cardChecks, refreshChecks, limits, cases, checkCase, now } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { readRawRow } from "../src/raw-rows.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

// Install counters before the first scoped statement caches its method descriptors.
test("sqlite denied catalog uses the original eleven statements", async t => {
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  const { default: assert } = await import("node:assert/strict");
  let statements = 0;
  for (const [proto, names] of [[DatabaseSync.prototype, ["exec"]], [StatementSync.prototype, ["get", "all", "run", "iterate"]]]) {
    for (const name of names) {
      const original = proto[name];
      t.mock.method(proto, name, function(...args) {
        statements++;
        return original.apply(this, args);
      });
    }
  }
  const load = await deniedCatalog(await local(t));
  statements = 0;
  assert.deepEqual((await load()).items, []);
  assert.equal(statements, 11);
});

for (const name of [...cases, "conflict"]) {
  test("sqlite " + name, async t => {
    // Same scratch store as captureFixture, with the optional readers enabled.
    const file = scratch();
    let storage;
    t.after(async () => {
      try { await storage?.close(); }
      finally { file.remove(); }
    });
    const db = await openStorage(file.path);
    storage = createSqliteAdapter(db, {
      now: () => now,
      capabilities: { placement: true, documentCards: true, semanticRetrieval: true },
    });
    await checkCase(t, name, owner => ({
      storage,
      storedContent: turn => storage.uow.run(owner, { readOnly: true }, tx => db.port(tx, owner, {}, connection =>
        readRawRow(connection, { owner, namespace: null }, turn, turn.messageId)?.message.content)),
    }));
  });
}

async function local(t) {
  const file = scratch();
  const db = await openStorage(file.path);
  const storage = createSqliteAdapter(db, {
    now: () => now, capabilities: { placement: true, documentCards: true, semanticRetrieval: true },
  });
  t.after(async () => {
    try { await storage.close(); }
    finally { file.remove(); }
  });
  return storage;
}

test("sqlite limits", async t => limits(await local(t)));
test("sqlite bound cards and amendments", async t => cardChecks(await local(t)));
test("sqlite extraction and document refresh", t => refreshChecks(() => local(t)));
