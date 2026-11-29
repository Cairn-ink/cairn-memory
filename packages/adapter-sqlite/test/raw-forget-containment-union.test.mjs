import assert from "node:assert/strict";
import test from "node:test";
import { allDigests, engineLegacyDigest, factIncarnationBody } from "@cairn-ink/core";
import { rawFactPolicy } from "../src/raw-facts.mjs";
import { forgottenReceiptAddressDenial, receiptAddressDenial } from "../src/receipt-identity.mjs";
import { scopeKey } from "../src/storage-values.mjs";
import { service } from "./migration-fixtures.mjs";
import { fixture, seedFact, sha256, testAccess } from "./storage-fixtures.mjs";

const scope = { owner: "synthetic-owner", namespace: null };
const session = { client: "synthetic-client", sessionId: "synthetic-session" };
const view = { owner: scope.owner, namespaces: [scope.namespace] };
const source = { kind: "mcp", client: null, sessionId: null };
const page = { cursor: null, limit: 10 };
const key = { ...session, scope, eventId: "synthetic-event", payloadDigest: sha256("synthetic-event") };
const message = (id, content) => ({ id, role: "user", content, occurredAtMs: 1 });
const control = message("control", "The hallway light is on.");
const textFact = (origin, digests) => ({
  ...scope, actionId: "synthetic-" + origin, kind: "text", origin, mode: "exact",
  text: { digests, keyId: null },
});

async function turnFixture(t, target, { archive = true } = {}) {
  const opened = await fixture();
  t.after(opened.close);
  const { adapter } = opened;
  assert.equal(await adapter.keys.userKey(scope.owner), null);
  const api = service(adapter);
  const rawIds = () => adapter.uow.run(scope.owner, { readOnly: true }, async tx =>
    (await adapter.raw.listRaw(tx, view, page)).items.map(({ messageId }) => messageId).sort());
  const importTurns = () => adapter.uow.run(scope.owner, { pauseLock: true },
    tx => adapter.raw.importArchive(tx, scope, session, [target, control]));
  const [citing, sibling] = await adapter.uow.run(scope.owner, { pauseLock: true }, async tx => {
    if (archive) assert.deepEqual(await adapter.raw.archive(tx, key, [target, control]), { archived: 2 });
    const insert = (text, turn) => adapter.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text), source, origin: "explicit", embedding: null, kind: "fact", confidence: 1,
    }, [{ ...session, messageId: turn.id, role: turn.role, occurredAtMs: turn.occurredAtMs }], 1);
    return [await insert("The entryway was inspected.", target), await insert("The hallway has lighting.", control)];
  });
  assert.deepEqual(await rawIds(), archive ? [control.id, target.id] : []);
  return { opened, adapter, api, rawIds, importTurns, citing, sibling };
}

test("a forgotten sentence ending before another terminator hides Raw and its citing memory", async t => {
  const text = "Keep the door shut!";
  const target = message("target", "Before. Keep the door shut!? After.");
  const { api, rawIds, citing, sibling } = await turnFixture(t, target);
  const exportIds = async () => (await api.exportMemories(scope, page)).items.map(({ id }) => id).sort();
  assert.deepEqual(await exportIds(), [citing.id, sibling.id].sort());

  const saved = await api.save(scope, text, source, "fact");
  assert.equal(saved.status, "saved");
  assert.equal((await api.forget(scope, saved.item.id, source)).status, "forgotten");

  assert.deepEqual({ raw: await rawIds(), memories: await exportIds() }, { raw: [control.id], memories: [sibling.id] });
});

test("importing a turn with an additional terminator hides Raw and its citing memory", async t => {
  const text = "Keep the door shut!";
  const target = message("target", "Before. Keep the door shut!? After.");
  const { adapter, api, rawIds, importTurns, citing, sibling } = await turnFixture(t, target, { archive: false });
  await seedFact(adapter, textFact("forget", await allDigests(text)));
  assert.equal((await api.read(scope, { type: "memory", id: citing.id })).status, "found");

  assert.deepEqual(await importTurns(), { archived: 2, existing: 0, withheld: 0 });
  assert.deepEqual(await rawIds(), [control.id]);
  assert.deepEqual({
    read: (await api.read(scope, { type: "memory", id: citing.id })).status,
    exported: (await api.exportMemories(scope, page)).items.map(({ id }) => id).sort(),
  }, { read: "not_found", exported: [sibling.id] });
});

test("a legacy text marker withholds a Raw import and leaves its citing memory visible", async t => {
  const target = message("target", "Use the side entrance!");
  const { opened, api, rawIds, importTurns, citing } = await turnFixture(t, target, { archive: false });
  const { value } = await engineLegacyDigest(target.content);
  await testAccess(opened, scope, { write: true }, db =>
    db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(...scopeKey(scope), value));

  assert.deepEqual(await importTurns(), { archived: 1, existing: 0, withheld: 1 });
  assert.deepEqual(await rawIds(), [control.id]);
  assert.equal((await api.read(scope, { type: "memory", id: citing.id })).status, "found");
  const address = { ...session, messageId: target.id };
  assert.equal(await testAccess(opened, scope, {}, db =>
    db.prepare("SELECT count(*) AS total FROM cairn_legacy_denials WHERE fingerprint IN (?, ?)")
      .get(receiptAddressDenial(address), forgottenReceiptAddressDenial(address)).total), 0);
});

test("an engine-legacy-only unkeyed digest hides a sentence inside a Raw turn", async t => {
  const text = "Use the side entrance!";
  const target = message("target", `Before. ${text} After.`);
  const { adapter, rawIds } = await turnFixture(t, target);
  await seedFact(adapter, textFact("forget", [await engineLegacyDigest(text)]));
  assert.deepEqual(await rawIds(), [control.id]);
});

test("an edit-origin sentence hides Raw without adding a source denial", async t => {
  const text = "Leave by the side entrance!";
  const target = message("target", `Before. ${text} After.`);
  const { opened, adapter, api, rawIds, citing } = await turnFixture(t, target);
  await seedFact(adapter, textFact("edit", await allDigests(text)));
  const exported = await api.exportMemories(scope, page);
  assert.ok(exported.items.some(({ id }) => id === citing.id), "edit-origin fact leaves the citing memory visible");
  const address = { ...session, messageId: target.id };
  assert.equal(await testAccess(opened, scope, {}, db =>
    db.prepare("SELECT count(*) AS total FROM cairn_legacy_denials WHERE fingerprint IN (?, ?)")
      .get(receiptAddressDenial(address), forgottenReceiptAddressDenial(address)).total), 0);
  assert.deepEqual(await rawIds(), [control.id]);
});

test("a passage-only digest match never authorizes Raw purge", async () => {
  const text = "Keep the door shut!";
  const target = message("target", "Before. Keep the door shut!? After.");
  const fact = textFact("forget", await allDigests(text));
  const stored = { fact, factId: "fact", incarnation: sha256(factIncarnationBody(fact)), epoch: 1n, createdAtMs: 1 };
  const policy = rawFactPolicy(scope, session, [stored], () => sha256("synthetic-session"));
  assert.equal(policy.purges(target), false);
  assert.equal(policy.hides(target, { definiteOnly: true }), true);
});
