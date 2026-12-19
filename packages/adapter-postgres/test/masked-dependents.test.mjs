import assert from "node:assert/strict";
import { test } from "node:test";
import { userFingerprintKey, hostedV1Digest, factIncarnationBody } from "../../core/src/index.mjs";
import { randomUUID } from "node:crypto";
import { absent, clock, exercise } from "../../core/test/helpers/masked-dependents.mjs";
import { fixture } from "./masked-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";
import { retainedReceipts } from "../src/receipt-source.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import { readVisibility } from "../src/memory-visibility.mjs";
import { runOperation } from "../src/uow.mjs";
import * as pg from "../src/index.mjs";

for (const mode of ["maskImport", "keyMaskImport", "maskLate"]) {
  test("Postgres masked dependents " + mode, migrationDbTest, async t => {
    const { storage, scope, dump, pool, options, ring, setOffline } = await fixture(t, mode);
    const project = (tx, ids) => runOperation(tx, async query => {
      const visibility = await readVisibility(query, mode, options.hashSessionKey);
      const projection = await retainedReceipts(query, scope, ids, visibility,
        { ...options, signer: createCaptureProofs(options.lineageSecret) });
      return ids.map(id => projection.receipts.get(id) ?? []);
    });
    await exercise(t, mode, { storage, scope, dump, project,
      rotate: async () => ring.unshift(await userFingerprintKey(randomUUID(), mode, pg.HOSTED_FINGERPRINT_LABELS)),
      setOffline,
      denials: async () => (await pool.query("SELECT message_id FROM core_forgotten_sources WHERE user_id = $1", [mode])).rows,
    });
  });
}

test("Postgres qualifies uncovered citations and refills a hidden lexical prefix", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "uncovered", namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const uow = pg.createPostgresUnitOfWork(source);
  const options = { lineageSecret: randomUUID(), fingerprintKeys: () => [], nearDuplicate: false,
    hashSessionKey: (client, session) => clock.sha256Hex(JSON.stringify([client, session])) };
  const { raw } = pg.createPostgresRawPorts(options);
  const memories = pg.createPostgresMemoryStore(options);
  const suppressions = pg.createPostgresSuppressionStore(options);
  const { lexical, vector } = pg.createPostgresMemoryCandidates(options);
  const write = fn => uow.run(scope.owner, { pauseLock: true }, fn);
  const read = fn => uow.run(scope.owner, { readOnly: true }, fn);
  const axis = Float32Array.of(1, ...Array(1535).fill(0));
  const session = { client: "fixture", sessionId: "pier" };
  const turns = [
    { id: "public", role: "user", content: "The boat sails at noon.", occurredAtMs: 1 },
    { id: "private", role: "user", content: "Contact the pilot at ferry@example.org.", occurredAtMs: 2 },
  ];
  const ids = [];
  await write(async tx => {
    await raw.archive(tx, { scope, ...session, eventId: "board", payloadDigest: clock.sha256Hex(JSON.stringify(turns)) }, turns);
    for (const [i, turn] of turns.entries()) {
      const text = i ? "Seaplane east." : "Seaplane west.";
      const row = await memories.insert(tx, scope, {
        text, textHash: "sha256:" + clock.sha256Hex(text), kind: "fact", origin: "explicit", confidence: 1,
        source: { kind: "mcp", client: null, sessionId: null },
        embedding: { model: i ? "old" : "current", vector: axis },
      }, [{ ...session, messageId: turn.id, role: turn.role, occurredAtMs: turn.occurredAtMs }], i + 1);
      ids.push(row.id);
    }
  });
  const top = () => read(tx => lexical.lexical(tx, selection, "seaplane", 1));
  const ranked = () => read(tx => vector.vector(tx, selection, axis, "current", 1));
  assert.deepEqual((await top()).rows.map(row => row.ref.id), [ids[1]]);
  const before = await ranked();
  assert.deepEqual(before.rows.map(row => row.ref.id), [ids[0]]);
  assert.equal(before.coverage.eligible, 2);
  assert.equal(before.coverage.embedded, 1);
  const fact = { ...scope, actionId: "pilot", origin: "forget", kind: "text", mode: "exact",
    text: { digests: [await hostedV1Digest("Contact the pilot at [REDACTED].")], maskedSpans: 1 } };
  await write(tx => suppressions.writeFact(tx, fact, clock.sha256Hex(factIncarnationBody(fact))));
  await t.test("coverage omits a hidden memory outside the ranked model", async () => {
    const result = await ranked();
    absent(result, [ids[1], turns[1].content, "Seaplane east."], "vector coverage");
    assert.deepEqual(result.rows.map(row => row.ref.id), [ids[0]]);
    assert.equal(result.coverage.eligible, 1);
    assert.equal(result.coverage.embedded, 1);
    assert.equal(result.coverage.complete, true);
  });
  await t.test("a hidden first match cannot consume the only lexical slot", async () => {
    const result = await top();
    absent(result, [ids[1], turns[1].content, "Seaplane east."], "lexical refill");
    assert.deepEqual(result.rows.map(row => row.ref.id), [ids[0]]);
  });
});
