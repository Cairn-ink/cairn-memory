import assert from "node:assert/strict";
import test from "node:test";
import { allDigests, CoreError as AdapterCoreError } from "@cairn-ink/core";
import { forgottenImportRefusalTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { CoreError as ServiceCoreError } from "../../core/src/errors.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { contextEpochs } from "../src/context-read-state.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { editFixture, fixture, scratch as legacyScratch } from "./legacy/fixtures.mjs";
import { coreScope, createLegacyBackup, personal, prepareInput, project, service } from "./migration-fixtures.mjs";
import { scratch, seedFact, sha256, testAccess } from "./storage-fixtures.mjs";

async function open(t, capabilities, filename) {
  const { path, remove } = filename ? { path: filename, remove() {} } : scratch();
  const db = await openStorage(path);
  let storage;
  t.after(async () => {
    try { await (storage ?? db).close(); }
    finally { remove(); }
  });
  storage = createSqliteAdapter(db, { capabilities });
  const fixture = { adapter: storage, port: db.port };
  return {
    storage, fixture,
    state: scope => testAccess(fixture, scope, {}, connection => ({
      archive: Object.fromEntries(["raw_messages", "raw_fences", "raw_anchors", "capture_claims", "capture_outbox",
        "capture_abandoned_tokens", "migrated_raw_privacy", "migrated_raw_maps", "suppression_facts", "memories", "receipts"]
        .map(table => [table, connection.prepare(`SELECT * FROM cairn_${table}`).all()])),
      denials: connection.prepare("SELECT * FROM cairn_legacy_denials").all(),
      epoch: contextEpochs(connection, { owner: scope.owner, namespaces: [scope.namespace] }).canonical[0],
      revision: connection.prepare("SELECT revision FROM cairn_index_revisions WHERE owner_id = ?").get(scope.owner)?.revision ?? 0,
    })),
    disableCapture(scope) {
      // Bind capture to this scope with no enabled automatic capture grant.
      const storeId = "fixture";
      return createSqliteAdapter({ ...db, controls: { storeId, evidence: {
        scopedCaptureControls: true, localRawPrivacy: false, consent: [], rawControls: [],
        episodeControls: [],
      } } }, { localAuthority: { scope, client: "capture", storeId } });
    },
    bindCapture(localAuthority, { consent, episodeControls }) {
      return createSqliteAdapter({ ...db, controls: { storeId: "fixture", evidence: {
        scopedCaptureControls: true, localRawPrivacy: false, rawControls: [], consent, episodeControls,
      } } }, { localAuthority });
    },
  };
}

forgottenImportRefusalTests(test, t => open(t, { contextRead: true, semanticRetrieval: true, placement: true }), {
  captureControl: true,
});

const importScope = coreScope(personal);
const importSession = { client: "capture", sessionId: "fixture" };
const importTarget = { id: "target", role: "user", content: "The spare key is in the cupboard.", occurredAtMs: 30 };
const importBatch = [{ ...importSession, messages: [importTarget] }];

async function openRefusedImport(t) {
  const opened = await open(t);
  const { storage } = opened;
  const receipt = { ...importSession, messageId: importTarget.id, role: importTarget.role,
    occurredAtMs: importTarget.occurredAtMs };
  await storage.uow.run(importScope.owner, { pauseLock: true }, async tx => {
    for (const text of ["The backup is available.", "The storage location was recorded."]) {
      await storage.memories.insert(tx, importScope, { text, textHash: "sha256:" + sha256(text), kind: "fact",
        source: { kind: "mcp", client: null, sessionId: null }, origin: "explicit", confidence: 1, embedding: null },
      [receipt], 1);
    }
  });
  const api = service(storage);
  const visible = async () => (await api.exportMemories(importScope, { cursor: null, limit: 10 })).items.length;
  return { ...opened, visible, async seedRefusal() {
    const base = { ...importScope, actionId: "fixture", origin: "forget" };
    // A span from a memory forget blocks the snapshot while the other citing memories remain visible.
    await seedFact(storage, { ...base, kind: "identity", memoryId: "unrelated-memory" });
    await seedFact(storage, { ...base, kind: "rawSpan", messageKey: importTarget.id,
      sessionKeyHash: storage.hashSessionKey(importScope, importSession.client, importSession.sessionId),
      startUtf16: 0, endUtf16: importTarget.content.length, contentDigest: sha256(importTarget.content) });
    await seedFact(storage, { ...base, kind: "text", mode: "exact",
      text: { digests: await allDigests(importTarget.content), keyId: null } });
    assert.equal(await visible(), 2);
  } };
}

for (const scenario of [
  { name: "another namespace", otherNamespace: true },
  { name: "a stale control revision", stale: true },
  { name: "automatic capture off", automaticOff: true },
  { name: "a paused namespace", paused: true },
  { name: "a disabled namespace", disabled: true },
]) {
  test(`deny-only SQLite import respects managed authority with ${scenario.name}`, async t => {
    const { bindCapture, seedRefusal, state, visible } = await openRefusedImport(t);
    const namespace = scenario.otherNamespace ? project : personal;
    const row = { owner_id: namespace.ownerId, scope: namespace.scope, project_id: namespace.projectId ?? "" };
    const bound = bindCapture({ scope: coreScope(namespace), client: importSession.client, storeId: "fixture",
      targetId: "target", expectedControlRevision: scenario.stale ? 0 : 1, expectedConsentGeneration: "consent",
      expectedNamespaceGeneration: "namespace", expectedRawRevision: 0 }, {
      consent: [{ ...row, client: importSession.client, target_id: "target", revision: "1", consent_generation: "consent",
        automatic_capture_enabled: scenario.automaticOff ? "0" : "1", raw_notice_version: "local-plain-v1" }],
      episodeControls: [{ ...row, generation: "namespace", paused: scenario.paused ? "1" : "0",
        enabled: scenario.disabled ? "0" : "1" }],
    });
    const api = service(bound);
    const run = () => api.importRawMessages(importScope, importBatch);
    const conflict = scenario.otherNamespace || scenario.stale;
    const expected = conflict ? "revision_conflict" : "ineligible";
    if (conflict) await assert.rejects(run, { code: expected, message: expected });
    else assert.deepEqual(await run(), { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 });

    await seedRefusal();
    const before = await state(importScope);
    let refusal;
    await assert.rejects(run, error => {
      refusal = { name: error.name, code: error.code, message: error.message };
      return true;
    });
    assert.deepEqual({ refusal, visible: await visible() }, {
      refusal: { name: "CoreError", code: expected, message: expected }, visible: conflict ? 2 : 0,
    });
    const after = await state(importScope);
    assert.deepEqual(after.archive, before.archive);
    assert.equal(after.denials.length, before.denials.length + (conflict ? 0 : 1));
    assert.equal(after.epoch, before.epoch + (conflict ? 0 : 1));
    assert.equal(after.revision, before.revision + (conflict ? 0 : 1));
  });
}

test("refused Raw import records forget denials with separate copies of Core", async t => {
  assert.notEqual(AdapterCoreError, ServiceCoreError);
  const { storage, seedRefusal, visible } = await openRefusedImport(t);
  await seedRefusal();
  const api = createMemoryService({ storage, config: {}, gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(), sha256Hex: sha256,
      hmacHex() { throw new Error("Unexpected fingerprint key"); } } });
  await assert.rejects(api.importRawMessages(importScope, importBatch), { code: "internal_error" });
  assert.equal(await visible(), 0);
});

test("refused import on a migrated window leaves retained Raw and pending capture intact", async t => {
  const directory = legacyScratch(t);
  const input = prepareInput(directory, await fixture(directory, 29, { localPrivacy: true }));
  editFixture(input.path, db => db.prepare(
    "INSERT INTO local_raw_hide_windows VALUES (?, 'personal', '', 10, 20)").run(personal.ownerId));
  await createLegacyBackup(input);
  await migrateLegacyStore(input);

  const { storage, state } = await open(t, undefined, input.destination);
  const scope = coreScope(personal);
  const session = { client: "codex", sessionId: "fixture" };
  const retained = { id: "retained", role: "user", content: "The lights are on.", occurredAtMs: 30 };
  const pending = { ...session, eventId: "pending", messages: [{ ...retained, id: "pending" }] };
  const incoming = { id: "incoming", role: "user", content: "The window is open.", occurredAtMs: 20 };
  const attempts = [];
  const api = service({ ...storage, raw: { ...storage.raw,
    ...(storage.raw.recordForgottenImportSources && {
      async recordForgottenImportSources(...args) {
        const result = await storage.raw.recordForgottenImportSources(...args);
        attempts.push({ ...result, ...args[4] });
        return result;
      },
    }),
  } });
  assert.deepEqual(await api.importRawMessages(scope, [{ ...session, messages: [retained] }]),
    { imported: 1, duplicate: 0, suppressed: 0, invalid: 0 });
  assert.equal((await api.enqueueCapture(scope, pending)).status, "accepted");
  await seedFact(storage, { ...scope, actionId: "fixture", origin: "forget", kind: "rawSpan",
    sessionKeyHash: storage.hashSessionKey(scope, session.client, session.sessionId), messageKey: incoming.id,
    startUtf16: 0, endUtf16: incoming.content.length, contentDigest: sha256(incoming.content) });

  const status = () => storage.uow.run(scope.owner, { readOnly: true },
    tx => storage.capture.status(tx, scope, pending.eventId, session.client));
  const raw = () => api.listRawMessages(scope, { cursor: null, limit: 20 });
  const before = await state(scope);
  const visible = await raw();
  assert.ok(visible.items.some(({ messageId }) => messageId === retained.id));
  assert.deepEqual(await status(), { status: "pending" });

  await assert.rejects(api.importRawMessages(scope, [{ ...session, messages: [incoming] }]),
    { name: "CoreError", code: "ineligible", message: "ineligible" });
  assert.deepEqual(await state(scope), before);
  assert.deepEqual(await raw(), visible);
  assert.deepEqual(await status(), { status: "pending" });
  assert.deepEqual(attempts, [{ denied: 0, forgotten: [] }]);
});
