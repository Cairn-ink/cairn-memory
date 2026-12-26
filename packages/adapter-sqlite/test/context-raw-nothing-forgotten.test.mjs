// Whether a memory was ever forgotten or corrected. The suppression epoch cannot tell: the upgrade from the previous
// engine starts it at a number that also counted saves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openMemoryCore } from "../../../core/index.mjs";
import { openSqliteAdapter } from "../src/index.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { editFixture, fixture, scratch as directory } from "./legacy/fixtures.mjs";
import { admit, coreScope, createLegacyBackup, ok, personal, prepareInput } from "./migration-fixtures.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = coreScope(personal);

async function open(t, path) {
  const adapter = await openSqliteAdapter(path, { capabilities: { contextRead: true, contextRawRead: true, documentCards: true } });
  t.after(() => adapter.close());
  const ask = (work, owner = scope.owner) => adapter.uow.run(owner, { readOnly: true }, work);
  return { adapter, nothingForgotten: owner => ask(tx => adapter.contextRead.raw.nothingForgotten(tx, owner ?? scope.owner), owner),
    epoch: () => ask(tx => adapter.suppressions.epoch(tx, scope.owner)) };
}

for (const layout of [29, 53]) for (const change of ["nothing", "forget", "correct"]) {
  test(`layout ${layout}, ${change} before the upgrade`, async t => {
    const folder = directory(t);
    const input = prepareInput(folder, await fixture(folder, layout, { localPrivacy: true }));
    const engine = openMemoryCore({ path: input.path, raw: true, rawSearch: false });
    try {
      const { id: memoryId, revision: expectedRevision } = admit(engine, "The ferry leaves at nine.");
      const target = { namespace: personal, memoryId, expectedRevision };
      if (change === "forget") ok(engine.forget(target));
      if (change === "correct") ok(engine.correct({ ...target, kind: "fact", content: "The ferry leaves at ten.",
        receipt: { client: "manual", sessionId: "synthetic", eventId: "correction", role: "user", excerpt: "The ferry leaves at ten." } }));
    } finally {
      await engine.close();
    }
    await createLegacyBackup(input);
    await migrateLegacyStore(input);
    const f = await open(t, input.destination);
    if (layout === 29) assert.ok(await f.epoch() > 0n);
    assert.equal(await f.nothingForgotten(), change === "nothing");
  });
}

test("a message that came again with other words and a deleted conversation do not count, a forget does", async t => {
  const file = scratch();
  t.after(file.remove);
  const f = await open(t, file.path), { adapter } = f;
  const session = { client: "codex", sessionId: "talk" };
  const write = work => adapter.uow.run(scope.owner, { pauseLock: true }, work);
  const say = (id, content) => write(tx => adapter.raw.archive(tx, { ...session, scope, eventId: id, payloadDigest: sha256(content) },
    [{ id: "message", role: "user", content, occurredAtMs: 1 }]));
  await say("first", "The kettle is broken.");
  await say("second", "The kettle is fixed.");
  await write(tx => adapter.raw.deleteConversation(tx, scope, session));
  assert.deepEqual(editFixture(file.path, db => db.prepare(
    "SELECT DISTINCT substr(fingerprint, 1, instr(fingerprint, ':')) AS kind FROM cairn_legacy_denials ORDER BY kind").all().map(row => row.kind)),
  ["card-conflict:", "read-receipt-address-v1:"]);
  assert.ok(await f.epoch() > 0n);
  assert.equal(await f.nothingForgotten(), true);
  await seedFact(adapter, { ...scope, kind: "identity", origin: "forget", actionId: "forget", memoryId: "gone" });
  assert.deepEqual([await f.nothingForgotten(), await f.nothingForgotten("somebody else")], [false, true]);
});
