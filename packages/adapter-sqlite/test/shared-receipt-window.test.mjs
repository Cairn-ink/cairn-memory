import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { createMemoryService } from "@cairn-ink/core/service";
import { openMemoryCore } from "../../../core/index.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { legacyRawHash } from "../src/migrate/raw-privacy.mjs";
import { forgottenSharerReceiptDenial, receiptAddressDenial, receiptIdentityDenial, receiptIdentityKey } from "../src/receipt-identity.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { editFixture, fixture, scratch } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, ok, prepareInput, project, sha256 } from "./migration-fixtures.mjs";

const scope = coreScope(project);
const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
const source = { kind: "mcp", client: null, sessionId: null };
const forgottenText = "The synthetic marten carries a map.";
const survivingText = "The synthetic heron carries a compass.";
const receipt = { client: "manual", sessionId: "synthetic-shared", messageId: "synthetic-turn",
  role: "user", occurredAtMs: null, excerpt: "A synthetic patch of indigo cloth." };
const { sessionId } = receipt;
const flags = { inspect: true, contextRead: true, rawArchive: true };
const read = (adapter, fn) => adapter.uow.run(scope.owner, { readOnly: true }, fn);
const write = (adapter, fn) => adapter.uow.run(scope.owner, { pauseLock: true }, fn);

async function open(t, path) {
  const adapter = await openSqliteAdapter(path, { capabilities: flags });
  t.after(() => adapter.close());
  return adapter;
}

const windowReceipt = { ...receipt, client: "claude-code", messageId: "11111111-1111-4111-8111-111111111111" };

async function migrateWindow(t, { occurredAtMs, marker, role = receipt.role, other } = {}) {
  const directory = scratch(t);
  const legacy = await fixture(directory, occurredAtMs === undefined ? 29 : 53, { localPrivacy: true });
  const input = prepareInput(directory, legacy);
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false });
  let survivor, elsewhere;
  try {
    const independent = { client: windowReceipt.client, sessionId, eventId: windowReceipt.messageId, role, excerpt: receipt.excerpt,
      ...(occurredAtMs === undefined ? {} : { occurredAt: new Date(occurredAtMs).toISOString() }) };
    const forgotten = admit(engine, forgottenText, project);
    survivor = admit(engine, survivingText, project, [independent]);
    if (other) elsewhere = admit(engine, survivingText, other, [independent]);
    ok(engine.forget({ namespace: project, memoryId: forgotten.id, expectedRevision: forgotten.revision }));
    assert.deepEqual(ok(engine.get({ namespace: project, memoryId: survivor.id })).receipts.map(r => r.excerpt), [receipt.excerpt]);
  } finally {
    await engine.close();
  }
  if (marker) editFixture(input.path, db => db.prepare("INSERT INTO suppressed VALUES (?, ?, ?, ?)")
    .run(project.ownerId, project.scope, project.projectId, marker));
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const path = input.destination;
  const windows = editFixture(path, db => {
    const { body } = db.prepare("SELECT body FROM cairn_receipts WHERE memory_id = ?").get(survivor.id);
    const stored = JSON.parse(body);
    assert.equal(stored.legacyRawAncestryEmpty, true);
    assert.equal(stored.occurredAtMs, occurredAtMs ?? null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM cairn_raw_messages").get().n, 0);
    return db.prepare("SELECT body FROM cairn_migrated_raw_privacy WHERE kind = 'window'").all()
      .map(row => JSON.parse(row.body));
  });
  assert.ok(windows.length > 0);
  if (occurredAtMs !== undefined) assert.ok(windows.some(([start, end]) => start <= occurredAtMs && occurredAtMs <= end));
  return { path, survivor, elsewhere, windows };
}

async function assertWindowReceipt(adapter, survivor, visible) {
  const api = contextReadTestService(adapter);
  const view = await api.inspect(scope, { memoryId: survivor.id });
  assert.deepEqual(view.receipts.map(r => r.excerpt), visible ? [receipt.excerpt] : []);
  const ref = { type: "memory", id: survivor.id, scope, revision: survivor.revision };
  const [evidence] = await read(adapter, tx => adapter.contextRead.evidence(tx, readSet, [ref], "current"));
  assert.equal(evidence.text, survivingText);
  assert.deepEqual(evidence.receipts.map(r => r.excerpt), visible ? [receipt.excerpt] : []);
}

test("carried Raw time windows leave attested independent receipts visible", async t => {
  const { path, survivor } = await migrateWindow(t);
  await assertWindowReceipt(await open(t, path), survivor, true);
});

test("a missing or negative cold ancestry attestation keeps the imported window in force", async t => {
  const { path, survivor } = await migrateWindow(t);
  const adapter = await open(t, path);
  await assertWindowReceipt(adapter, survivor, true);
  for (const expression of ["json_remove(body, '$.legacyRawAncestryEmpty')", "json_set(body, '$.legacyRawAncestryEmpty', json('false'))"]) {
    editFixture(path, db => db.prepare(`UPDATE cairn_receipts SET body = ${expression} WHERE memory_id = ?`).run(survivor.id));
    await assertWindowReceipt(adapter, survivor, false);
  }
});

test("importing a Raw row at the attested address restores the imported window check", async t => {
  const { path, survivor, windows } = await migrateWindow(t);
  const adapter = await open(t, path);
  await assertWindowReceipt(adapter, survivor, true);
  // An outside-window Raw event can be accepted. The legacy receipt's own
  // unknown event time is still subject to the window once that row exists.
  const occurredAtMs = Math.max(...windows.map(([, end]) => end)) + 60_000;
  assert.deepEqual(await write(adapter, tx => adapter.raw.importArchive(tx, scope, windowReceipt, [
    { id: windowReceipt.messageId, role: receipt.role, content: receipt.excerpt, occurredAtMs },
  ])), { archived: 1, existing: 0, withheld: 0 });
  await assertWindowReceipt(adapter, survivor, false);
  editFixture(path, db => db.prepare("DELETE FROM cairn_migrated_raw_privacy WHERE kind = 'window'").run());
  await assertWindowReceipt(adapter, survivor, true);
});

test("a post-cutover forget window withholds an attested receipt with no Raw row", async t => {
  const now = Date.now();
  const { path, survivor } = await migrateWindow(t, { occurredAtMs: now });
  const adapter = await open(t, path);
  await assertWindowReceipt(adapter, survivor, true);
  const unused = () => assert.fail("Unexpected provider call");
  const countTokens = () => 1;
  const api = createMemoryService({ storage: adapter, config: { explicitWindowFence: { enabled: true } },
    clock: { nowMs: () => now, monotonicMs: () => 0, sha256Hex: async value => sha256(value), hmacHex: unused },
    gate: { assertOpen() {} }, tokens: { countTokens },
    model: { model: "synthetic", contextWindow: 4096, call: unused, countTokens },
    embedder: { model: "synthetic", dimensions: 2, embed: async texts => texts.map(() => new Float32Array([1, 0])) },
  });
  const target = await api.save(scope, "A separate synthetic owl keeps a ledger.", source, "fact");
  assert.equal(target.status, "saved");
  assert.equal((await api.forget(scope, target.item.id, source)).status, "forgotten");
  editFixture(path, db => {
    const { body } = db.prepare("SELECT body FROM cairn_suppression_facts WHERE json_extract(body, '$.kind') = 'window'").get();
    assert.deepEqual(JSON.parse(body).window, { startMs: now - 1_800_000, endMs: now + 1_800_000 });
    assert.equal(db.prepare("SELECT count(*) AS n FROM cairn_raw_messages").get().n, 0);
  });
  await assertWindowReceipt(adapter, survivor, false);
});

const insertDenial = (db, value) => db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...scopeKey(scope), value);
const insertRawRule = (db, kind, selector, body) => db.prepare("INSERT INTO cairn_migrated_raw_privacy VALUES (?, ?, ?, ?, ?, ?)")
  .run(...scopeKey(scope), JSON.stringify(windowReceipt.client), kind, selector, JSON.stringify(body));

for (const [name, deny] of [
  ["address", db => insertDenial(db, receiptAddressDenial(windowReceipt))],
  ["receipt identity", db => insertDenial(db, receiptIdentityDenial(receiptIdentityKey(windowReceipt)))],
  ["span", (db, hash) => insertRawRule(db, "span", hash, [windowReceipt.messageId, 0, 1])],
  ["event", db => insertRawRule(db, "event", windowReceipt.messageId, null)],
  ["session", (db, hash) => db.prepare("INSERT INTO cairn_raw_fences VALUES (?, ?, ?)").run(...scopeKey(scope), hash)],
  ["UUID", db => {
    const { session_hash_key } = db.prepare("SELECT session_hash_key FROM cairn_store").get();
    return insertRawRule(db, "uuid", legacyRawHash(session_hash_key, scope, "local-raw-forgotten-uuid-v1",
      windowReceipt.client, windowReceipt.messageId), null);
  }],
]) {
  test(`the imported window bypass still enforces the ${name} denial`, async t => {
    const { path, survivor } = await migrateWindow(t);
    const adapter = await open(t, path);
    await assertWindowReceipt(adapter, survivor, true);
    editFixture(path, db => deny(db, adapter.hashSessionKey(scope, windowReceipt.client, sessionId)));
    await assertWindowReceipt(adapter, survivor, false);
  });
}

const legacyAddressMarker = (role, messageId = windowReceipt.messageId) => "rs1:a:" + sha256(JSON.stringify([
  "receipt-source-address-v1", windowReceipt.client, sessionId, messageId, role,
]));

async function assertLegacyAddressDenial(t, { denied, retained, removeWindows }) {
  // The legacy digest is role-bound. Migration must deny the retained address
  // even when the independent receipt of the other role passed the legacy canonical read.
  const marker = legacyAddressMarker(denied);
  const { path, survivor } = await migrateWindow(t, { marker, role: retained });
  if (removeWindows) editFixture(path, db => db.prepare("DELETE FROM cairn_migrated_raw_privacy WHERE kind = 'window'").run());
  const adapter = await open(t, path);
  await assertWindowReceipt(adapter, survivor, false);
  const ref = { type: "memory", id: survivor.id, namespace: scope.namespace };
  const [hydrated] = await read(adapter, tx => adapter.hydrate.hydrate(tx, readSet, [ref], "export"));
  assert.equal(hydrated.memory.text, survivingText);
  assert.deepEqual(hydrated.receipts, []);
  editFixture(path, db => {
    const denials = db.prepare("SELECT fingerprint FROM cairn_legacy_denials WHERE owner_id = ? AND namespace_key = ?")
      .all(...scopeKey(scope)).map(row => row.fingerprint);
    assert.ok(denials.includes(marker));
    assert.ok(denials.includes(forgottenSharerReceiptDenial(windowReceipt)));
  });
  await adapter.close();
  for (const file of [path, path + "-wal"].filter(existsSync)) assert.equal(readFileSync(file).includes(receipt.excerpt), false, file);
}

test("legacy rs1 address denial still withholds a receipt attested to have no Raw ancestry", async t => {
  await assertLegacyAddressDenial(t, { denied: "assistant", retained: "user" });
});

for (const [denied, retained, removeWindows] of [
  ["assistant", "user", true], ["user", "assistant", false], ["user", "assistant", true],
]) {
  test(`a legacy ${denied} address denial withholds the ${retained} receipt ${removeWindows ? "without" : "with"} imported windows`, async t => {
    await assertLegacyAddressDenial(t, { denied, retained, removeWindows });
  });
}

test("an address denial for the other role refuses its Raw turn when the receipt was already withheld", async t => {
  const directory = scratch(t);
  const input = prepareInput(directory, await fixture(directory, 29, { localPrivacy: true }));
  const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false });
  let survivor;
  try {
    survivor = admit(engine, survivingText, project, [{ client: windowReceipt.client, sessionId,
      eventId: windowReceipt.messageId, role: receipt.role, excerpt: receipt.excerpt }]);
  } finally {
    await engine.close();
  }
  editFixture(input.path, db => {
    const { receipt_key } = db.prepare("SELECT receipt_key FROM receipts WHERE memory_id = ?").get(survivor.id);
    const insert = db.prepare("INSERT INTO suppressed VALUES (?, ?, ?, ?)");
    for (const marker of ["rs1:i:" + receipt_key, legacyAddressMarker("assistant")]) {
      insert.run(project.ownerId, project.scope, project.projectId, marker);
    }
  });
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const adapter = await open(t, input.destination);
  await assertWindowReceipt(adapter, survivor, false);
  const turn = id => ({ id, role: receipt.role, content: receipt.excerpt, occurredAtMs: Date.now() });
  const archive = id => write(adapter, tx => adapter.raw.importArchive(tx, scope, windowReceipt, [turn(id)]));
  assert.deepEqual(await archive(windowReceipt.messageId), { archived: 0, existing: 0, withheld: 1 });
  assert.deepEqual(await archive("44444444-4444-4444-8444-444444444444"), { archived: 1, existing: 0, withheld: 0 });
});

test("a legacy rs1 address denial for another message leaves the receipt visible", async t => {
  const marker = legacyAddressMarker("assistant", "22222222-2222-4222-8222-222222222222");
  const { path, survivor } = await migrateWindow(t, { marker });
  await assertWindowReceipt(await open(t, path), survivor, true);
  assert.equal(readFileSync(path).includes(receipt.excerpt), true);
});

test("a legacy rs1 address denial leaves the same address in another project visible", async t => {
  const other = { ...project, projectId: "synthetic-other-project" };
  const { path, survivor, elsewhere } = await migrateWindow(t, { marker: legacyAddressMarker("assistant"), other });
  const adapter = await open(t, path);
  await assertWindowReceipt(adapter, survivor, false);
  const view = await contextReadTestService(adapter).inspect(coreScope(other), { memoryId: elsewhere.id });
  assert.deepEqual(view.receipts.map(r => r.excerpt), [receipt.excerpt]);
});

test("a converted address denial hides only Cards that cite the denied message", async t => {
  const { path, survivor } = await migrateWindow(t, { marker: legacyAddressMarker("assistant") });
  // Conversion carries no Cards, so both are written afterwards through the storage port.
  // The imported windows also hide Cards without a Raw row; remove them to isolate the address denial.
  editFixture(path, db => {
    assert.equal(db.prepare("SELECT count(*) AS n FROM cairn_document_cards").get().n, 0);
    db.prepare("DELETE FROM cairn_migrated_raw_privacy WHERE kind = 'window'").run();
  });
  const cardFlags = { ...flags, documentCards: true };
  const body = "A synthetic Card body about a lantern.";
  const denied = { client: windowReceipt.client, sessionId, messageId: windowReceipt.messageId };
  const control = { ...denied, messageId: "33333333-3333-4333-8333-333333333333" };
  const first = await openSqliteAdapter(path, { capabilities: cardFlags });
  try {
    for (const [id, sourceMessage] of [["denied-card", denied], ["control-card", control]]) {
      const put = await write(first, tx => first.documentCards.put(tx, scope, { id, scope, origin: "router", title: "Synthetic card",
        body, contentHash: sha256(body), date: null, sourceMessage, sourceMemories: [],
        sentences: [{ start: 0, end: body.length, source: sourceMessage }], stale: [] }));
      assert.equal(put.status, "inserted");
    }
  } finally {
    await first.close();
  }
  const adapter = await openSqliteAdapter(path, { capabilities: cardFlags });
  t.after(() => adapter.close());
  assert.equal(await read(adapter, tx => adapter.documentCards.get(tx, scope, "denied-card")), null);
  assert.equal((await read(adapter, tx => adapter.documentCards.get(tx, scope, "control-card"))).body, body);
  await assertWindowReceipt(adapter, survivor, false);
});

for (const { layout, client, messageId, forgot, later } of [
  { layout: 18, client: "claude-code", messageId: windowReceipt.messageId, forgot: "assistant", later: "user" },
  { layout: 29, client: "manual", messageId: receipt.messageId, forgot: "user", later: "assistant" },
]) {
  test(`layout ${layout}: an address denial for the ${forgot} turn with no surviving receipt still hides a later ${later} turn`, async t => {
    const directory = scratch(t);
    const input = prepareInput(directory, await fixture(directory, layout, { localPrivacy: layout !== 18 }));
    const engine = openMemoryCore({ path: input.path, ...(layout !== 18 && { raw: true, rawSearch: false }) });
    try {
      // The legacy forget deletes the only receipt, so conversion has none to project from.
      const forgotten = admit(engine, forgottenText, project, [{ client, sessionId, eventId: messageId, role: forgot, excerpt: receipt.excerpt }]);
      ok(engine.forget({ namespace: project, memoryId: forgotten.id, expectedRevision: forgotten.revision }));
    } finally {
      await engine.close();
    }
    await createLegacyBackup(input);
    await migrateLegacyStore(input);
    const adapter = await openSqliteAdapter(input.destination, { capabilities: { ...flags, contextRawRead: true } });
    t.after(() => adapter.close());
    const api = createMemoryService({ profile: "keyless-local", storage: adapter, clock: assemblyClock(),
      contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
    const occurredAtMs = Date.now() - 30 * 86_400_000;
    const delivered = async (id, excerpt, text) => {
      const address = { client, sessionId, messageId: id };
      await write(adapter, tx => adapter.raw.importArchive(tx, scope, address, [{ id, role: later, content: excerpt, occurredAtMs }]));
      const raw = await api.readContext(readSet, { query: excerpt, types: ["memory"], intent: "current", semantic: false, deadlineMs: 5000 });
      const memory = await write(adapter, tx => adapter.memories.insert(tx, scope, { text, textHash: "sha256:" + sha256(text), kind: "fact",
        origin: "explicit", source, confidence: 1, embedding: null }, [{ ...address, role: later, occurredAtMs, excerpt }], Date.now()));
      const view = await contextReadTestService(adapter).inspect(scope, { memoryId: memory.id });
      const ref = { type: "memory", id: memory.id, scope, revision: memory.revision };
      const [evidence] = await read(adapter, tx => adapter.contextRead.evidence(tx, readSet, [ref], "current"));
      assert.equal(evidence.text, text);
      return { raw: raw.assembly.items.some(item => item.layer === "Raw" && item.body.includes(excerpt)),
        inspect: view.receipts.map(row => row.excerpt), evidence: evidence.receipts.map(row => row.excerpt) };
    };
    assert.deepEqual(await delivered(messageId, receipt.excerpt, survivingText), { raw: false, inspect: [], evidence: [] });
    const control = "A synthetic albatross folds a paper lantern.";
    assert.deepEqual(await delivered("55555555-5555-4555-8555-555555555555", control, "The synthetic otter keeps a ledger."),
      { raw: true, inspect: [control], evidence: [control] });
  });
}
