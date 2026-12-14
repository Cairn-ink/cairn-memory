import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { coreDigest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { cleanContent, receiptExcerpt } from "../../core/src/privacy/text.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import {
  createPostgresContextReadStore, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresRawCorrectionStore, createPostgresRawPorts, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { readVisibility, visibilityFactReader } from "../src/memory-visibility.mjs";
import { retainedReceipts, retainedReceiptVisible } from "../src/receipt-source.mjs";
import { runOperation } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const prefix = "窯爐 maintenance log. ".repeat(50);
const content = prefix + "Monday";
const corrected = prefix + "Friday";
const excerpt = receiptExcerpt(cleanContent(content));
const hashSessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");

test("exact edit facts on long receipt sources", migrationDbTest, async t => {
  assert.equal(excerpt.length, 800);
  assert.ok(prefix.length > excerpt.length);
  assert.equal(receiptExcerpt(cleanContent(corrected)), excerpt);
  const { pool, source } = await migrationDatabase(t);
  let statements = 0;
  const uow = createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { release: connection.release, query(sql, values) {
      statements++;
      return connection.query(sql, values);
    } };
  } });
  const options = { lineageSecret: randomUUID(), hashSessionKey };
  const memories = createPostgresMemoryStore(options);
  const suppressions = createPostgresSuppressionStore(options);
  const { raw } = createPostgresRawPorts(options);
  const corrections = createPostgresRawCorrectionStore(options);
  const { hydrate } = createPostgresMemoryReads(options);
  const context = createPostgresContextReadStore({ ...options, storeId: "fixture", cursorKey: new Uint8Array(32) });
  for (const [name, match, visible, turn = content] of [
    ["original", content, false],
    ["different-ending", corrected, true],
    ["excerpt", excerpt, false],
    ["corrected", corrected, false],
    ["at the 20,000-unit Raw limit the receipt is delivered", "unrelated schedule", true, "x".repeat(20_000)],
    ["at 20,001 units the receipt fails closed while the memory stays delivered",
      "unrelated schedule", false, "x".repeat(20_001)],
  ]) await t.test(name, async t => {
    const owner = "long-" + name;
    const scope = { owner, namespace: null };
    const selection = { owner, namespaces: [null] };
    await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
    await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
    const write = work => uow.run(owner, { pauseLock: true }, work);
    const read = work => uow.run(owner, { readOnly: true }, work);
    const session = { client: "fixture", sessionId: "archive" };
    const receipt = { ...session, messageId: "turn", role: "user", occurredAtMs: 1 };
    await write(tx => raw.archive(tx, { ...session, scope, eventId: "archive", payloadDigest: "a".repeat(64) },
      [{ id: receipt.messageId, role: receipt.role, content: turn, occurredAtMs: 1 }]));
    if (name === "corrected") {
      const { root } = await read(tx => corrections.component(tx, scope, receipt));
      const step = { correctionId: randomUUID(), start: prefix.length, end: content.length, after: "Friday",
        createdAtMs: 2, amends: null, state: "active" };
      const result = await write(tx => corrections.write(tx, scope, {
        groupId: randomUUID(), members: [{ ...root, expectedVersion: 0, step }],
      }));
      assert.equal(result.status, "written");
    }
    const text = "The workshop has two ovens.";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const vector = Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0));
    const { id, revision } = await write(tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
    }, [receipt], 3));
    const fact = { ...scope, actionId: "edit", origin: "edit", kind: "text", mode: "exact",
      text: { digests: [await coreDigest(match)] } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await write(tx => suppressions.writeFact(tx, fact, incarnation));

    const ref = { type: "memory", id, namespace: null };
    statements = 0;
    const [item] = await read(tx => hydrate.hydrate(tx, selection, [ref], "read"));
    t.diagnostic("hydrate statements: " + statements);
    const [entry] = await read(tx => context.evidence(tx, selection, [{ type: "memory", id, scope, revision }], "current"));
    const { single, batch } = await read(tx => runOperation(tx, async (query, run) => {
      const signer = createCaptureProofs(options.lineageSecret);
      const visibility = await readVisibility(query, owner, hashSessionKey);
      const single = await retainedReceiptVisible(query, scope, receipt, signer, hashSessionKey, visibilityFactReader(tx, run));
      const batch = await retainedReceipts(query, scope, [id], visibility, { ...options, signer });
      return { single, batch: batch.receipts.get(id) ?? [] };
    }));
    assert.equal(item.memory.id, id);
    assert.equal(entry.ref.id, id);
    assert.deepEqual(batch, single ? [receipt] : []);
    assert.deepEqual(item.receipts, batch);
    assert.equal(single, visible, "retainedReceiptVisible");
    const date = visible ? 1 : null;
    assert.deepEqual(item.sourceDates, { firstMs: date, lastMs: date });
    assert.deepEqual(entry.receiptCoverage, {
      status: visible ? "budget_exhausted" : "complete", included: 0, omitted: Number(visible),
    });
  });
});
