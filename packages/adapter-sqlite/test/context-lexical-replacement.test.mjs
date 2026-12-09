import assert from "node:assert/strict";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { contextReadTestService } from "@cairn-ink/conformance/context-read";
import { createTestWorkspace } from "../../../tools/testing/workspace.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { migrateLegacyStore } from "../src/migrate/index.mjs";
import { SQLITE_PHYSICAL_VERSION } from "../src/schema/layout.mjs";
import { cardVectorVersion, openStorage, vectorlessVersion } from "../src/schema/open.mjs";
import { fixture as legacyFixture } from "./legacy/fixtures.mjs";
import { createLegacyBackup, prepareInput } from "./migration-fixtures.mjs";
import { sha256 } from "./storage-fixtures.mjs";

const owner = "reader";
const namespaces = [null, "second"];
const scopes = namespaces.map(namespace => ({ owner, namespace }));
const memory = { types: ["memory"], intent: "current" };
const card = { types: ["card"], intent: "current" };
const source = { kind: "mcp", client: null, sessionId: null };
const address = "WHERE projection = ? AND namespace_key = ? AND id = ?";
const parentDelete = "DELETE FROM cairn_context_documents " + address;

async function open(path, writes = []) {
  const storage = await openStorage(path);
  try {
    const adapter = createSqliteAdapter({
      ...storage,
      port: (tx, owner, options, use) => storage.port(tx, owner, options, db => use({
        exec: db.exec,
        get isTransaction() { return db.isTransaction; },
        prepare(sql) {
          const statement = db.prepare(sql);
          const replacement = /^(?:UPDATE cairn_context_documents SET revision|INSERT INTO cairn_context_documents|DELETE FROM cairn_context_terms)\b/u;
          if (!options.write || (sql !== parentDelete && !replacement.test(sql))) return statement;
          return {
            run(...args) {
              const result = statement.run(...args);
              writes.push({ sql, args, changes: Number(result.changes) });
              return result;
            },
          };
        },
      })),
    }, { capabilities: { contextRead: true, documentCards: true, supersession: true } });
    return adapter;
  } catch (error) {
    await storage.close();
    throw error;
  }
}

async function fixture(t) {
  const workspace = createTestWorkspace(t, { prefix: "lexical-" });
  const dir = workspace.path;
  const path = join(dir, "live.db");
  const writes = [];
  let adapter = await open(path, writes);
  workspace.defer(() => adapter.close());
  return { dir, path, writes, adapter, async reopen() {
    await adapter.close();
    adapter = await open(path, writes);
    return adapter;
  } };
}

const write = (adapter, run) => adapter.uow.run(owner, { pauseLock: true }, run);
const read = (adapter, run) => adapter.uow.run(owner, { readOnly: true }, run);
const observe = (adapter, readSet, selection) =>
  read(adapter, tx => adapter.contextRead.observeIndex(tx, readSet, selection));

async function publish(adapter, readSet, selection) {
  let sidecarRows = 0;
  for (let pass = 0; pass < 8; pass++) {
    const observed = await observe(adapter, readSet, selection);
    if (observed.ready && !observed.cardPending) return sidecarRows;
    sidecarRows += (await adapter.contextRead.prepareLexical(readSet, selection, {})).sidecarRows;
  }
  assert.fail("projection did not publish");
}

function inspect(path, use) {
  const db = new DatabaseSync(path);
  try { return use(db); }
  finally { db.close(); }
}

function snapshot(path) {
  return inspect(path, db => ({
    documents: db.prepare(`SELECT namespace_key, id, revision, token_length FROM cairn_context_documents
      ORDER BY namespace_key, id`).all(),
    terms: db.prepare(`SELECT namespace_key, id, term, frequency FROM cairn_context_terms
      ORDER BY namespace_key, id, term`).all(),
    publication: db.prepare("SELECT eligible, total_length, published FROM cairn_context_publications").get(),
    sequence: db.prepare("SELECT sequence FROM cairn_context_publications").get().sequence,
    documentSequences: db.prepare("SELECT DISTINCT sequence FROM cairn_context_documents").all().map(row => row.sequence),
  }));
}

function row(text) {
  return { kind: "fact", origin: "explicit", confidence: 1, text, embedding: null, source,
    textHash: "sha256:" + sha256(text) };
}

function latest(readSet) {
  return { ...readSet, accessGenerations: readSet.accessGenerations.map(value => value + 1) };
}

function shuffledMutations() {
  let seed = 0x31ba0037;
  const choose = count => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % count;
  };
  const actions = ["save", "correct", "historical", "forget", "receipt", "purge"];
  const steps = scopes.flatMap(scope => actions.map(action => ({ scope, action })));
  for (let i = steps.length - 1; i > 0; i--) {
    const j = choose(i + 1);
    [steps[i], steps[j]] = [steps[j], steps[i]];
  }
  return { steps, choose };
}

test("equivalence after seeded mutations and an interrupted full walk", async t => {
  const { dir, path, writes, reopen, adapter: initial } = await fixture(t);
  let adapter = initial;
  let readSet = { owner, namespaces, accessGenerations: [1, 1] };
  const active = new Map(scopes.map(scope => [scope, []]));
  const { steps, choose } = shuffledMutations();
  const session = { client: "reader", sessionId: "archive" };
  await write(adapter, async tx => {
    for (const scope of scopes) {
      const excerpt = "Archived source for a field observation.";
      await adapter.raw.importArchive(tx, scope, session,
        [{ id: "entry", content: excerpt, role: "user", occurredAtMs: 1 }]);
      for (let i = 0; i < 515; i++) {
        const receipts = i === 0
          ? [{ ...session, messageId: "entry", role: "user", excerpt, occurredAtMs: 1 }]
          : [];
        active.get(scope).push(await adapter.memories.insert(tx, scope, row(`heron heron field ${i}`), receipts, 2));
      }
    }
  });
  await publish(adapter, readSet, memory);
  writes.length = 0;
  for (const [i, { scope, action }] of steps.entries()) {
    const entries = active.get(scope);
    const position = 1 + choose(entries.length - 1);
    const entry = entries[position];
    const now = i + 3;
    switch (action) {
      case "save":
        entries.push(await write(adapter, tx =>
          adapter.memories.insert(tx, scope, row(`tern tern new ${i}`), [], now)));
        break;
      case "correct": {
        const changed = await write(adapter, tx => adapter.memories.replaceContent(tx, scope, entry.id,
          entry.revision, row(`gannet revised ${i}`), null, now));
        assert.equal(changed.outcome, "changed");
        entry.revision = changed.revision;
        break;
      }
      case "historical":
        await write(adapter, tx => adapter.supersession.markHistorical(tx, scope, entry.id, now));
        entries.splice(position, 1);
        break;
      case "forget":
        assert.equal((await contextReadTestService(adapter).forget(scope, entry.id, source)).status, "forgotten");
        entries.splice(position, 1);
        break;
      case "receipt": {
        const changed = await write(adapter, tx => adapter.memories.touchDuplicate(tx, scope, entry.id, [{
          client: "reader", sessionId: "receipt", messageId: "proof", role: "user", excerpt: "A second observation.",
          occurredAtMs: 1,
        }], { confidence: 1 }, now));
        assert.equal(changed.revision, entry.revision + 1);
        entry.revision = changed.revision;
        break;
      }
      case "purge":
        assert.deepEqual(await write(adapter, tx => adapter.raw.deleteConversation(tx, scope, session)),
          { rawDeleted: 1 });
        break;
    }
    readSet = latest(readSet);
    if (i === 0) {
      const partial = await adapter.contextRead.prepareLexical(readSet, memory, {});
      assert.equal(partial.canonicalRows, 1024);
      adapter = await reopen();
      assert.equal((await observe(adapter, readSet, memory)).ready, false);
      await assert.rejects(read(adapter, tx => adapter.contextRead.lexical(tx, readSet, memory, "heron", 10, {})),
        { code: "index_unavailable" });
    }
    await publish(adapter, readSet, memory);
    assert.equal(inspect(path, db => db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get().busy), 0);
    const firstPath = join(dir, `first-${i}.db`);
    copyFileSync(path, firstPath);
    inspect(firstPath, db => db.exec(`
      DELETE FROM cairn_context_terms;
      DELETE FROM cairn_context_documents;
      DELETE FROM cairn_context_publications;
      DELETE FROM cairn_context_raw_checkpoints;
    `));
    const first = await open(firstPath);
    try { await publish(first, readSet, memory); }
    finally { await first.close(); }
    const { sequence, documentSequences, ...rebuilt } = snapshot(path);
    const { sequence: firstSequence, documentSequences: firstDocuments, ...fresh } = snapshot(firstPath);
    assert.equal(sequence, i + 2);
    assert.equal(firstSequence, 1);
    assert.deepEqual(documentSequences, [sequence]);
    assert.deepEqual(firstDocuments, [firstSequence]);
    assert.deepEqual(rebuilt, fresh, action);
  }
  assert.ok(writes.every(({ sql }) => sql !== parentDelete), "rebuilding must preserve existing document rows");
});

test("no stale postings after correction and forget on either projection", async t => {
  const { path, writes, adapter } = await fixture(t);
  const service = contextReadTestService(adapter);
  const scope = scopes[0];
  let readSet = { owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const search = (selection, query) => read(adapter, tx =>
    adapter.contextRead.lexical(tx, readSet, selection, query, 10, {}));
  const draft = { scope, id: "observations", origin: "manual", title: "Cormorant", body: "cormorant",
    contentHash: sha256("cormorant"), date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  const saved = await write(adapter, async tx => {
    assert.equal((await adapter.documentCards.put(tx, scope, draft)).status, "inserted");
    return adapter.memories.insert(tx, scope, row("sandpiper"), [], 1);
  });
  const cases = [[memory, saved.id, "sandpiper", "curlew"], [card, draft.id, "cormorant", "osprey"]];
  const postings = id => inspect(path, db => db.prepare("SELECT term FROM cairn_context_terms WHERE id = ? ORDER BY term")
    .all(id).map(({ term }) => term));
  for (const [selection, , oldText] of cases) {
    await publish(adapter, readSet, selection);
    assert.equal((await search(selection, oldText)).matched, 1);
  }
  const oldTerms = cases.map(([, id]) => postings(id));
  assert.ok(oldTerms.every(terms => terms.length > 0));
  await write(adapter, async tx => {
    assert.equal((await adapter.memories.replaceContent(tx, scope, saved.id, saved.revision, row("curlew"), null, 2))
      .outcome, "changed");
    assert.equal((await adapter.documentCards.put(tx, scope,
      { ...draft, title: "Osprey", body: "osprey", contentHash: sha256("osprey") })).status, "replaced");
  });
  writes.length = 0;
  readSet = latest(readSet);
  for (const [i, [selection, id, oldText, newText]] of cases.entries()) {
    assert.equal(await publish(adapter, readSet, selection), 1);
    assert.deepEqual(await search(selection, oldText), { rows: [], matched: 0 });
    assert.equal((await search(selection, newText)).matched, 1);
    assert.deepEqual(postings(id).filter(term => oldTerms[i].includes(term)), []);
  }
  const correctionDeletes = writes.filter(({ sql }) => sql === parentDelete).length;
  assert.equal((await service.forget(scope, saved.id, source)).status, "forgotten");
  await write(adapter, tx => adapter.documentCards.purgeById(tx, scope, draft.id, "forget"));
  readSet = latest(readSet);
  for (const [selection, id, oldText, newText] of cases) {
    await publish(adapter, readSet, selection);
    assert.deepEqual(await search(selection, oldText), { rows: [], matched: 0 });
    assert.deepEqual(await search(selection, newText), { rows: [], matched: 0 });
    assert.deepEqual(postings(id), []);
  }
  assert.equal(correctionDeletes, 0, "corrections must replace postings without deleting the parent");
});

async function assertStoreCanRebuild(path, version, converted, indexed = true) {
  inspect(path, db => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, version);
    assert.equal(Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'cairn_migration'").get()), converted);
    const columns = db.prepare("PRAGMA index_info(cairn_context_terms_by_document)").all();
    assert.deepEqual(columns.map(({ name }) => name), indexed ? ["projection", "namespace_key", "id"] : []);
  });
  const writes = [];
  const adapter = await open(path, writes);
  try {
    const [scope] = scopes;
    const readSet = { owner, namespaces: [scope.namespace], accessGenerations: [1] };
    await write(adapter, tx => adapter.memories.insert(tx, scope, row("tern"), [], 1));
    assert.equal(await publish(adapter, readSet, memory), 0);
    assert.equal(await publish(adapter, latest(readSet), memory), 1);
  } finally { await adapter.close(); }
  return writes;
}

async function assertStoreLayouts(dir) {
  const fresh = join(dir, "fresh.db");
  await (await open(fresh)).close();
  const input = prepareInput(dir, await legacyFixture(dir, 29));
  await createLegacyBackup(input);
  await migrateLegacyStore(input);
  const dropTitleProvenance = `
    DROP TRIGGER cairn_retire_card_titles;
    DROP TABLE cairn_topic_title_card_provenance;`;
  const priorLayouts = [
    [cardVectorVersion, dropTitleProvenance],
    [vectorlessVersion, `${dropTitleProvenance} DROP TABLE cairn_document_card_vectors;`],
  ];
  for (const [path, converted] of [[fresh, false], [input.destination, true]]) {
    for (const [version, dropSql] of priorLayouts) {
      const prior = join(dir, `${converted ? "converted" : "fresh"}-v${version}.db`);
      copyFileSync(path, prior);
      inspect(prior, db => db.exec(`${dropSql} PRAGMA user_version = ${version}`));
      await assertStoreCanRebuild(prior, version, converted);
    }
    await assertStoreCanRebuild(path, SQLITE_PHYSICAL_VERSION, converted);
  }
  const unindexed = join(dir, "unindexed.db");
  await (await open(unindexed)).close();
  inspect(unindexed, db => db.exec("DROP INDEX cairn_context_terms_by_document"));
  const fallback = await assertStoreCanRebuild(unindexed, SQLITE_PHYSICAL_VERSION, false, false);
  assert.ok(fallback.some(({ sql }) => sql === "DELETE FROM cairn_context_terms " + address));
}

test("cost guard uses one indexed postings delete per existing document", async t => {
  const { dir, path, writes, adapter } = await fixture(t);
  const [scope] = scopes;
  const readSet = { owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const count = 32;
  await write(adapter, async tx => {
    for (let i = 0; i < count; i++) await adapter.memories.insert(tx, scope, row(`heron field ${i}`), [], 1);
  });
  assert.equal(await publish(adapter, readSet, memory), 0);
  writes.length = 0;
  assert.equal(await publish(adapter, latest(readSet), memory), count);
  assert.equal(writes.filter(({ sql }) => sql === parentDelete).length, 0);
  const updates = writes.filter(({ sql }) => sql.startsWith("UPDATE cairn_context_documents SET revision"));
  const clears = writes.filter(({ sql }) => sql.startsWith("DELETE FROM cairn_context_terms"));
  assert.equal(updates.length, count);
  assert.equal(clears.length, count);
  assert.equal(writes.filter(({ sql }) => sql.startsWith("INSERT INTO cairn_context_documents")).length, 0);
  assert.ok(updates.every(({ changes }) => changes === 1));
  inspect(path, db => {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sqlite_stat1'").get(), undefined);
    const plan = ({ sql, args }) => db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(({ detail }) => detail);
    assert.deepEqual(plan(updates[0]), [
      "SEARCH cairn_context_documents USING PRIMARY KEY (projection=? AND namespace_key=? AND id=?)",
    ]);
    assert.match(plan(clears[0]).join("\n"),
      /SEARCH cairn_context_terms USING (?:COVERING )?INDEX cairn_context_terms_by_document \(projection=\? AND namespace_key=\? AND id=\?\)/u);
  });
  await assertStoreLayouts(dir);
});
