import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { forgottenSourceFixture, forgottenSourceTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { openSqliteAdapter } from "../src/index.mjs";
import { installContextReadSchema } from "../src/schema/context-read.mjs";
import { installInspectSchema } from "../src/schema/inspect.mjs";
import { INITIALIZE_STORE, STORAGE_SCHEMA } from "../src/schema/layout.mjs";
import { scratch } from "./storage-fixtures.mjs";

const schemaRows = db => db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all();

function baseSchema() {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(STORAGE_SCHEMA + INITIALIZE_STORE);
    installInspectSchema(db);
    installContextReadSchema(db);
    return schemaRows(db);
  } finally { db.close(); }
}

forgottenSourceTests(test, async t => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openSqliteAdapter(path, { capabilities: { contextRead: true, semanticRetrieval: true, placement: true } });
  return storage;
});

test("first open reconciles earlier forget facts against retained Raw and outbox", async t => {
  const { path, remove } = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  const open = async () => storage = await openSqliteAdapter(path, {
    capabilities: { contextRead: true, semanticRetrieval: true, placement: true },
  });
  await open();
  const archived = await forgottenSourceFixture(() => storage, t);
  const queued = await forgottenSourceFixture(() => storage, t, { omitTargetArchive: true });
  const page = { cursor: null, limit: 20 };
  const read = (scope, work) => storage.uow.run(scope.owner, { readOnly: true }, work);
  const raw = await read(archived.scope, tx => storage.raw.listRaw(tx, { owner: archived.scope.owner, namespaces: [null] }, page));
  const target = raw.items.find(({ messageId }) => messageId === "target");
  assert.ok(target);
  await archived.recordText(target.content, "forget");
  const queuedText = "The workshop opens early on Saturday.";
  await queued.enqueueCopy(queuedText);
  await queued.recordText(queuedText, "forget");
  await storage.close();
  storage = undefined;

  function diskState({ preUpgrade = false } = {}) {
    const db = new DatabaseSync(path, { readOnly: !preUpgrade });
    try {
      if (preUpgrade) {
        assert.equal(db.prepare("DELETE FROM cairn_legacy_denials WHERE fingerprint LIKE 'forget-%'").run().changes, 2);
      }
      return {
        schema: schemaRows(db),
        denials: db.prepare("SELECT * FROM cairn_legacy_denials ORDER BY owner_id, namespace_key, fingerprint").all(),
        raw: db.prepare("SELECT * FROM cairn_raw_messages ORDER BY owner_id, namespace_key, client_key, session_key, message_key").all(),
        outbox: db.prepare("SELECT * FROM cairn_capture_outbox ORDER BY owner_id, client_key, event_key").all(),
        facts: db.prepare("SELECT * FROM cairn_suppression_facts ORDER BY owner_id, namespace_key, slot").all(),
      };
    } finally { db.close(); }
  }

  const before = diskState({ preUpgrade: true });
  const expectedSchema = baseSchema();
  assert.deepEqual(before.schema, expectedSchema);
  for (const f of [archived, queued]) {
    assert.ok(!before.denials.some(({ owner_id, fingerprint }) => owner_id === f.scope.owner && fingerprint.startsWith("forget-")));
  }
  await open();
  for (const { scope, control } of [archived, queued]) {
    const visible = await read(scope, tx => storage.memories.exportPage(tx, scope, page));
    assert.deepEqual(visible.items.map(({ id }) => id), control);
  }
  assert.deepEqual((await read(archived.scope, tx => storage.raw.listRaw(tx,
    { owner: archived.scope.owner, namespaces: [null] }, page))).items.map(({ messageId }) => messageId), ["control"]);
  await storage.close();
  storage = undefined;
  const reconciled = diskState();
  assert.deepEqual(reconciled.schema, expectedSchema);
  assert.equal(reconciled.denials.length - before.denials.length, 2);
  assert.deepEqual(reconciled.raw, before.raw);
  assert.deepEqual(reconciled.outbox, before.outbox);
  assert.deepEqual(reconciled.facts, before.facts);

  await open();
  await storage.close();
  storage = undefined;
  assert.deepEqual(diskState(), reconciled);
});
