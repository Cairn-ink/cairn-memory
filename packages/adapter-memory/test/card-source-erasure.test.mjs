import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { coreDigest } from "@cairn-ink/core";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const turn = { client: "desktop", sessionId: "conversation", messageId: "turn" };
const save = { client: "mcp", sessionId: "mcp-save:note", messageId: "note" };
const body = "Cedar inventory";

function fixture() {
  const storage = createMemoryAdapter({ capabilities: {
    rawArchive: true, rawCorrections: true, documentCards: true, documentCardSearch: true, contextRead: true,
  } });
  const { uow, raw, documentCards, documentCardCandidates } = storage;
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  async function archive({ client, sessionId, messageId }, content) {
    const key = { scope, client, sessionId, eventId: randomUUID(), payloadDigest: "a".repeat(64) };
    const message = { id: messageId, role: "user", content, occurredAtMs: 1 };
    assert.equal((await write(tx => raw.archive(tx, key, [message]))).archived, 1);
  }
  async function put(id, source, sourceMemories = []) {
    const card = { id, scope, origin: "manual", title: id, body, date: null, stale: [], sourceMemories,
      contentHash: "sha256:" + (await coreDigest(body)).value, sourceMessage: null,
      sentences: [{ source, start: 0, end: body.length }] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card))).status, "inserted");
  }
  async function check(ids, expected) {
    await uow.run(scope.owner, { readOnly: true }, async tx => {
      const get = [];
      for (const id of ids) if (await documentCards.get(tx, scope, id)) get.push(id);
      const list = (await documentCards.list(tx, scope)).map(card => card.id).sort();
      const candidates = (await documentCardCandidates.lexical(tx, selection, "cedar", 20)).rows.map(row => row.ref.id).sort();
      assert.deepEqual({ get, list, candidates }, { get: expected, list: expected, candidates: expected });
    });
  }
  return { storage, write, archive, put, check };
}

test("erase preserves a cited turn but removes memory links and explicit-save sources", async () => {
  const { storage, write, archive, put, check } = fixture();
  const text = body + " belongs in the west wing.";
  await archive(turn, body);
  await archive(save, text);
  const receipts = [turn, save].map(source => ({ ...source, role: "user", occurredAtMs: 1 }));
  const textHash = "sha256:" + (await coreDigest(text)).value;
  const { id, revision } = await write(tx => storage.memories.insert(tx, scope, {
    kind: "fact", origin: "explicit", text, textHash, confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
  }, receipts, 1));
  await put("cited", turn);
  await put("linked", turn, [{ id, revision }]);
  await put("logical", { ...save, client: "desktop" });
  await put("saved", save);
  const ids = ["cited", "linked", "logical", "saved"];
  await check(ids, ids);
  assert.equal(await write(tx => storage.memories.erase(tx, scope, id)), true);
  await check(ids, ["cited"]);
});

for (const kind of ["forgotten turn", "explicit-save alias", "forgotten applied correction"]) {
  test("sentence delivery rejects " + kind, async () => {
    const { storage, write, archive, put, check } = fixture();
    const alias = kind === "explicit-save alias";
    const corrected = kind === "forgotten applied correction";
    const source = alias ? save : turn;
    const original = body + " was checked on Monday.";
    const applied = body + " was checked on Friday.";
    await archive(source, original);
    if (corrected) {
      const store = storage.rawCorrections;
      const { root } = await write(tx => store.component(tx, scope, source));
      const step = { correctionId: randomUUID(), start: 0, end: original.length, after: applied,
        createdAtMs: 2, amends: null, state: "active" };
      const result = await write(tx => store.write(tx, scope, { groupId: randomUUID(),
        members: [{ ...root, expectedVersion: 0, step }] }));
      assert.equal(result.status, "written");
    }
    await put("inventory", alias ? { ...source, client: "desktop" } : source);
    await check(["inventory"], ["inventory"]);
    // Write only the fact so physical cleanup cannot hide a missing read guard.
    const fact = { ...scope, kind: "text", mode: "exact", origin: "forget", actionId: randomUUID(),
      text: { digests: [await coreDigest(corrected ? applied : original)] } };
    await write(tx => storage.suppressions.writeFact(tx, fact, "b".repeat(64)));
    await check(["inventory"], []);
  });
}
