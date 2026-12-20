import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { installFact } from "../../adapter-memory/test/late-dependent-denial.test.mjs?shared";
import { capabilities } from "../../core/src/index.mjs";
import { fixture, mixed, omitted, scope } from "../../core/test/helpers/oversize-batch.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("late claim denial stays on the second stored source", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)",
    [scope.owner]);
  const options = { lineageSecret: randomUUID(), nearDuplicate: false };
  const p = pg.createPostgresCapturePorts(options);
  let prepared = false;
  const storage = {
    name: "postgres", capabilities: capabilities({ rawArchive: true,
      sessionLineage: true, embeddingRequiredOnInsert: true }),
    uow: pg.createPostgresUnitOfWork(source), keys: { async userKey() { return null; } },
    pause: pg.createPostgresPauseStore(), suppressions: pg.createPostgresSuppressionStore(options),
    ...pg.createPostgresMemoryReads(options), memories: pg.createPostgresMemoryStore(options),
    ...pg.createPostgresRawPorts(options),
    capture: { ...p, claim(tx, key, messages, opts) {
      prepared = !!opts.preparation;
      return p.claim(tx, key, messages, opts);
    } }
  };
  const { enqueue, service, requests, load } = fixture(storage);
  const [clean, , , hit] = mixed;
  assert.equal((await enqueue([omitted, clean, hit])).status, "accepted");
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  await installFact({ storage, scope, write }, hit.content, "exact", null);
  const denied = async () => (await pool.query(
    "SELECT message_id FROM core_forgotten_sources WHERE user_id=$1 ORDER BY message_id",
    [scope.owner])).rows.map(r => r.message_id);
  assert.deepEqual((await load()).messages, [clean, hit]);
  assert.deepEqual(await denied(), [hit.id]);
  const event = { client: "client", sessionId: "session", eventId: "event" };
  const result = await service.runCapture(scope, event);
  assert.ok(prepared);
  assert.equal(result.status, "done");
  assert.deepEqual(await denied(), [hit.id]);
  assert.deepEqual(requests.flatMap(r => r.request.input.messages.map(m => m.content)),
    [clean.content]);
});
