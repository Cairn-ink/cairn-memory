import assert from "node:assert/strict";
import { test } from "node:test";
import { NEAR_DUPLICATE_DISTANCE } from "../../core/src/decisions.mjs";
import { createPostgresCapturePorts, createPostgresMemoryStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const scope = { owner: "owner", namespace: null };
const vector = Float32Array.of(1, 0, ...Array(1534).fill(0));
const batch = [{ textHash: `sha256:${"f".repeat(64)}`, embedding: vector }];

test("the host sets how many own rows the similarity check reads", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
    SELECT 'row-' || n, $1, 'row', md5('a' || n) || md5('b' || n), 'fact', ('[1,' || n * 0.01 || repeat(',0', 1534) || ']')::vector, 'fixture', 'mcp'
    FROM generate_series(1, 12) AS n`, [scope.owner]);
  let ways = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, query(sql, values) {
        if (sql.includes("AS own FROM")) ways.push(`count to ${values[1]}`);
        else if (sql.includes("AS distance FROM memories")) ways.push(sql.includes(") + 0,") ? "own rows" : "index");
        return connection.query(sql, values);
      } };
    },
  });
  const similar = async options => {
    ways = [];
    const store = createPostgresMemoryStore(options);
    const [found] = await uow.run(scope.owner, { readOnly: true },
      tx => store.findDuplicates(tx, scope, batch, { nearDistance: NEAR_DUPLICATE_DISTANCE }, { approximateNear: true }));
    return { ways, found: found.map(({ id }) => id) };
  };
  const all = Array.from({ length: 12 }, (_, i) => `row-${i + 1}`);
  assert.deepEqual(await similar(), { ways: ["count to 2001", "own rows"], found: all });
  assert.deepEqual(await similar({ maxOwnRows: 12 }), { ways: ["count to 13", "own rows"], found: all });
  const above = await similar({ maxOwnRows: 11 });
  assert.deepEqual(above.ways, ["count to 12", "index"]);
  assert.deepEqual(above.found.toSorted(), all.toSorted());
  assert.deepEqual((await similar({ maxOwnRows: 0 })).ways, ["count to 1", "index"]);
  // The check before a save goes the same way.
  ways = [];
  await uow.run(scope.owner, { readOnly: true }, tx => createPostgresMemoryStore({ maxOwnRows: 11 }).readWritePolicy(tx, scope, batch,
    { kind: "mcp", client: null, sessionId: null }, "full", undefined, { approximateNear: true }));
  assert.deepEqual(ways, ["count to 12", "index"]);
  // So does the one of a capture.
  const capture = createPostgresCapturePorts({ lineageSecret: "fixture", maxOwnRows: 11 });
  const key = { scope, client: "client", sessionId: "session", eventId: "event", payloadDigest: "e".repeat(64) };
  const message = { id: "message", role: "user", content: "The lamp is blue.", occurredAtMs: 10 };
  const { duplicateCount } = await uow.run(scope.owner, { pauseLock: true }, async tx => {
    await capture.admit(tx, key, [message]);
    const { token } = await capture.claim(tx, key, [message], { leaseMs: 60_000 });
    await capture.assertEligible(tx, key, [0]);
    ways = [];
    return capture.finish(tx, token, [{ kind: "fact", content: message.content, confidence: 1, textHash: batch[0].textHash,
      embedding: { model: "fixture", vector }, receipts: [{ client: key.client, sessionId: key.sessionId, messageId: message.id,
        role: message.role, occurredAtMs: message.occurredAtMs }] }], { approximateNear: true });
  });
  assert.deepEqual(ways, ["count to 12", "index"]);
  assert.equal(duplicateCount, 1);
});
