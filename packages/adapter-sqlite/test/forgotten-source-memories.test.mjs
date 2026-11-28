import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { forgottenSourceTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { openMemoryCore } from "../../../core/index.mjs";
import { rationaleModel } from "../../../core/testing/rationale-model.mjs";
import { rawRequest, splitRaw } from "../../../core/testing/raw-fixtures.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { forgottenReceiptAddressDenial } from "../src/receipt-identity.mjs";
import { editFixture, fixture, scratch } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, ok, personal, prepareInput, sha256 } from "./migration-fixtures.mjs";
import { legacyRawVisible } from "./raw-migration-fixtures.mjs";
import { scratch as storageScratch } from "./storage-fixtures.mjs";

forgottenSourceTests(test, async t => {
  const { path, remove } = storageScratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { remove(); }
  });
  storage = await openSqliteAdapter(path, { capabilities: { contextRead: true, semanticRetrieval: true, placement: true } });
  return storage;
});

test("cutover reconciles legacy text markers against retained Raw and outbox", async t => {
  const directory = scratch(t);
  const legacy = await fixture(directory, 29, { localPrivacy: true });
  const input = prepareInput(directory, legacy);
  const scope = coreScope(personal);
  const forgotten = "The spare key is in the upper drawer.";
  const target = "The cabinet was checked. " + forgotten + " The checklist is complete.";
  const control = "The closet inventory is up to date.";
  const run = "The shelves are empty. The deliveries can wait.";
  const queued = "The checklist is filed. " + run + " The boxes are ready.";
  const occurredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const first = rawRequest(splitRaw(target, { id: "target", occurredAt })[0], { namespace: personal });
  const { client, sessionId } = first;
  const address = { client, sessionId };
  const queuedAddress = { client: "manual", sessionId };
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false, model: {
    ...rationaleModel(),
    extract: ({ input }) => ({ items: input.messages.map(({ content, index }) => ({
      content: content === target ? "Cabinet inspection note" : "Closet inspection note",
      kind: "fact", confidence: 0.7, sourceIndices: [index],
    })) }),
  } });
  let archivedMemory, controlMemory, queuedMemory;
  try {
    const capture = async request => {
      const result = ok(await engine.captureRaw(request));
      const [memory] = ok(result.interpretation).admission.memories;
      assert.ok(memory);
      return memory;
    };
    archivedMemory = await capture(first);
    controlMemory = await capture(rawRequest(splitRaw(control, { id: "control", ordinal: 2, occurredAt })[0],
      { ...address, namespace: personal }));
    queuedMemory = admit(engine, "Checklist inspection note", personal, [{
      ...queuedAddress, eventId: "queued", excerpt: "The checklist is filed.", role: "user",
    }]);
    for (const text of [forgotten, run]) {
      const memory = admit(engine, text);
      ok(engine.forget({ namespace: personal, memoryId: memory.id, expectedRevision: memory.revision }));
    }
  } finally {
    await engine.close();
  }
  assert.deepEqual((await legacyRawVisible(input.path, [personal])).map(row => row.content), [control, target]);
  const textMarker = sha256(forgotten.toLowerCase());
  const otherMarker = "rs1:a:" + sha256(control.toLowerCase());
  editFixture(input.path, db => {
    assert.ok(db.prepare("SELECT 1 FROM suppressed WHERE fingerprint = ?").get(textMarker));
    db.prepare("INSERT INTO suppressed VALUES (?, ?, ?, ?)").run(personal.ownerId, personal.scope, "", otherMarker);
  });
  await createLegacyBackup(input);

  // Legacy capture admissions migrate as closed records. Supply a retained
  // outbox batch after copy verification to exercise the finalization scan.
  const batch = [{ id: "queued", role: "user", content: queued, occurredAtMs: null }];
  const exec = DatabaseSync.prototype.exec;
  const seedOutbox = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = exec.call(this, sql);
    if (sql.includes("CREATE TABLE cairn_context_raw_checkpoints")) {
      const eventKey = JSON.stringify("queued-event");
      const clientKey = JSON.stringify(queuedAddress.client);
      this.prepare(`INSERT INTO cairn_capture_claims
        (owner_id, namespace_key, client_key, event_key, session_key, payload_digest, status)
        VALUES (?, ?, ?, ?, ?, ?, 'done')`)
        .run(scope.owner, JSON.stringify(scope.namespace), clientKey, eventKey,
          JSON.stringify(queuedAddress.sessionId), sha256(JSON.stringify(batch)));
      this.prepare("INSERT INTO cairn_capture_outbox (owner_id, client_key, event_key, messages) VALUES (?, ?, ?, ?)")
        .run(scope.owner, clientKey, eventKey, JSON.stringify(batch));
    }
    return result;
  });
  await migrateLegacyStore(input);
  seedOutbox.mock.restore();

  editFixture(input.destination, db => {
    const denials = db.prepare("SELECT fingerprint FROM cairn_legacy_denials").all().map(row => row.fingerprint);
    const archived = db.prepare("SELECT client_key, session_key FROM cairn_raw_messages WHERE message_key = ?")
      .get(JSON.stringify("target"));
    assert.ok(archived);
    assert.deepEqual(denials.filter(value => value.startsWith("forget-")).sort(), [
      forgottenReceiptAddressDenial({
        client: JSON.parse(archived.client_key), sessionId: JSON.parse(archived.session_key), messageId: "target",
      }),
      forgottenReceiptAddressDenial({ ...queuedAddress, messageId: "queued" }),
    ].sort());
    assert.ok(denials.includes(textMarker));
    assert.ok(denials.includes(otherMarker));
    assert.deepEqual(db.prepare("SELECT content FROM cairn_raw_messages ORDER BY message_key")
      .all().map(row => JSON.parse(row.content)), [control, target]);
    assert.deepEqual(db.prepare("SELECT messages FROM cairn_capture_outbox")
      .all().map(row => JSON.parse(row.messages)), [batch]);
    for (const [{ id }, messageId] of [[archivedMemory, "target"], [queuedMemory, "queued"]]) {
      assert.ok(db.prepare("SELECT 1 FROM cairn_memories WHERE id = ? AND deleted = 0").get(id));
      assert.ok(db.prepare("SELECT 1 FROM cairn_receipts WHERE memory_id = ? AND json_extract(body, '$.messageId') = ?")
        .get(id, messageId));
    }
  });
  const storage = await openSqliteAdapter(input.destination);
  try {
    const page = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.memories.exportPage(tx, scope, { cursor: null, limit: 20 }));
    assert.deepEqual(page.items.map(({ id }) => id), [controlMemory.id]);
  } finally {
    await storage.close();
  }
});

test("serving opens of a migrated store do no source reconciliation work", async t => {
  const directory = scratch(t);
  const input = prepareInput(directory, await fixture(directory, 18));
  await createLegacyBackup(input);
  await migrateLegacyStore(input);

  const prepare = DatabaseSync.prototype.prepare;
  const reconcileStatements = [];
  t.mock.method(DatabaseSync.prototype, "prepare", function (sql) {
    if (/\bcairn_(?:suppression_facts|legacy_denials|raw_messages|capture_outbox)\b/u.test(sql)) {
      reconcileStatements.push(sql);
    }
    return prepare.call(this, sql);
  });
  for (let i = 0; i < 2; i++) {
    const storage = await openSqliteAdapter(input.destination);
    await storage.close();
  }
  assert.deepEqual(reconcileStatements, []);
});

async function crash(input, at) {
  const { spawnSync } = await import("node:child_process");
  const source = `
    import { migrateLegacyStore } from ${JSON.stringify(new URL("../src/migrate/index.mjs", import.meta.url).href)};
    const [json, at] = process.argv.slice(1);
    await migrateLegacyStore({ ...JSON.parse(json), onCheckpoint(name) {
      if (name === at) process.kill(process.pid, "SIGKILL");
    } });
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, JSON.stringify(input), at],
    { encoding: "utf8", timeout: 30_000 });
  assert.equal(child.signal, "SIGKILL", child.stderr);
}

test("cutover reconciliation survives an interrupted migration", async t => {
  const directory = scratch(t);
  const input = prepareInput(directory, await fixture(directory, 29, { localPrivacy: true }));
  const scope = coreScope(personal);
  const forgotten = "The spare key is in the upper drawer.";
  const target = "The cabinet was checked. " + forgotten + " The checklist is complete.";
  const control = "The closet inventory is up to date.";
  const occurredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const first = rawRequest(splitRaw(target, { id: "target", occurredAt })[0], { namespace: personal });
  const { client, sessionId } = first;
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false, model: {
    ...rationaleModel(),
    extract: ({ input }) => ({ items: input.messages.map(({ content, index }) => ({
      content: content === target ? "Cabinet inspection note" : "Closet inspection note",
      kind: "fact", confidence: 0.7, sourceIndices: [index],
    })) }),
  } });
  let targetMemory, controlMemory;
  try {
    const capture = async request => {
      const result = ok(await engine.captureRaw(request));
      const [memory] = ok(result.interpretation).admission.memories;
      assert.ok(memory);
      return memory;
    };
    targetMemory = await capture(first);
    controlMemory = await capture(rawRequest(splitRaw(control, { id: "control", ordinal: 2, occurredAt })[0],
      { client, sessionId, namespace: personal }));
    const memory = admit(engine, forgotten);
    ok(engine.forget({ namespace: personal, memoryId: memory.id, expectedRevision: memory.revision }));
  } finally {
    await engine.close();
  }
  assert.deepEqual((await legacyRawVisible(input.path, [personal])).map(row => row.content), [control, target]);
  await createLegacyBackup(input);

  const readDenials = db => db.prepare(`SELECT owner_id, namespace_key, fingerprint
    FROM cairn_legacy_denials ORDER BY owner_id, namespace_key, fingerprint`).all();
  await crash(input, "privacy");
  editFixture(input.destination, db => {
    assert.equal(db.prepare("SELECT checkpoint FROM cairn_migration").get().checkpoint, 2);
    const denials = readDenials(db).map(row => row.fingerprint);
    assert.ok(denials.includes(sha256(forgotten.toLowerCase())));
    assert.ok(denials.every(fingerprint => !fingerprint.startsWith("forget-")));
  });

  await migrateLegacyStore(input);
  const denials = editFixture(input.destination, db => {
    const raw = db.prepare(`SELECT client_key, session_key, message_key, content
      FROM cairn_raw_messages ORDER BY message_key`).all();
    assert.deepEqual(raw.map(row => [JSON.parse(row.message_key), JSON.parse(row.content)]),
      [["control", control], ["target", target]]);
    const [controlRow, targetRow] = raw;
    assert.equal(controlRow.client_key, targetRow.client_key);
    assert.equal(controlRow.session_key, targetRow.session_key);
    const targetDenial = forgottenReceiptAddressDenial({
      client: JSON.parse(targetRow.client_key), sessionId: JSON.parse(targetRow.session_key),
      messageId: JSON.parse(targetRow.message_key),
    });
    const rows = readDenials(db);
    assert.equal(rows.filter(row => row.fingerprint === targetDenial).length, 1);
    assert.ok(db.prepare("SELECT 1 FROM cairn_memories WHERE id = ? AND deleted = 0").get(targetMemory.id));
    assert.ok(db.prepare("SELECT 1 FROM cairn_receipts WHERE memory_id = ? AND json_extract(body, '$.messageId') = ?")
      .get(targetMemory.id, "target"));
    return rows;
  });
  const storage = await openSqliteAdapter(input.destination);
  try {
    const page = await storage.uow.run(scope.owner, { readOnly: true }, tx =>
      storage.memories.exportPage(tx, scope, { cursor: null, limit: 20 }));
    assert.deepEqual(page.items.map(({ id }) => id), [controlMemory.id]);
  } finally {
    await storage.close();
  }

  await migrateLegacyStore(input);
  assert.deepEqual(editFixture(input.destination, readDenials), denials);
});
