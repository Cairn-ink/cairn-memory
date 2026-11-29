import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { forgottenSourceTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { openMemoryCore } from "../../../core/index.mjs";
import { rationaleModel } from "../../../core/testing/rationale-model.mjs";
import { rawRequest, splitRaw } from "../../../core/testing/raw-fixtures.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { editFixture, fixture, scratch } from "./legacy/fixtures.mjs";
import {
  admit, coreScope, createLegacyBackup, legacyVisible, migratedVisible, ok, personal, prepareInput, sha256,
} from "./migration-fixtures.mjs";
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

const scope = coreScope(personal);

async function legacyMarkerStore(t) {
  const directory = scratch(t);
  const input = prepareInput(directory, await fixture(directory, 29, { localPrivacy: true }));
  const markers = {
    forgotten: "The spare key is in the upper drawer.",
    corrected: "The deliveries arrive on Tuesday.",
    superseded: "The supply room closes at noon.",
  };
  const turns = Object.entries(markers).map(([id, text]) => [id, `The checklist was opened. ${text} The checklist was filed.`]);
  const control = ["sibling", "The closet inventory is up to date."];
  const queuedAddress = { client: "manual", sessionId: "queued-session", eventId: "queued-event" };
  const batch = [{ id: "queued", role: "user", content: turns[0][1], occurredAtMs: null }];
  const occurredAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false, model: {
    ...rationaleModel(),
    extract: ({ input }) => ({ items: input.messages.flatMap(({ content, index }) => {
      const [id] = [...turns, control].find(([, text]) => text === content);
      const notes = id === control[0] ? ["Inspection"] : ["Inspection", "Inventory"];
      return notes.map(note => ({ content: `${note} note for ${id}`, kind: "fact", confidence: 0.7, sourceIndices: [index] }));
    }) }),
  } });
  const citing = [];
  try {
    for (const [index, [id, content]] of [...turns, control].entries()) {
      const request = rawRequest(splitRaw(content, { id, ordinal: index + 1, occurredAt })[0], { namespace: personal });
      const result = ok(await engine.captureRaw(request));
      const { memories } = ok(result.interpretation).admission;
      assert.equal(memories.length, id === control[0] ? 1 : 2);
      citing.push(...memories.map(memory => [memory.id, id]));
    }
    const queued = admit(engine, "Queued inspection note", personal, [{
      client: queuedAddress.client, sessionId: queuedAddress.sessionId, eventId: batch[0].id,
      excerpt: "The checklist was opened.", role: "user",
    }]);
    citing.push([queued.id, batch[0].id]);

    const forgotten = admit(engine, markers.forgotten);
    ok(engine.forget({ namespace: personal, memoryId: forgotten.id, expectedRevision: forgotten.revision }));
    const corrected = admit(engine, markers.corrected);
    ok(engine.correct({ namespace: personal, memoryId: corrected.id, expectedRevision: corrected.revision,
      content: "The deliveries arrive on Wednesday.", kind: "fact",
      receipt: { ...queuedAddress, eventId: "correction", excerpt: "Delivery rescheduled.", role: "user" } }));
    const superseded = admit(engine, markers.superseded);
    ok(engine.supersede({ namespace: personal, memoryId: superseded.id, expectedRevision: superseded.revision,
      replacement: { content: "The supply room closes at dusk.", kind: "fact" },
      receipts: [{ ...queuedAddress, eventId: "supersession", excerpt: "Hours were extended.", role: "user" }] }));
  } finally {
    await engine.close();
  }

  const visible = await legacyVisible(input.path, [personal]);
  for (const [id, messageId] of citing) {
    assert.ok(visible.find(memory => memory.id === id)?.receipts.some(receipt => receipt.messageId === messageId));
  }
  const raw = [...turns, control].sort(([a], [b]) => a.localeCompare(b));
  assert.deepEqual((await legacyRawVisible(input.path, [personal])).map(row => row.content).sort(),
    raw.map(([, content]) => content).sort());
  const legacyMarkers = editFixture(input.path, db =>
    db.prepare("SELECT fingerprint FROM suppressed ORDER BY fingerprint").all().map(row => row.fingerprint));
  for (const text of Object.values(markers)) assert.ok(legacyMarkers.includes(sha256(text.toLowerCase())));
  // The default admit fixture uses the first word as its receipt event ID.
  // The release migration preserves an address denial for the retired receipt.
  const retiredAddress = ["manual", "synthetic-The", "The"];
  const expectedDenials = [...legacyMarkers, "read-receipt-address-v1:" + sha256(JSON.stringify(retiredAddress))].sort();

  await createLegacyBackup(input);
  return { input, visible, raw, expectedDenials, queuedAddress, batch };
}

function readDenials(db) {
  return db.prepare("SELECT fingerprint FROM cairn_legacy_denials ORDER BY fingerprint").all().map(row => row.fingerprint);
}

async function finishCutover(t, { input, queuedAddress, batch }) {
  // Legacy capture admissions migrate as closed records. Seed a retained
  // outbox batch in finalization to exercise the outbox alongside archived Raw.
  const exec = DatabaseSync.prototype.exec;
  const seedOutbox = t.mock.method(DatabaseSync.prototype, "exec", function (sql) {
    const result = exec.call(this, sql);
    if (sql.includes("CREATE TABLE cairn_context_raw_checkpoints")) {
      const eventKey = JSON.stringify(queuedAddress.eventId);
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
  try {
    await migrateLegacyStore(input);
  } finally {
    seedOutbox.mock.restore();
  }
}

async function assertMarkerParity({ input, visible, raw, expectedDenials, batch }) {
  const denials = editFixture(input.destination, db => {
    assert.deepEqual(db.prepare("SELECT message_key, content FROM cairn_raw_messages ORDER BY message_key")
      .all().map(row => [JSON.parse(row.message_key), JSON.parse(row.content)]), raw);
    assert.deepEqual(db.prepare("SELECT messages FROM cairn_capture_outbox")
      .all().map(row => JSON.parse(row.messages)), [batch]);
    return readDenials(db);
  });
  const storage = await openSqliteAdapter(input.destination);
  let exported;
  try {
    exported = await migratedVisible(storage, [personal]);
  } finally {
    await storage.close();
  }
  assert.deepEqual({
    addedDenials: denials.filter(fingerprint => fingerprint.startsWith("forget-")),
    visibleIds: exported.map(({ id }) => id),
  }, { addedDenials: [], visibleIds: visible.map(({ id }) => id) });
  assert.deepEqual(denials, expectedDenials);
}

test("legacy forget, correction and supersession markers do not cascade at cutover", async t => {
  const legacy = await legacyMarkerStore(t);
  await finishCutover(t, legacy);
  await assertMarkerParity(legacy);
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

test("legacy markers still do not cascade when cutover resumes after the privacy checkpoint", async t => {
  const legacy = await legacyMarkerStore(t);
  await crash(legacy.input, "privacy");
  editFixture(legacy.input.destination, db => {
    assert.equal(db.prepare("SELECT checkpoint FROM cairn_migration").get().checkpoint, 2);
    assert.deepEqual(readDenials(db), legacy.expectedDenials);
  });

  await finishCutover(t, legacy);
  await assertMarkerParity(legacy);

  await migrateLegacyStore(legacy.input);
  await assertMarkerParity(legacy);
});
