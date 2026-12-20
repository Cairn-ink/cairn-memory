import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { createMemoryService } from "@cairn-ink/core/service";
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { openSqliteAdapter } from "../src/index.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "garden", namespace: null };
const set = { owner: scope.owner, namespaces: [null], accessGenerations: [1] };
const target = { client: "mcp", sessionId: "mcp-save:botany", messageId: "note" };
const original = { ...target, client: "custom-notebook" };
const body = "Juniper garden inventory.";
const query = { query: "juniper", types: ["card"], intent: "current" };
const elsewhere = { ...scope, namespace: "elsewhere" };

async function fixture(t) {
  const { path, remove } = scratch();
  const open = () => openSqliteAdapter(path, { capabilities: { contextRead: true, contextRawRead: true, documentCards: true } });
  let storage = await open();
  t.after(async () => { try { await storage.close(); } finally { remove(); } });
  const write = (at, fn) => storage.uow.run(at.owner, { pauseLock: true }, fn);
  const read = (at, fn) => storage.uow.run(at.owner, { readOnly: true }, fn);
  async function card(id, source, at = scope) {
    const result = await write(at, tx => storage.documentCards.put(tx, at, {
      id, scope: at, origin: "manual", title: "Juniper records", body, date: null,
      contentHash: "sha256:" + sha256(body), sourceMessage: null, sourceMemories: [], stale: [],
      sentences: [{ source, start: 0, end: body.length }],
    }));
    assert.equal(result.status, "inserted");
  }
  async function archive(source, at = scope) {
    const key = { ...source, scope: at, eventId: crypto.randomUUID(), payloadDigest: sha256(body) };
    await write(at, tx => storage.raw.archive(tx, key, [
      { id: source.messageId, role: "user", content: body, occurredAtMs: 1200 },
    ]));
  }
  async function reopen(edit) {
    await storage.close();
    if (edit) {
      const db = new DatabaseSync(path);
      try { edit(db); } finally { db.close(); }
    }
    storage = await open();
  }
  const list = async (at = scope) => (await read(at, tx => storage.raw.listRaw(tx,
    { owner: at.owner, namespaces: [at.namespace] }, { limit: 50, cursor: null }))).items;
  const veto = source => read(scope, tx => storage.capture.deniedModelPositions(tx,
    { ...source, scope, eventId: "batch", payloadDigest: sha256(body) },
    [source.messageId, "neighbor"].map(id => ({ id, role: "user", content: body, occurredAtMs: 1200 }))));
  return { card, archive, reopen, list, veto, write, read, get storage() { return storage; } };
}

function oldDigest(db) {
  const digest = sha256(JSON.stringify([original.client, original.sessionId, original.messageId]));
  db.prepare("INSERT INTO cairn_legacy_denials VALUES (?, ?, ?)").run(scope.owner, "null",
    "forgotten-memory:read-receipt-address-v1:" + digest);
}

for (const first of [false, true]) {
  test(`old digest remains effective when a clue arrives ${first ? "before" : "after"} cold indexing`, async t => {
    const f = await fixture(t);
    await f.archive(target);
    await f.card("sample", target);
    const [hit] = (await contextReadTestService(f.storage).findCandidates(set, query)).items;
    assert.equal(hit.ref.id, "sample");
    const clue = (id = "clue") => f.card(id, { ...original, sessionId: "unrelated" }, elsewhere);
    if (first) await clue();
    await f.reopen(oldDigest);
    async function hidden() {
      const api = createMemoryService({ profile: "keyless-local", storage: f.storage, clock: assemblyClock(),
        contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
      const fetched = await api.fetchEvidence(set, { refs: [hit.ref], intent: "current" }).catch(e => e.code);
      assert.equal(fetched, "evidence_unavailable");
      const { assembly } = await api.readContext(set, query);
      assert.deepEqual(assembly.items, []);
      assert.ok(!JSON.stringify(assembly).includes(body));
      const raw = await f.read(scope, tx => f.storage.contextRead.raw.search(tx, set, query.query,
        { limit: 10, lexicalOnly: true }));
      assert.deepEqual(raw.turns, []);
      assert.deepEqual((await api.findCandidates(set, query)).items, []);
      assert.deepEqual(await f.list(), []);
      assert.ok((await f.veto(target)).includes(0));
    }
    await hidden();
    if (!first) await clue();
    await hidden();
    await clue("second");
    await hidden();
    for (const id of ["clue", "second"]) {
      await f.write(elsewhere, tx => f.storage.documentCards.purgeById(tx, elsewhere, id, "forgotten"));
      await hidden();
    }
    await f.reopen();
    await hidden();
    await clue("restored");
    await hidden();
  });
}

test("unresolved scope protects reserved MCP turns only and releases unrelated turns on resolution", async t => {
  const f = await fixture(t);
  const other = { ...scope, owner: "someone" };
  for (const at of [scope, elsewhere, other]) await f.archive(target, at);
  await f.archive({ ...target, messageId: "adjacent" });
  await f.archive({ ...target, client: "mobile" });
  await f.archive({ ...target, sessionId: "ordinary" });
  await f.reopen(oldDigest);
  assert.equal((await f.list()).length, 2);
  assert.equal((await f.list(other)).length, 1);
  assert.equal((await f.list(elsewhere)).length, 1);
  await f.card("clue", { ...original, sessionId: "unrelated" }, elsewhere);
  assert.equal((await f.list()).length, 3);
  assert.deepEqual(await f.veto(target), [0]);
});

for (const client of ["mcp", "desktop"]) {
  test(`one-sided old ${client} fence survives reopen`, async t => {
    const f = await fixture(t);
    for (const client of ["desktop", "mcp", "mobile"]) await f.archive({ ...target, client });
    await f.write(scope, tx => f.storage.raw.fenceSession(tx, scope, { client, sessionId: target.sessionId }));
    await f.reopen(db => db.exec("DELETE FROM cairn_legacy_denials"));
    assert.deepEqual((await f.list()).map(r => r.client), client === "mcp" ? [] : ["mobile"]);
  });

  test(`late turns and send veto after ${client} message withdrawal`, async t => {
    const f = await fixture(t);
    const { id } = await f.write(scope, tx => f.storage.memories.insert(tx, scope, {
      text: body, textHash: "sha256:" + sha256(body), kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
    }, [{ ...target, client, role: "user", occurredAtMs: 1200 }], 1200));
    await f.write(scope, tx => f.storage.memories.erase(tx, scope, id));
    for (const side of ["mobile", "mcp", "desktop"]) {
      const source = { ...target, client: side };
      await f.archive(source);
      await f.archive({ ...source, messageId: "neighbor" });
      assert.deepEqual(await f.veto(source), client === "desktop" && side === "mobile" ? [] : [0]);
    }
    assert.equal((await f.list()).length, client === "desktop" ? 4 : 3);
  });
}

test("receipt coverage distinguishes missing, capped and withdrawn evidence internally", async t => {
  const { receiptCoverageReason } = await import("../src/context-read.mjs");
  const f = await fixture(t);
  const refs = [];
  for (const count of [0, 1, 17]) {
    const text = "Orchard sample " + count;
    const receipts = Array.from({ length: count }, (_, i) => ({
      ...target, sessionId: count === 1 ? target.sessionId : "ordinary", client: "desktop",
      messageId: "fruit" + i, role: "user", excerpt: body, occurredAtMs: 1200,
    }));
    for (const at of receipts) await f.archive(at);
    const { id } = await f.write(scope, tx => f.storage.memories.insert(tx, scope, {
      text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
    }, receipts, 1200));
    refs.push({ type: "memory", scope, id, revision: 1 });
  }
  await f.write(scope, tx => f.storage.raw.fenceSession(tx, scope, target));
  const evidence = await f.read(scope, tx => f.storage.contextRead.evidence(tx, set, refs, "current"));
  assert.deepEqual(evidence.map(row => receiptCoverageReason(row.receiptCoverage)), ["missing", "alias", "limit"]);
  assert.deepEqual(evidence.map(row => row.receipts.length), [0, 0, 16]);
  for (const row of evidence) assert.deepEqual(Object.keys(row.receiptCoverage).sort(), ["included", "omitted", "status"]);
});

for (const op of ["fenceSession", "deleteConversation"]) {
  test(`late desktop messages after MCP ${op} stay off model and Raw reads`, async t => {
    const f = await fixture(t);
    await f.write(scope, tx => f.storage.raw[op](tx, scope, target));
    await f.archive(original);
    await f.archive({ ...original, messageId: "neighbor" });
    assert.deepEqual(await f.veto(original), [0, 1]);
    assert.deepEqual(await f.list(), []);
  });
}

test("a fenced amendment disappears without hiding an independent card", async t => {
  const f = await fixture(t);
  const independent = { ...original, sessionId: "ordinary" };
  await f.archive(independent);
  await f.archive(original);
  await f.card("sample", independent);
  const cards = f.storage.documentCards;
  await f.write(scope, tx => cards.amend(tx, scope, "sample", {
    amendmentId: "change", date: "2026-01-01", sourceMessage: original, sentence: "Iris amendment", quote: body,
  }));
  async function verify(visible) {
    for (const result of [await f.read(scope, tx => cards.get(tx, scope, "sample")),
      await f.read(scope, tx => cards.list(tx, scope))]) {
      assert.match(JSON.stringify(result), /Juniper/);
      assert.equal(JSON.stringify(result).includes("Iris amendment"), visible);
    }
  }
  await verify(true);
  await f.write(scope, tx => f.storage.raw.fenceSession(tx, scope, target));
  await verify(false);
});

for (const event of ["note", "another"]) {
  test(`ordinary sessions preserve the independent receipt for event ${event}`, async t => {
    const f = await fixture(t);
    const first = { ...original, sessionId: "ordinary" };
    const second = { ...target, sessionId: "ordinary", messageId: event };
    const ids = [];
    for (const source of [first, second]) {
      await f.archive(source);
      const text = "Independent " + source.client;
      ids.push((await f.write(scope, tx => f.storage.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text), kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "mcp", client: null, sessionId: null }, embedding: null,
      }, [{ ...source, role: "user", excerpt: body, occurredAtMs: 1200 }], 1200))).id);
    }
    await f.write(scope, tx => f.storage.memories.erase(tx, scope, ids[0]));
    const result = await contextReadTestService(f.storage).inspect(scope, { memoryId: ids[1], includeQualification: true });
    assert.equal(result.receipts[0]?.excerpt, body);
  });
}
