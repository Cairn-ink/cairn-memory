import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const baselineRoot = process.argv[2];
if (!baselineRoot || process.argv.length !== 3) {
  throw new Error("Usage: node tools/testing/document-card-visibility.qualification.mjs <baseline-checkout>");
}
const currentRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const scope = { owner: "sample-owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const cards = [
  { id: "imported", origin: "import", title: "Shared title", body: "A description of archived inventory." },
  { id: "manual", origin: "manual", title: "Shared title", body: "A description of current inventory." },
  { id: "unrelated", origin: "manual", title: "A description of current inventory.", body: "A separate entry." },
].map(card => ({ ...card, scope, sourceMessage: null, sourceMemories: [], sentences: [], stale: [], date: 1,
  contentHash: card.id }));
const refs = cards.map(({ id }) => ({ id, type: "card", namespace: null }));
const sha256 = input => createHash("sha256").update(input).digest("hex");

const load = (root, name, path) => import(pathToFileURL(resolve(root, "packages", name, "src", path)));
async function inputs(root) {
  const { coreDigest, factIncarnationBody } = await load(root, "core", "index.mjs");
  const forget = { ...scope, actionId: "forget", kind: "text", origin: "forget", mode: "exact",
    text: { digests: [await coreDigest(cards[0].body)] } };
  const unrelated = { ...forget, actionId: "unrelated-forget", text: { digests: [await coreDigest("Unrelated text.")] } };
  return { facts: [unrelated, forget], incarnation: fact => sha256(factIncarnationBody(fact)) };
}

async function localListing(adapter, seed, { physicalHide = false } = {}) {
  const { documentCards, fence, uow } = adapter;
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  for (const card of cards) assert.deepEqual(await write(tx => documentCards.put(tx, scope, card)), { status: "inserted" });
  const list = () => read(tx => documentCards.list(tx, scope));
  const visible = () => read(tx => fence.assertVisible(tx, selection, refs, "read"));
  await seed(0);
  const before = { list: await list(), visible: await visible() };
  assert.equal(before.list.length, 3);
  assert.deepEqual(before.visible, refs);
  await seed(1);
  if (physicalHide) {
    // The memory store keeps authored records until the forget flow applies the tombstone.
    assert.deepEqual(await visible(), refs.slice(1));
    await write(tx => documentCards.hide(tx, scope, cards[0].id, "forget", { purge: true }));
  }
  const after = { list: await list(), visible: await visible() };
  assert.equal(after.list.length, 2);
  assert.deepEqual(after.visible, refs.slice(1));
  return { before, after };
}

async function memory(root) {
  const { createMemoryAdapter } = await load(root, "adapter-memory", "index.mjs");
  const adapter = createMemoryAdapter({ now: () => 1, capabilities: { documentCards: true } });
  const { facts } = await inputs(root);
  return localListing(adapter, index => adapter.harness.seedFact(scope.owner, facts[index]), { physicalHide: true });
}

async function sqlite(root) {
  const { createSqliteAdapter } = await load(root, "adapter-sqlite", "adapter.mjs");
  const { openStorage } = await load(root, "adapter-sqlite", "schema/open.mjs");
  const { facts, incarnation } = await inputs(root);
  const directory = await mkdtemp(join(tmpdir(), "card-visibility-"));
  try {
    const backend = await openStorage(join(directory, "store.sqlite"));
    try {
      const adapter = createSqliteAdapter(backend, { now: () => 1, capabilities: { documentCards: true } });
      return await localListing(adapter, index => {
        const fact = facts[index];
        return adapter.uow.run(scope.owner, {}, tx => adapter.suppressions.writeFact(tx, fact, incarnation(fact)));
      });
    } finally {
      await backend.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function postgres(root) {
  const { createPostgresDocumentCardStore } = await load(root, "adapter-postgres", "document-cards.mjs");
  const { createPostgresUnitOfWork } = await load(root, "adapter-postgres", "uow.mjs");
  const { factSlot } = await load(root, "adapter-postgres", "facts.mjs");
  const { facts, incarnation } = await inputs(root);
  const rows = cards.map(card => ({
    id: card.id, title: card.title, body: card.body, content_hash: card.contentHash, origin: card.origin, date_ms: "1",
    source_client: null, source_session_id: null, source_message_id: null, source_memories: [], sentences: [],
    stale: [], hidden_reason: null, tombstoned: false, updated_us: "1000",
  }));
  const factRows = facts.map(fact => ({
    legacy: false, body: fact, kind: fact.kind, mode: fact.mode, origin: fact.origin, action_id: fact.actionId,
    fact_id: fact.actionId, incarnation: incarnation(fact), slot: factSlot(fact), epoch: "1", created_at_us: "1000",
  }));
  let factCount = 1;
  const uow = createPostgresUnitOfWork({
    async connect() {
      return {
        async query(sql) {
          if (sql.includes("FROM core_suppression_facts")) return { rows: factRows.slice(0, factCount) };
          if (sql.includes("FROM core_document_card_amendments")) return { rows: [] };
          if (sql.includes("FROM document_cards c")) return { rows };
          if (/^(?:BEGIN |SET LOCAL |COMMIT$|DISCARD ALL$|ROLLBACK$)/u.test(sql)) {
            return { command: sql.split(" ")[0], rows: [] };
          }
          assert.fail("Unexpected Postgres statement in listing fixture");
        },
        async release() {},
      };
    },
  });
  const store = createPostgresDocumentCardStore();
  const list = () => uow.run(scope.owner, { readOnly: true }, tx => store.list(tx, scope));
  const before = await list();
  assert.deepEqual(before.map(({ id }) => id), cards.map(({ id }) => id));
  factCount = 2;
  const after = await list();
  assert.deepEqual(after.map(({ id }) => id), cards.slice(1).map(({ id }) => id));
  return { before, after };
}

for (const adapter of [memory, sqlite, postgres]) {
  const before = JSON.stringify(await adapter(baselineRoot));
  const after = JSON.stringify(await adapter(currentRoot));
  assert.equal(after, before, adapter.name);
  console.log(JSON.stringify({ adapter: adapter.name, identicalBytes: Buffer.byteLength(after), sha256: sha256(after) }));
}
