import assert from "node:assert/strict";
import test from "node:test";
import { forgottenImportRefusalTests } from "@cairn-ink/conformance/forgotten-source-memories";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { contextEpochs } from "../src/context-read-state.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { editFixture, fixture, scratch as legacyScratch } from "./legacy/fixtures.mjs";
import { coreScope, createLegacyBackup, personal, prepareInput, service } from "./migration-fixtures.mjs";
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
  };
}

forgottenImportRefusalTests(test, t => open(t, { contextRead: true, semanticRetrieval: true, placement: true }), {
  captureControl: true,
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
