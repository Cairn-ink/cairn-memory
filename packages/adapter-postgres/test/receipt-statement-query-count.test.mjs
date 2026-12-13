import assert from "node:assert/strict";
import { test } from "node:test";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresRawPorts,
  createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { readReceipts } from "../src/memory-rows.mjs";
import { retainedReceiptVisible } from "../src/receipt-source.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "statement-fixture", namespace: null };
const options = { lineageSecret: "statement-fixture" };

async function fixture(t, entries) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const { run } = createPostgresUnitOfWork(source);
  const { raw } = createPostgresRawPorts(options);
  const memories = createPostgresMemoryStore(options);
  const write = fn => run(scope.owner, { pauseLock: true }, fn);
  const receipts = [];
  for (const [i, [role, time, state]] of entries.entries()) {
    const messageId = String(i).padStart(3, "0");
    const occurredAtMs = Number.isFinite(time) ? time : null;
    const receipt = { client: "fixture", sessionId: messageId, messageId, role, occurredAtMs };
    const content = state === "masked" ? "Contact fixture@example.net." : "The workshop opens early.";
    const key = { ...receipt, scope, eventId: messageId, payloadDigest: await sha256Hex(content) };
    await write(tx => raw.archive(tx, key, [{ id: messageId, role, content, occurredAtMs }]));
    receipts.push(receipt);
  }
  const vector = new Float32Array(1536);
  vector[0] = 1;
  const text = "Workshop maintenance takes place on Mondays.";
  const textHash = "sha256:" + await sha256Hex(text.toLowerCase());
  const { id } = await write(tx => memories.insert(tx, scope, { text, textHash, kind: "fact", origin: "inferred",
    source: { kind: "mcp", client: null, sessionId: null }, confidence: 1, embedding: { model: "fixture", vector } },
  receipts, 2));
  for (const [i, [, time, state]] of entries.entries()) {
    if (state === "forgotten" || (time !== null && !Number.isFinite(time))) {
      await pool.query(`UPDATE core_memory_receipts SET core_occurred_at_ms = $1,
        forgotten_at = CASE WHEN $2 THEN now() END WHERE memory_id = $3 AND message_id = $4`,
      [time, state === "forgotten", id, receipts[i].messageId]);
    }
  }
  if (entries.some(([, , state]) => state === "masked")) {
    const fact = { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
      text: { digests: [await hostedV1Digest("Contact [REDACTED].")], maskedSpans: 1 } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await write(tx => createPostgresSuppressionStore().writeFact(tx, fact, incarnation));
  }

  async function read(method) {
    let count = 0;
    const checked = [];
    const reader = createPostgresUnitOfWork({
      async connect() {
        const connection = await source.connect();
        return { ...connection, query(sql, values) {
          count++;
          if (sql.includes("FROM raw_messages WHERE user_id = $1 AND client = ANY")) checked.push(values[3]);
          return connection.query(sql, values);
        } };
      },
    });
    const { receiptRoles } = createPostgresMemoryReads(options);
    const refs = [{ type: "memory", namespace: null, id }];
    const result = await reader.run(scope.owner, { readOnly: true }, tx =>
      receiptRoles[method](tx, { owner: scope.owner, namespaces: [null] }, refs));
    return { value: result.get(0), count, checked };
  }

  async function exhaustive() {
    const query = pool.query.bind(pool);
    const signer = createCaptureProofs(options.lineageSecret);
    const roles = new Set();
    const times = [];
    for (const receipt of (await readReceipts(query, scope.owner, [id], undefined, true)).get(id) ?? []) {
      if (!await retainedReceiptVisible(query, scope, receipt, signer, undefined, undefined)) continue;
      roles.add(receipt.role);
      if (Number.isFinite(receipt.occurredAtMs)) times.push(receipt.occurredAtMs);
    }
    return { roles: [...roles].sort(), latestAtMs: times.length ? Math.max(...times) : null };
  }
  return { read, exhaustive };
}

test("Postgres bounds statement and role queries across repeated visible receipts", migrationDbTest, async t => {
  const entries = Array.from({ length: 100 }, (_, i) => ["user", i + 1]);
  entries.push(["assistant", 0]);
  const { read } = await fixture(t, entries);
  const statements = await read("statements");
  const roles = await read("roles");
  t.diagnostic(`statements=${statements.count} roles=${roles.count}`);
  assert.deepEqual(statements.value, { roles: ["user", "assistant"], latestAtMs: 100 });
  assert.deepEqual(roles.value, statements.value.roles);
  assert.ok(statements.count < 50 && roles.count < 50);
  assert.deepEqual(statements.checked, ["099", "100"]);
  assert.deepEqual(roles.checked, statements.checked);
});

for (const { name, entries, expected, checked } of [
  { name: "masked newest and older duplicate", entries: [
    ["assistant", 40, "masked"], ["user", 10], ["user", 30], ["user", 20, "masked"],
    ["assistant", 35, "forgotten"], ["assistant", null],
  ], expected: { roles: ["assistant", "user"], latestAtMs: 30 }, checked: ["000", "002", "005"] },
  { name: "stable ties before invalid times", entries: [
    ["assistant", Infinity], ["user", 5], ["user", 5], ["assistant", 5], ["assistant", NaN],
  ], expected: { roles: ["assistant", "user"], latestAtMs: 5 }, checked: ["001", "003"] },
  { name: "only untimed visible receipts", entries: [
    ["assistant", null, "masked"], ["user", -Infinity], ["user", NaN], ["assistant", 7, "forgotten"],
  ], expected: { roles: ["user"], latestAtMs: null }, checked: ["000", "001"] },
]) {
  test(`Postgres statements match exhaustive visibility: ${name}`, migrationDbTest, async t => {
    const { read, exhaustive } = await fixture(t, entries);
    const reference = await exhaustive();
    assert.deepEqual(reference, expected);
    const statements = await read("statements");
    const roles = await read("roles");
    assert.deepEqual(roles.value, statements.value.roles);
    assert.deepEqual({ ...statements.value, roles: [...roles.value].sort() }, reference);
    assert.deepEqual(statements.checked, checked);
    assert.deepEqual(roles.checked, checked);
  });
}
