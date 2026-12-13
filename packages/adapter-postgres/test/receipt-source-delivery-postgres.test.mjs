import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { test } from "node:test";
import { coreDigest, coreFingerprintLabels, userFingerprintKey, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { factSlot } from "../src/facts.mjs";
import { factBody, factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import {
  createPostgresContextReadStore, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresRawPorts, createPostgresSuppressionStore, createPostgresTopicStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { readReceipts } from "../src/memory-rows.mjs";
import { retainedReceipts, retainedReceiptVisible } from "../src/receipt-source.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import { readVisibility, visibilityFactReader } from "../src/memory-visibility.mjs";
import { runOperation } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const page = { cursor: null, limit: 10 };
const vector = Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0));
const content = "The kiln contact is fixture@example.net.";
const hashSessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");
const causes = ["none", "miss", "masked", "original", "span", "forget", "fence"];

test("receipt sources", { ...migrationDbTest, timeout: 120_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  let statements = 0;
  let trace = [];
  const uow = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { release: connection.release, async query(sql, values) {
      statements++;
      const result = await connection.query(sql, values);
      trace.push({ sql, values, rows: result.rows.length });
      return result;
    } };
  } });
  const key = await userFingerprintKey(randomUUID(), "receipt-mixed", coreFingerprintLabels);
  const options = { lineageSecret: randomUUID(), hashSessionKey, fingerprintKeys: () => [key] };
  const placement = createPostgresTopicStore(options);
  const memories = createPostgresMemoryStore(options);
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts(options);
  const { hydrate } = createPostgresMemoryReads(options);
  const contextRead = createPostgresContextReadStore({ ...options, storeId: "fixture", cursorKey: new Uint8Array(32) });
  for (const cause of [...causes, "batch", "role", "alias", "history", "mixed", "pages"]) await t.test(cause, async t => {
    const validity = ["role", "alias", "history"].includes(cause);
    const owner = "receipt-" + cause;
    const scope = { owner, namespace: null };
    const selection = { owner, namespaces: [null] };
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
    const write = work => uow.run(owner, { pauseLock: true }, work);
    const costs = {}, traces = {};
    const read = async (key, work) => {
      trace = [];
      statements = 0;
      const result = await uow.run(owner, { readOnly: true }, work);
      costs[key] = statements;
      traces[key] = trace;
      return result;
    };
    const session = { client: "fixture", sessionId: cause === "alias" ? "mcp-save:example" : "archive" };
    const receipt = { ...session, messageId: "turn", role: "user", occurredAtMs: 1 };
    await write(tx => raw.archive(tx, { ...session, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
      [{ id: receipt.messageId, role: cause === "role" ? "assistant" : "user", content, occurredAtMs: 1 }]));
    async function insert(text, kind = "mcp") {
      const textHash = "sha256:" + (await coreDigest(text)).value;
      return write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "explicit", confidence: 1,
        source: { kind, ...(cause === "alias" ? session : { client: null, sessionId: null }) }, embedding: { model: "fixture", vector } },
      [receipt], 2));
    }
    const { id, revision } = await insert("Maintenance schedule for ovens.");
    const { indexRevision } = await read("catalog", tx => placement.catalog(tx, scope, page));
    const { createdTopics: [{ id: topic }] } = await write(tx => placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId: id, revision }],
    }, { items: [{ memoryId: id, parentIds: [], newL1: { title: "Maintenance", parentL2Ids: [] } }] }));
    if (cause === "alias") {
      const second = await insert("Alias provenance.", "capture");
      await pool.query("UPDATE memories SET currentness = 'historical' WHERE user_id = $1 AND id = $2", [owner, second.id]);
    } else if (cause === "history") {
      await pool.query(`INSERT INTO core_raw_applied_text
        SELECT user_id, id, client, session_id, message_id, 'orphan', 'hash', 1 FROM raw_messages WHERE user_id = $1`, [owner]);
    } else if (cause === "pages") {
      const filed = [id];
      for (let i = 0; i < 32; i++) filed.push((await insert("Filed " + i)).id);
      const pending = (await insert("Unfiled")).id;
      const excluded = [(await insert("History")).id, (await insert("Private")).id];
      await pool.query("UPDATE memories SET currentness = 'historical' WHERE user_id = $1 AND id = $2", [owner, excluded[0]]);
      await pool.query("UPDATE memories SET core_namespace = 'other' WHERE user_id = $1 AND id = $2", [owner, excluded[1]]);
      await pool.query(`INSERT INTO memory_placements (user_id, memory_id, memory_revision, status)
        SELECT $1, i, 1, CASE WHEN i = $3 THEN 'unfiled' ELSE 'filed' END FROM unnest($2::text[]) i`,
      [owner, [...filed.slice(1), pending], pending]);
      await pool.query(`INSERT INTO memory_topics (user_id, memory_id, topic_id, memory_revision)
        SELECT $1, i, $3, 1 FROM unnest($2::text[]) i`, [owner, filed.slice(1), topic]);
      await write(tx => raw.fenceSession(tx, scope, { ...session, sessionId: "other" }));
      await read("unfiled", tx => placement.unfiled(tx, scope, { limit: 1, cursor: null }));
      await read("counts", tx => placement.memoryCounts(tx, scope));
      for (const [name, expected] of [["unfiled", [pending]], ["counts", [...filed, pending]]]) {
        const pages = traces[name].filter(({ sql }) => sql.startsWith("SELECT memory_id, client,"));
        assert.deepEqual(pages.flatMap(p => p.values[1]).sort(), expected.sort(), name + " candidate IDs");
        assert.equal(pages.reduce((n, p) => n + p.rows, 0), expected.length);
        assert.ok(!traces[name].some(p => /SELECT DISTINCT memory_id FROM core_memory_receipts/u.test(p.sql)));
      }
      return;
    } else if (cause === "forget") {
      const other = await insert("Separate notes.");
      await write(tx => memories.erase(tx, scope, other.id));
    } else if (cause === "fence") {
      await write(tx => raw.fenceSession(tx, scope, session));
    } else if (!validity && cause !== "none") {
      const match = cause === "masked" ? "The kiln contact is [REDACTED]." : cause === "miss" ? "Unrelated." : content;
      const fact = { ...scope, actionId: cause, origin: "forget", ...(cause === "span" || cause === "batch" ? {
        kind: "rawSpan", sessionKeyHash: hashSessionKey(session.client, session.sessionId),
        messageKey: receipt.messageId, startUtf16: 0, endUtf16: 3, contentDigest: await sha256Hex("The"),
      } : { kind: "text", mode: "exact", text: { digests: cause === "mixed" ?
        [await coreDigest(content, key), await coreDigest("Unrelated.")] : [await coreDigest(match)], ...(cause === "masked" && { maskedSpans: 1 }) } }) };
      const incarnation = await sha256Hex(factIncarnationBody(fact));
      if (cause === "original" || cause === "mixed") {
        // Isolate a stored text fact before reconciliation records a whole-memory source denial.
        const slot = factSlot(fact);
        await pool.query(`WITH seeded AS (
          INSERT INTO core_suppression_facts (user_id, fact_id, slot, slot_hash, incarnation, action_id, epoch, origin, kind, mode, body)
          SELECT $1, 'text', $2, $3, $4, $6, fact_epoch + 1, 'forget', 'text', 'exact', $5
          FROM core_owner_state WHERE user_id = $1 RETURNING epoch
        ) UPDATE core_owner_state SET fact_epoch = (SELECT epoch FROM seeded) WHERE user_id = $1`,
        [owner, slot, await sha256Hex(slot), incarnation, factBody(fact), cause]);
      } else await write(tx => suppressions.writeFact(tx, fact, incarnation));
    }
    if (cause === "batch") {
      await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
        SELECT 'raw-' || n, $1, 'fixture', 'archive', 'clear-' || n, 'user', 'Independent note', to_timestamp(2)
        FROM generate_series(1, 1999) n`, [owner]);
      await pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, occurred_at)
        SELECT user_id, $2, client, session_id, message_id, role, occurred_at FROM raw_messages
        WHERE user_id = $1 AND message_id LIKE 'clear-%'`, [owner, id]);
    }
    const ref = { type: "memory", id, namespace: null };
    const [item] = await read("hydrate", tx => hydrate.hydrate(tx, selection, [ref], "read"));
    const [evidence] = await read("context", tx => contextRead.evidence(tx, selection, [{ type: "memory", id, scope, revision }], "current"));
    const members = await read("members", tx => placement.members(tx, scope, topic, page));
    const list = await read("list", tx => placement.list(tx, scope, page));
    const snapshot = await read("regroup", tx => placement.regroupSnapshot(tx, scope));
    const one = await read("one", tx => placement.forMemory(tx, scope, id));
    const many = await read("many", tx => placement.forMemories(tx, scope, [id]));
    const count = await read("counts", tx => placement.memoryCounts(tx, scope));
    await read("pending", tx => placement.pending(tx, scope, { limit: 1 }));
    await read("unfiled", tx => placement.unfiled(tx, scope, page));
    const catalog = await read("catalog", tx => placement.catalog(tx, scope, page));
    if (cause === "none") {
      // Exact driver totals with full delivery checks and clear topic shortcut, including UoW boundaries.
      assert.deepEqual(costs, { catalog: 10, hydrate: 13, context: 13, members: 13, list: 13, regroup: 15,
        one: 8, many: 12, counts: 7, pending: 7, unfiled: 8 });
    }
    if (cause === "batch") {
      t.diagnostic(JSON.stringify(costs));
      for (const name of ["members", "counts", "hydrate"]) {
        const pages = traces[name].filter(({ sql }) => sql.startsWith("SELECT memory_id, client,"));
        assert.deepEqual(pages.map(p => p.rows), [512, 512, 512, 464]);
        assert.deepEqual(pages.map(p => p.values.length), [3, 7, 7, 7]);
        assert.ok(pages.every(p => p.values[2] === 512 && p.values[1].length === 1 && p.values[1][0] === id));
      }
      assert.ok(costs.hydrate < 40 && costs.members < 50 && costs.regroup < 50, "batch the 2,000 receipts");
    }
    const { oracle, batched } = await read("oracle", tx => runOperation(tx, async (query, run) => {
      const signer = createCaptureProofs(options.lineageSecret);
      const visibility = await readVisibility(query, owner, hashSessionKey);
      const inputs = (await readReceipts(query, owner, [id])).get(id);
      const expected = [];
      for (const source of inputs) {
        if (await retainedReceiptVisible(query, scope, source, signer, hashSessionKey,
          visibilityFactReader(tx, run), options.fingerprintKeys)) expected.push(source);
      }
      const batch = await retainedReceipts(query, scope, [id], visibility, { ...options, signer });
      return { oracle: expected, batched: batch.receipts.get(id) ?? [] };
    }));
    assert.deepEqual(batched, oracle, cause + " batched verdict equals oracle");
    assert.deepEqual(item.receipts, oracle, cause + " hydrate equals oracle");
    assert.equal(evidence.receiptCoverage.omitted, oracle.length > 16 ? null : oracle.length);
    const visible = oracle.some(source => source.messageId === receipt.messageId);
    assert.equal(visible, cause === "none" || cause === "miss", "retainedReceiptVisible fixture");
    if (validity) {
      assert.equal(costs.many, 12);
      assert.equal(costs.regroup, 15);
      assert.equal(costs.counts, 7);
      assert.deepEqual(many.map(row => row.memoryId), [id]);
      assert.deepEqual(members.items.map(row => row.id), [id]);
      assert.equal(count.memoryCount, 1);
      assert.equal(list.items[0].memberCount, 1);
      assert.deepEqual(snapshot.topics.map(row => row.members), [1]);
      assert.equal(snapshot.modeBasis, undefined);
      const fact = { ...scope, actionId: "miss", origin: "forget", kind: "text", mode: "exact",
        text: { digests: [await coreDigest("Unrelated.")] } };
      await write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
      const next = await read("again", tx => placement.regroupSnapshot(tx, scope));
      assert.deepEqual(next.modeBasis ?? next.topics, snapshot.topics, cause + " original counts unchanged");
      assert.equal(next.modeBasis, undefined);
      assert.deepEqual(await read("full", tx => placement.forMemories(tx, scope, [id])), many);
      assert.ok(traces.full.some(p => p.sql.includes("SELECT a.position")), "unrelated fact requires source check");
      assert.deepEqual(await read("counts", tx => placement.memoryCounts(tx, scope)), count);
      assert.equal((await read("list", tx => placement.list(tx, scope, page))).items[0].memberCount, 1);
      return;
    }
    if (cause === "mixed") {
      for (const config of [{ hashSessionKey, lineageSecret: options.lineageSecret }, { hashSessionKey }]) {
        const reads = createPostgresMemoryReads(config);
        const ctx = createPostgresContextReadStore({ ...config, storeId: "fixture", cursorKey: new Uint8Array(32) });
        const topics = createPostgresTopicStore(config);
        const [row] = await read("missing", tx => reads.hydrate.hydrate(tx, selection, [ref], "recall"));
        assert.deepEqual(row.receipts, [], "missing HMAC key withholds mixed-digest receipt");
        const [entry] = await read("missing", tx => ctx.evidence(tx, selection, [{ ...ref, scope, revision }], "current"));
        assert.equal(entry.receiptCoverage.omitted, 0);
        assert.deepEqual(await read("missing", tx => topics.forMemories(tx, scope, [id])), []);
        const regroup = await read("missing", tx => topics.regroupSnapshot(tx, scope));
        assert.deepEqual(regroup.modeBasis.topics.map(row => row.members), [1]);
      }
    }
    const candidates = createPostgresMemoryCandidates(options);
    const result = await read("semantic", tx => candidates.vector.vector(tx, selection, vector, "fixture", 1));
    assert.deepEqual(result.rows.map(row => row.ref.id), [id]);
    assert.equal(result.coverage.complete, true);
    assert.equal(item.memory.id, id);
    assert.equal(evidence.ref.id, id);
    const expected = cause === "batch" ? 1999 : Number(visible);
    const date = cause === "batch" ? 2000 : visible ? 1 : null;
    assert.deepEqual({
      oracleAgreement: item.receipts.some(row => row.messageId === receipt.messageId),
      receipts: item.receipts.length, dates: item.sourceDates, coverage: evidence.receiptCoverage,
      members: members.items.map(row => row.id), count: list.items[0].memberCount,
      newest: list.items[0].newestMemberIds, title: catalog.items[0].title,
      single: one, annotations: many.map(row => row.memoryId), placement: count.memoryCount,
      regroup: snapshot.topics.map(row => [row.members, row.title, row.titleSources.length]),
      basis: snapshot.modeBasis?.topics.map(row => row.members),
    }, {
      oracleAgreement: visible, receipts: expected, dates: { firstMs: date, lastMs: date },
      coverage: { status: expected ? "budget_exhausted" : "complete", included: 0, omitted: expected > 16 ? null : expected },
      members: visible ? [id] : [], count: Number(visible), newest: visible ? [id] : [], title: visible ? "Maintenance" : null,
      single: visible ? [topic] : [], annotations: visible ? [id] : [], placement: Number(visible),
      regroup: visible ? [[1, "Maintenance", 1]] : ["original", "mixed", "span", "batch"].includes(cause) ? [[0, null, 0]] : [],
      basis: ["masked", "forget", "fence"].includes(cause) ? [1] : undefined,
    }, cause + " delivery, topic membership and original decision basis");
  });

  for (const cause of ["withdrawal", "span", "unrelated span"]) await t.test("mixed save with " + cause, async t => {
    const owner = randomUUID();
    const scope = { owner, namespace: null };
    const sessionId = "mcp-save:example";
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
    const write = work => uow.run(owner, { pauseLock: true }, work);
    const read = work => uow.run(owner, { readOnly: true }, work);
    async function save(client, messageId, text, kind = "mcp") {
      const textHash = "sha256:" + (await coreDigest(text)).value;
      return write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "explicit", confidence: 1,
        source: { kind, client, sessionId }, embedding: { model: "fixture", vector } },
      [{ client, sessionId, messageId, role: "user", occurredAtMs: 1 }], 2));
    }
    const { id, revision } = await save("A", "turn", "Maintenance schedule for ovens.");
    const { indexRevision } = await read(tx => placement.catalog(tx, scope, page));
    const { createdTopics: [{ id: topic }] } = await write(tx => placement.applyPlacement(tx, scope, {
      indexRevision, memoryRevisions: [{ memoryId: id, revision }],
    }, { items: [{ memoryId: id, parentIds: [], newL1: { title: "Maintenance", parentL2Ids: [] } }] }));
    // Keep positive B provenance even after withdrawing its turn.
    await save("B", "other", "Independent notes.");
    if (cause === "withdrawal") {
      const other = await save("B", "turn", "Separate notes.");
      await write(tx => memories.erase(tx, scope, other.id));
    } else {
      await write(tx => raw.archive(tx, { client: "B", sessionId, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
        [{ id: "turn", role: "user", content: "The old kiln", occurredAtMs: 1 }]));
      const fact = { ...scope, actionId: "span", origin: "forget", kind: "rawSpan",
        sessionKeyHash: hashSessionKey("B", sessionId), messageKey: cause === "span" ? "turn" : "unrelated",
        startUtf16: 0, endUtf16: 3, contentDigest: await sha256Hex("The") };
      await write(async tx => suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
    }
    const visible = cause === "unrelated span";
    for (const phase of ["explicit", "mixed"]) {
      if (phase === "mixed") await save("A", "different", "Captured separately.", "capture");
      statements = 0;
      const annotations = await read(tx => placement.forMemories(tx, scope, [id]));
      t.diagnostic(`F5 ${cause} ${phase} forMemories statements=${statements}`);
      const members = await read(tx => placement.members(tx, scope, topic, page));
      const { items: [listed] } = await read(tx => placement.list(tx, scope, page));
      const snapshot = await read(tx => placement.regroupSnapshot(tx, scope));
      assert.deepEqual({
        annotations: annotations.map(row => row.memoryId), members: members.items.map(row => row.id),
        count: listed.memberCount, title: listed.title, regroup: snapshot.topics.map(row => row.members),
        basis: snapshot.modeBasis?.topics.map(row => row.members),
      }, {
        annotations: visible ? [id] : [], members: visible ? [id] : [],
        count: Number(visible), title: visible ? "Maintenance" : null,
        regroup: cause === "withdrawal" ? [] : [Number(visible)], basis: cause === "withdrawal" ? [1] : undefined,
      }, cause + " with " + phase + " provenance");
    }
  });
});
