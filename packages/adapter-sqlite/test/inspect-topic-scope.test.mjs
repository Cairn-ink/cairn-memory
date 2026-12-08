import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const topicsUrl = new URL("../src/topics.mjs", import.meta.url).href;
const probe = globalThis[Symbol.for("cairn.test.inspect-topics")] = { full: false, calls: 0 };
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== topicsUrl) return loaded;
    const anchor = "export function inspectTopics(db, scope, visible, ids) {";
    const source = Buffer.from(loaded.source).toString("utf8");
    assert.ok(source.includes(anchor));
    return { ...loaded, source: source.replace(anchor, anchor + `
      const probe = globalThis[Symbol.for("cairn.test.inspect-topics")];
      const read = visible;
      visible = id => { probe.calls++; return read(id); };
      if (probe.full) {
        if (!ids.length) return [];
        const catalog = new Map(catalogTopics(db, scope, visible).map(topic => [topic.id, topic.title]));
        return db.prepare(\`SELECT id, revision FROM cairn_topics WHERE \${exactScope}
          AND id IN (SELECT value FROM json_each(?)) ORDER BY wire_order, id\`)
          .all(...scopeKey(scope), JSON.stringify(ids)).map(({ id, revision }) => ({
            id: String(id), mocRevision: Number(revision), title: catalog.get(String(id)) ?? null,
          }));
      }
    `) };
  },
});
const [{ createSqliteAdapter }, { openStorage }, { convertPlacement }, { scratch, seedFact, sha256 }, { coreDigest },
  { archivedReceiptExcerpt }] =
  await Promise.all([
    import("../src/adapter.mjs"), import("../src/schema/open.mjs"), import("../src/migrate/placement.mjs"),
    import("./storage-fixtures.mjs"), import("@cairn-ink/core"), import("../src/storage-values.mjs"),
  ]).finally(() => hooks.deregister());

const scope = { owner: "owner", namespace: "personal\0" };
const legacy = { owner_id: scope.owner, scope: "personal", project_id: "" };
const source = { kind: "import", client: null, sessionId: null };
const session = { client: "fixture", sessionId: "studio" };
const hiddenText = "The kiln contact is guest@example.test.";
const overflow = Array.from({ length: 140 }, (_, i) => `Kiln order ${2100 + i} costs $24.50.`).join(" ");
const wire = value => Buffer.from(JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v));

test("every migrated inspect item matches the full catalog in both marked states", async t => {
  const file = scratch();
  const storage = await openStorage(file.path);
  const adapter = createSqliteAdapter(storage, { legacyInspectPlacements: true, capabilities: { placement: true } });
  t.after(async () => {
    try { await adapter.close(); }
    finally { file.remove(); }
  });
  const read = fn => adapter.uow.run(scope.owner, { readOnly: true }, fn);
  const write = fn => adapter.uow.run(scope.owner, { pauseLock: true }, fn);
  const topics = Array.from({ length: 8 }, (_, i) => ({
    ...legacy, id: `studio-${7 - i}`, title: `Studio topic ${i}`, level: 1n, revision: BigInt(i + 1),
  }));
  const time = 1_700_000_000_000;
  const memories = [], links = [];
  let seed = 0x28217017;
  await write(async tx => {
    const turns = Array.from({ length: 32 }, (_, i) => ({
      id: `turn-${i}`, role: "user",
      content: i === 8 ? hiddenText : i === 9 ? overflow : `Kiln inventory line ${i} is current.`,
      occurredAtMs: time + i,
    }));
    await adapter.raw.archive(tx, { ...session, scope, eventId: "archive", payloadDigest: sha256("archive") }, turns);
    for (const [i, turn] of turns.entries()) {
      const text = `Studio memory number ${i} records the inventory.`;
      const receipt = { ...session, messageId: turn.id, role: turn.role, excerpt: archivedReceiptExcerpt(turn.content), occurredAtMs: turn.occurredAtMs };
      const created = await adapter.memories.insert(tx, scope, {
        text, textHash: "sha256:" + sha256(text.toLowerCase()), source, origin: "explicit",
        kind: "fact", confidence: 1, embedding: null,
      }, [receipt], time + i);
      memories.push({ ...legacy, id: created.id, revision: BigInt(created.revision), deleted: 0n,
        currentness: "current", filing_status: "filed", updated_at: new Date(created.updatedAtMs).toISOString() });
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const topic = topics[i < 10 ? i % topics.length : (seed >>> 16) % topics.length];
      links.push({ moc_id: topic.id, memory_id: created.id, memory_revision: BigInt(created.revision), moc_revision: topic.revision });
    }
    const { tables } = await storage.port(tx, scope.owner, { write: true }, db => {
      const { session_hash_key } = db.prepare("SELECT session_hash_key FROM cairn_store").get();
      const group = { ...links[1], moc_id: topics[7].id, moc_revision: topics[7].revision };
      return convertPlacement(db, { rawPrivacy: null, memories, history: [], inspect: { evidence: [] },
        placement: { topics, edges: [], sources: links, members: [...links, group],
          completed: [], conflicts: [], withheld: new Set() } }, session_hash_key);
    });
    await storage.port(tx, scope.owner, { write: true }, db => {
      for (const [name, rows] of Object.entries(tables)) {
        if (!rows.length) continue;
        const insert = db.prepare(`INSERT INTO ${name} VALUES (${rows[0].map(() => "?").join(", ")})`);
        for (const row of rows) insert.run(...row);
      }
      const sourceCount = db.prepare("SELECT count(*) AS n FROM cairn_topic_sources").get().n;
      assert.equal(sourceCount, memories.length);
      assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
    });
  });

  async function allItems() {
    const items = [];
    for (const { id } of memories) items.push(await read(tx => adapter.inspect.item(tx, scope, id, { limit: 5 })));
    return items;
  }

  for (const marked of [false, true]) {
    if (marked) await seedFact(adapter, { ...scope, actionId: "forget-contact", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await coreDigest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
    probe.calls = 0;
    const actual = await allItems();
    const scopedCalls = probe.calls;
    probe.calls = 0;
    probe.full = true;
    try {
      const reference = await allItems();
      for (const [i, output] of actual.entries()) assert.deepEqual(wire(output), wire(reference[i]), `memory ${i}, marked ${marked}`);
      assert.ok(scopedCalls < probe.calls, `scoped ${scopedCalls}, catalog ${probe.calls}`);
    } finally {
      probe.full = false;
    }
    assert.equal(actual[0].item.placements[0].title, marked ? null : topics[0].title);
    assert.equal(actual[1].item.placements[0].title, marked ? null : topics[1].title);
    assert.equal(actual[9].item.receipts.length, marked ? 0 : 1);
    assert.deepEqual(actual[1].item.placements.map(({ id }) => id), [topics[1].id, topics[7].id]);
  }
});
