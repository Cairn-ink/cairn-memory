import assert from "node:assert/strict";
import { test } from "node:test";
import { assemblyClock, fixtureCount, formatAssembly } from "@cairn-ink/conformance/context-assembly";
import { buildDocumentCard } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { receiptSourceDenier } from "../src/raw-purge.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, sha256 } from "./storage-fixtures.mjs";

const now = () => 100;
const monotonicMs = () => 0;
const personal = { owner: "owner", namespace: null };
const project = { owner: "owner", namespace: "project\0fork" };
const search = { types: ["card"], intent: "current", query: "petrel" };
const content = "Petrel colony\nThe petrel nests on the north cliff.";
const readSetFor = target => ({ owner: target.owner, namespaces: [target.namespace], accessGenerations: [1] });

async function fixture(t) {
  const file = scratch();
  let storage;
  t.after(async () => {
    try { await storage?.close(); }
    finally { file.remove(); }
  });
  const backend = await openStorage(file.path);
  storage = createSqliteAdapter(backend, { capabilities: { contextRead: true, documentCards: true }, now, monotonicMs });
  const api = createMemoryService({ profile: "keyless-local", storage,
    clock: { ...assemblyClock(monotonicMs), nowMs: now },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly });
  const write = work => storage.uow.run(personal.owner, { pauseLock: true }, work);
  /** Record a forgotten-source denial for one address, as forget's source denier does. */
  const deny = (target, session, messageId) => storage.uow.run(target.owner, {},
    tx => backend.port(tx, target.owner, { write: true }, db => receiptSourceDenier(db, target, true)(session, messageId)));
  return { storage, api, write, deny };
}

function turn(target, client, sessionId, messageId = "turn") {
  return {
    key: { scope: target, client, sessionId, eventId: `${sessionId}-event`, payloadDigest: sha256(content) },
    source: { client, sessionId, messageId },
    message: { id: messageId, content, role: "user", occurredAtMs: 1 },
  };
}

async function archive(f, { key, message }) {
  assert.equal((await f.write(tx => f.storage.raw.archive(tx, key, [message]))).archived, 1);
}

/** A router card in the source turn's scope that cites that turn. */
async function routerCard(f, { key, source, message }) {
  const { card } = await buildDocumentCard(message, { scope: key.scope, client: source.client,
    canonicalSessionKey: f.storage.hashSessionKey(key.scope, source.client, source.sessionId) });
  assert.ok(card);
  const record = { id: card.id, scope: key.scope, origin: "router", title: card.title, body: card.body,
    contentHash: sha256(card.body), date: card.date, sourceMessage: source, sourceMemories: [],
    sentences: [], stale: [] };
  assert.equal((await f.write(tx => f.storage.documentCards.put(tx, key.scope, record))).status, "inserted");
  return record;
}

/** A personal root turn, its project fork with recorded lineage, and a project card citing the fork. */
async function forkedCard(f, rootClient, rootSession) {
  const root = turn(personal, rootClient, rootSession), fork = turn(project, rootClient, "fork");
  await archive(f, root);
  await f.write(tx => f.storage.raw.recordLineage(tx, root.key, [root.message]));
  await archive(f, fork);
  return { root, readSet: readSetFor(project), record: await routerCard(f, fork) };
}

async function observe(f, readSet, ref) {
  const found = (await f.api.findCandidates(readSet, search)).items.map(({ ref }) => ref.type + ":" + ref.id);
  const read = (await f.api.readContext(readSet, search)).assembly.items.length;
  const fetched = await f.api.fetchEvidence(readSet, { refs: [ref], intent: search.intent })
    .then(({ items }) => items.length ? "delivered" : "empty", error => error.code ?? "error");
  return { found, read, fetched };
}

async function expectDenial(f, { readSet, record }, denyIt, visible) {
  const hit = (await f.api.findCandidates(readSet, search)).items.find(({ ref }) => ref.type === "card");
  assert.ok(hit, "the card is visible before the denial");
  const shown = { found: [`card:${record.id}`], read: 1, fetched: "delivered" };
  assert.deepEqual(await observe(f, readSet, hit.ref), shown);
  await denyIt();
  assert.deepEqual(await observe(f, readSet, hit.ref), visible ? shown
    : { found: [], read: 0, fetched: "evidence_unavailable" });
}

test("a forgotten source on the personal root hides a project card citing its fork", async t => {
  const f = await fixture(t);
  const setup = await forkedCard(f, "fixture", "root");
  await expectDenial(f, setup, async () =>
    assert.equal(await f.deny(personal, { client: "fixture", sessionId: "root" }, "turn"), true), false);
});

test("forget's import denial through the logical client alias hides a project card citing the fork", async t => {
  const f = await fixture(t);
  const setup = await forkedCard(f, "mcp", "mcp-save:root");
  await expectDenial(f, setup, async () => {
    const denied = await f.storage.uow.run(personal.owner, { pauseLock: true }, tx =>
      f.storage.raw.recordForgottenImportSources(tx, personal, { client: "desktop", sessionId: "mcp-save:root" },
        [{ id: "turn", content, role: "user", occurredAtMs: 1 }], { forgotten: [0] }));
    assert.deepEqual(denied, { denied: 1 });
  }, false);
});

test("a forgotten source on another root turn keeps the project card visible", async t => {
  const f = await fixture(t);
  const setup = await forkedCard(f, "fixture", "root");
  await expectDenial(f, setup, async () =>
    assert.equal(await f.deny(personal, { client: "fixture", sessionId: "root" }, "another-turn"), true), true);
});

test("a forgotten source on a card's own turn hides the card in the same scope", async t => {
  const f = await fixture(t);
  const own = turn(personal, "fixture", "own");
  await archive(f, own);
  const setup = { readSet: readSetFor(personal), record: await routerCard(f, own) };
  await expectDenial(f, setup, async () =>
    assert.equal(await f.deny(personal, { client: "fixture", sessionId: "own" }, "turn"), true), false);
});
