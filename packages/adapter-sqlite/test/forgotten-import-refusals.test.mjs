import assert from "node:assert/strict";
import test from "node:test";
import { allDigests, CoreError as AdapterCoreError } from "@cairn-ink/core";
import { hostedV1Digest } from "@cairn-ink/core";
import { forgottenImportRefusalTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { forgottenSourceFixture } from "@cairn-ink/conformance/forgotten-source-memories";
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
      // The shared fixture uses a hosted namespace. Exercise the capture gate
      // on its snapshot and use the unmanaged store for the denial write.
      const storeId = "fixture";
      const bound = createSqliteAdapter({ ...db, controls: { storeId, evidence: {
        scopedCaptureControls: true, localRawPrivacy: false, consent: [], rawControls: [],
        episodeControls: [],
      } } }, { localAuthority: { scope, client: "capture", storeId } });
      return { ...storage, suppressions: bound.suppressions };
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
  async function seedForgetText() {
    await seedFact(storage, { ...importScope, actionId: "fixture", origin: "forget", kind: "text", mode: "exact",
      text: { digests: await allDigests(importTarget.content), keyId: null } });
    assert.equal(await visible(), 2);
  }
  return { ...opened, visible, seedForgetText, async seedRefusal() {
    const base = { ...importScope, actionId: "fixture", origin: "forget" };
    // A span from a memory forget blocks the snapshot while the other citing memories remain visible.
    await seedFact(storage, { ...base, kind: "identity", memoryId: "unrelated-memory" });
    await seedFact(storage, { ...base, kind: "rawSpan", messageKey: importTarget.id,
      sessionKeyHash: storage.hashSessionKey(importScope, importSession.client, importSession.sessionId),
      startUtf16: 0, endUtf16: importTarget.content.length, contentDigest: sha256(importTarget.content) });
    await seedForgetText();
  } };
}

function bindImportCapture(bindCapture, scenario) {
  const namespace = scenario.otherNamespace ? project : personal;
  const row = { owner_id: namespace.ownerId, scope: namespace.scope, project_id: namespace.projectId ?? "" };
  const grant = { ...row, client: importSession.client, target_id: "target", revision: "1", consent_generation: "consent",
    automatic_capture_enabled: scenario.automaticOff ? "0" : "1", raw_notice_version: "local-plain-v1" };
  const grantFields = scenario.undefinedGrantFields ? {
    targetId: undefined, expectedControlRevision: undefined, expectedConsentGeneration: undefined,
    expectedNamespaceGeneration: undefined, expectedRawRevision: undefined,
  } : {
    targetId: "target", expectedControlRevision: scenario.stale ? 0 : 1, expectedConsentGeneration: "consent",
    expectedNamespaceGeneration: "namespace", expectedRawRevision: 0,
  };
  return bindCapture({ scope: coreScope(namespace), client: importSession.client, storeId: "fixture", ...grantFields }, {
    consent: scenario.missingGrant ? [] : [grant],
    episodeControls: [{ ...row, generation: "namespace", paused: scenario.paused ? "1" : "0",
      enabled: scenario.disabled ? "0" : "1" }],
  });
}

test("SQLite Raw import uses the matched positions from its successful text-only retry", async t => {
  const { storage, seedRefusal, visible } = await openRefusedImport(t);
  await seedRefusal();
  const attempts = [];
  const optionsSeen = [];
  const api = service({
    ...storage,
    suppressions: {
      ...storage.suppressions,
      async snapshot(tx, scope, candidates) {
        attempts.push(candidates);
        return storage.suppressions.snapshot(tx, scope, candidates);
      },
    },
    raw: {
      ...storage.raw,
      recordForgottenImportSources(tx, scope, session, messages, options) {
        optionsSeen.push(options);
        return storage.raw.recordForgottenImportSources(tx, scope, session, messages, options);
      },
    },
  });

  await assert.rejects(api.importRawMessages(importScope, importBatch), { code: "ineligible" });
  assert.deepEqual(attempts, [{ ...importSession, occurredAtMs: [importTarget.occurredAtMs] }, {}]);
  assert.deepEqual(optionsSeen, [{ forgotten: [0] }]);
  assert.equal(await visible(), 0);
});

for (const scenario of [
  { name: "another namespace", otherNamespace: true },
  { name: "a stale control revision", stale: true },
  { name: "automatic capture off", automaticOff: true },
  { name: "a paused namespace", paused: true },
  { name: "a disabled namespace", disabled: true },
]) {
  test(`deny-only SQLite import respects managed authority with ${scenario.name}`, async t => {
    const { bindCapture, seedRefusal, state, visible } = await openRefusedImport(t);
    const bound = bindImportCapture(bindCapture, scenario);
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

for (const { name, undefinedGrantFields } of [
  { name: "a complete binding" },
  { name: "undefined grant fields", undefinedGrantFields: true },
]) {
  test(`deny-only SQLite import rejects a missing grant with ${name}`, async t => {
    const { bindCapture, seedRefusal, state, visible } = await openRefusedImport(t);
    const api = service(bindImportCapture(bindCapture, { missingGrant: true, undefinedGrantFields }));
    await seedRefusal();
    const before = await state(importScope);
    const refusal = await api.importRawMessages(importScope, importBatch).then(
      () => null, ({ name, code, message }) => ({ name, code, message }));
    const after = await state(importScope);
    assert.deepEqual({ refusal, denials: after.denials.length - before.denials.length, visible: await visible() }, {
      refusal: { name: "CoreError", code: "revision_conflict", message: "revision_conflict" },
      denials: 0, visible: 2,
    });
    assert.deepEqual(after, before);
  });
}

const captureRefusals = [
  { name: "automatic capture off", automaticOff: true },
  { name: "a paused namespace", paused: true },
  { name: "a disabled namespace", disabled: true },
];

for (const scenario of [
  ...captureRefusals.map(scenario => ({ ...scenario, name: `${scenario.name} and a stale grant`, stale: true })),
  { name: "a missing grant", missingGrant: true },
  ...captureRefusals.map(scenario => ({ ...scenario, name: `${scenario.name} and a current grant` })),
  { name: "an unmanaged store", unmanaged: true },
]) {
  test(`SQLite importArchive preserves counts and checks denial authority with ${scenario.name}`, async t => {
    const { storage, bindCapture, seedForgetText, state, visible } = await openRefusedImport(t);
    const active = scenario.unmanaged ? storage : bindImportCapture(bindCapture, scenario);
    await seedForgetText();
    const before = await state(importScope);
    const api = service(active);
    assert.deepEqual(await api.importRawMessages(importScope, importBatch),
      { imported: 0, duplicate: 0, suppressed: 1, invalid: 0 });
    const after = await state(importScope);
    const denied = scenario.stale || scenario.missingGrant ? 0 : 1;
    assert.deepEqual({ denials: after.denials.length - before.denials.length, visible: await visible() },
      { denials: denied, visible: denied ? 0 : 2 });
    assert.deepEqual(after.archive, before.archive);
    assert.equal(after.epoch, before.epoch + denied);
    assert.equal(after.revision, before.revision + denied);
  });
}

test("a managed snapshot capture refusal preserves the public error and records the denial with a current grant", async t => {
  const { bindCapture, seedForgetText, state, visible } = await openRefusedImport(t);
  const bound = bindImportCapture(bindCapture, { paused: true });
  const api = service({ ...bound, suppressions: { ...bound.suppressions,
    snapshot(tx, scope, { client, sessionId }) {
      return bound.suppressions.snapshot(tx, scope, { client, sessionId });
    },
  } });
  await seedForgetText();
  const before = await state(importScope);
  await assert.rejects(() => api.importRawMessages(importScope, importBatch),
    { name: "CoreError", code: "capture_disabled", message: "capture_disabled" });
  const after = await state(importScope);
  assert.equal(await visible(), 0);
  assert.deepEqual(after.archive, before.archive);
  assert.equal(after.denials.length, before.denials.length + 1);
  assert.equal(after.epoch, before.epoch + 1);
  assert.equal(after.revision, before.revision + 1);
});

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

test("SQLite refused Raw import matches the original fullwidth sentence boundary", async t => {
  const { storage, state } = await open(t, { semanticRetrieval: true, placement: true });
  const sentence = "Keep the door shut!";
  const content = `Before．${sentence} After.`;
  const attempts = [];
  let importing = false;
  const f = await forgottenSourceFixture(() => ({
    ...storage,
    suppressions: {
      ...storage.suppressions,
      snapshot(tx, scope, candidates) {
        if (!importing) return storage.suppressions.snapshot(tx, scope, candidates);
        attempts.push(candidates);
        throw new AdapterCoreError("ineligible");
      },
    },
  }), t, { omittedArchiveIds: ["target"] });
  const { receipts: [{ client, sessionId, messageId: id, role, occurredAtMs }] } =
    await f.service.read(f.scope, { type: "memory", id: f.ids[0] });
  await f.record({ kind: "text", origin: "forget", mode: "full", text: { digests: [await hostedV1Digest(sentence)] } });
  await f.visibility(f.ids);
  assert.deepEqual(await f.rawIds(), ["control"]);
  const before = await state(f.scope);

  const logs = [];
  for (const method of ["log", "info", "debug", "warn", "error"]) t.mock.method(console, method, (...args) => logs.push(args));
  importing = true;
  await assert.rejects(f.service.importRawMessages(f.scope, [{ client, sessionId, messages: [{ id, role, content, occurredAtMs }] }]),
    { code: "ineligible" });
  importing = false;
  assert.deepEqual(attempts, [{ client, sessionId, occurredAtMs: [occurredAtMs] }, {}]);
  await f.visibility(f.control);
  assert.deepEqual(await f.rawIds(), ["control"]);
  const { archive, denials } = await state(f.scope);
  assert.deepEqual(archive, before.archive);
  assert.equal(denials.length, 1);
  assert.ok(!JSON.stringify([archive, denials, logs]).includes(content));
});

test("SQLite deny-only Raw import validates originals as positional data", async t => {
  const { storage } = await open(t);
  const scope = { owner: "fixture", namespace: null };
  const session = { client: "capture", sessionId: "session" };
  const messages = [{ id: "target", role: "user", content: "Prepared text.", occurredAtMs: 10 }];
  const deny = options => storage.uow.run(scope.owner, { pauseLock: true },
    tx => storage.raw.recordForgottenImportSources(tx, scope, session, messages, options));
  assert.deepEqual(await deny({ forgotten: [], originals: ["Original text."] }), { denied: 0 });
  for (const options of [
    { forgotten: [], originals: [] },
    { forgotten: [], originals: [10] },
    { forgotten: [], originals: ["Original text."], unknown: true },
    { forgotten: [], get originals() { assert.fail("Read an accessor"); } },
    Object.assign(Object.create({ originals: ["Original text."] }), { forgotten: [] }),
  ]) {
    await assert.rejects(deny(options), { code: "invalid_input" });
  }
});

test("SQLite refused Raw import forwards a NUL-padded original without denying the address", async t => {
  const { storage, seedRefusal, state, visible } = await openRefusedImport(t);
  await seedRefusal();
  const before = await state(importScope);
  const prepared = "An ordinary turn.";
  const content = "\0".repeat(20_001) + prepared;
  const seen = [];
  const api = service({
    ...storage,
    raw: {
      ...storage.raw,
      recordForgottenImportSources(tx, scope, session, messages, options) {
        seen.push({ originals: options.originals, content: messages[0].content });
        return storage.raw.recordForgottenImportSources(tx, scope, session, messages, options);
      },
    },
  });
  await assert.rejects(api.importRawMessages(importScope, [{ ...importSession, messages: [{ ...importTarget, content }] }]),
    { code: "ineligible" });
  assert.deepEqual(seen, [{ originals: [content], content: prepared }]);
  assert.equal(await visible(), 2);
  assert.deepEqual(await state(importScope), before);
});

for (const matches of [true, false]) {
  test(`SQLite refused import with a missing shingle key and ${matches ? "an original SHA match" : "no definite match"}`, async t => {
    const { storage, state } = await open(t);
    const sentence = "Keep the door shut!";
    const fact = { ...importScope, kind: "text", origin: "forget", mode: "full" };
    await seedFact(storage, { ...fact, actionId: "shingles",
      text: { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: "retired", shingles: ["0".repeat(64)] } });
    await seedFact(storage, { ...fact, actionId: "digest", text: { digests: [await hostedV1Digest(sentence)] } });
    const before = await state(importScope);
    const api = service({ ...storage,
      suppressions: { ...storage.suppressions, async snapshot() { throw new AdapterCoreError("ineligible"); } },
    });
    const content = matches ? `Before．${sentence} After.` : "An ordinary turn.";
    await assert.rejects(api.importRawMessages(importScope, [{ ...importSession, messages: [{ ...importTarget, content }] }]),
      { code: "ineligible", message: "ineligible" });
    const after = await state(importScope);
    assert.deepEqual(after.archive, before.archive);
    assert.equal(after.denials.length, before.denials.length + Number(matches));
  });
}

for (const scenario of ["missing shingle key", "prepared sentence cap", "forwarded legacy Core exact HMAC"]) {
  test(`SQLite deny-only stub checks ${scenario}`, async () => {
    const { coreFingerprintLabels, factBody, legacyExactMac, userFingerprintKey } = await import("@cairn-ink/core");
    const { importRawMethod } = await import("../../core/src/service/import.mjs");
    const { createRawStore } = await import("../src/raw.mjs");
    const scope = { owner: "fixture", namespace: null };
    const session = { client: "capture", sessionId: "fixture" };
    const key = scenario === "forwarded legacy Core exact HMAC"
      ? await userFingerprintKey(crypto.randomUUID(), scope.owner, coreFingerprintLabels) : null;
    const content = scenario === "prepared sentence cap" ? "Go. ".repeat(2001).trimEnd() : "An ordinary turn.";
    const text = key ? { digests: [{ alg: "hmac", pipeline: "core", redactionVersion: 1, keyId: key.id,
      value: await legacyExactMac(content, key, coreFingerprintLabels) }] } :
      { digests: [await hostedV1Digest("An unrelated sentence.")] };
    if (scenario === "missing shingle key") Object.assign(text, { keyId: "retired", shingles: ["0".repeat(64)] });
    const fact = { ...scope, kind: "text", origin: "forget", mode: key ? "exact" : "full", actionId: "forget", text };
    const rows = [{ fact_id: "forget", incarnation: "0".repeat(64), epoch: "1", created_at_ms: 0,
      action_id: JSON.stringify(fact.actionId), body: factBody(fact) }];
    const writes = [];
    let revisions = 0;
    const connection = { prepare(sql) {
      if (sql.includes("FROM cairn_suppression_facts")) return { all: () => rows };
      if (sql.includes("FROM cairn_raw_messages")) return { get: () => undefined };
      if (sql.startsWith("INSERT INTO cairn_legacy_denials")) {
        return { run: (...values) => { writes.push(values); return { changes: 1 }; } };
      }
      assert.fail("Unexpected SQLite statement in deny-only write");
    } };
    const { raw } = createRawStore((_tx, _owner, _options, action) => action(connection), () => "0".repeat(64), {},
      { advanceDerived() { revisions++; } });
    const importRaw = importRawMethod({ storage: {
      capabilities: { rawArchive: true, fingerprintKey: key !== null }, keys: { userKey: async () => key },
      uow: { run: (owner, _options, action) => action({ owner }) },
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      suppressions: { async snapshot(_tx, _scope, candidates) {
        if (candidates.occurredAtMs !== undefined || key === null) throw new ServiceCoreError("ineligible");
        return { passages: [{ fact }] };
      } },
      raw,
    } });
    await assert.rejects(importRaw(scope, [{ ...session, messages: [{ id: "target", role: "user", content, occurredAtMs: 10 }] }]),
      { code: "ineligible", message: "ineligible" });
    // Without a text-only snapshot, R2 did not treat this prepared cap as a denial.
    const expected = Number(scenario === "forwarded legacy Core exact HMAC");
    assert.equal(writes.length, expected);
    assert.equal(revisions, expected);
  });
}

for (const batch of [false, true]) {
  test(`SQLite commits the refused import with ${batch ? "a definite address and a key-only address" : "only a key-only address"}`, async t => {
    const { importRawMethod } = await import("../../core/src/service/import.mjs");
    const { storage, state } = await open(t);
    const outcomes = [];
    let ownerKeys = 0;
    const fact = { ...importScope, kind: "text", origin: "forget", mode: "full" };
    await seedFact(storage, { ...fact, actionId: "shingles",
      text: { digests: [await hostedV1Digest("An unrelated turn.")], keyId: "retired", shingles: ["0".repeat(64)] } });
    const sentence = "Keep the door shut!";
    if (batch) await seedFact(storage, { ...fact, actionId: "digest",
      text: { digests: [await hostedV1Digest(sentence)] } });
    const before = await state(importScope);
    const importRaw = importRawMethod({ storage: {
      ...storage, capabilities: { rawArchive: true, fingerprintKey: true },
      keys: { async userKey() { ownerKeys++; return null; } },
      uow: { async run(...args) {
        try {
          const result = await storage.uow.run(...args);
          outcomes.push("COMMIT");
          return result;
        } catch (error) {
          outcomes.push("ROLLBACK");
          throw error;
        }
      } },
      suppressions: { async snapshot() { throw new ServiceCoreError("ineligible"); } },
    } });
    const messages = [{ ...importTarget, content: "An ordinary turn." }];
    if (batch) messages.push({ ...importTarget, id: "definite", content: sentence });
    await assert.rejects(importRaw(importScope, [{ ...importSession, messages }]), { code: "ineligible" });
    const after = await state(importScope);
    const denials = after.denials.length - before.denials.length;
    assert.equal(ownerKeys, 0);
    t.diagnostic(`committed denials: ${denials}`);
    assert.deepEqual(outcomes, ["COMMIT"]);
    assert.deepEqual(after.archive, before.archive);
    if (batch) {
      assert.equal(denials, 1);
      const target = { ...importSession, messages: [messages[1]] };
      // Repeating just the definite address must find the original denial.
      await assert.rejects(importRaw(importScope, [target]), { code: "ineligible" });
      assert.deepEqual((await state(importScope)).denials, after.denials);
    }
  });
}
