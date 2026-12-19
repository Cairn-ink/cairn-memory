import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { hostedV1Digest } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { assemblyClock } from "@cairn-ink/conformance/context-assembly";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const event = { client: "capture", sessionId: "session", eventId: "queued" };
const sibling = "The glasshouse has a thermometer.";
const page = { cursor: null, limit: 20 };
const long = "Every automobile must stop before entering tunnels.";
const codeOnly = code => error => error.code === code && error.message === code && !error.detail;

test("deny forget fact sources", { ...migrationDbTest, timeout: 300_000 }, async t => {
  const { source, pool } = await migrationDatabase(t);
  const uow = pg.createPostgresUnitOfWork(source);
  for (let i = 1; i <= 10; i++) await t.test("d" + i, async () => {
    assert.equal(typeof pg.denyForgetFactSources, "function");
    const { owner, storage, sessionKey, key } = await raceFixture(pool, uow, i === 7);
    const scope = { owner, namespace: null };
    const fact = i === 2 ? long : "QZX";
    const content = "Remember this maintenance plan.\n" + fact + "\nThe hatch opens every morning.".repeat(8);
    const messages = [{ id: "target", content, role: "user", occurredAtMs: 100 }];
    const id = randomUUID();
    const input = { legacy: true, factIds: [id] };
    const options = { fingerprintKeys: () => key ? [key] : [] };
    const revision = async () => BigInt((await pool.query("SELECT index_revision FROM core_owner_state WHERE user_id = $1", [owner])).rows[0].index_revision);
    const denied = async () => (await pool.query(`SELECT message_id FROM core_forgotten_sources WHERE user_id = $1
      AND client = 'capture' AND session_id = 'session' AND core_namespace IS NULL`, [owner])).rows;
    async function transaction(work) {
      const c = await pool.connect();
      const query = c.query.bind(c);
      try {
        await query("BEGIN");
        await pg.lockOwnerForWrite(query, owner);
        const result = await work(query);
        await query("COMMIT");
        return result;
      } catch (error) {
        await query("ROLLBACK");
        throw error;
      } finally { c.release(); }
    }
    const { value } = await hostedV1Digest(fact);
    const insert = (query, user = owner, factId = id, origin = "forget") => query(`INSERT INTO suppressions
      (id, user_id, kind, origin, text_hash, embedding) VALUES ($1, $2, 'text', $3, $4, $5)`,
    [factId, user, origin, value, JSON.stringify([1, ...Array(1535).fill(0)])]);
    const deny = query => pg.denyForgetFactSources(query, scope, input, options);
    const suppress = () => transaction(async query => {
      await insert(query);
      return deny(query);
    });
    const calls = [];
    let during;
    const service = createMemoryService({
      storage, config: { documentCards: { enabled: true } }, clock: assemblyClock(),
      documentCardSessionKey: ({ client, sessionId }) => sessionKey(client, sessionId),
      gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 },
      model: { model: "fixture", countTokens: () => 1, contextWindow: 32768, async call(_, request) {
        calls.push(request);
        if (during) await during();
        return { items: [{ kind: "fact", content: sibling, confidence: 0.9, sourceIndices: [0] }] };
      } },
      embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
        return texts.map(() => Float32Array.from([0, 1, ...Array(1534).fill(0)]));
      } },
    });
    const enqueue = (key = event) => service.enqueueCapture(scope, { ...key, messages });
    const recent = async () => (await service.recent(scope, page)).items;
    const raw = async () => (await service.listRawMessages(scope, page)).items;
    const cards = () => uow.run(owner, { readOnly: true }, tx => storage.documentCards.list(tx, scope));
    if (i === 10) {
      let pending, waited = false;
      await transaction(async query => {
        await insert(query);
        assert.deepEqual(await deny(query), { denialsAdded: 0 });
        pending = enqueue();
        for (let attempt = 0; attempt < 100 && !waited; attempt++) {
          await delay(10);
          waited = (await query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`)).rowCount > 0;
        }
      });
      const admission = await pending;
      assert.ok(waited);
      if (admission.status === "accepted") assert.deepEqual(await denied(), [{ message_id: "target" }]);
      return;
    }
    if (i === 7) {
      const author = { kind: "mcp", client: null, sessionId: null };
      const saved = await service.save(scope, fact, author, "fact");
      await service.forget(scope, saved.item.id, author);
      const { rows: [row] } = await pool.query("SELECT fact_id FROM core_suppression_facts WHERE user_id = $1 AND kind = 'text'", [owner]);
      input.legacy = false;
      input.factIds = [row.fact_id];
      options.forgetTexts = new Map([[row.fact_id, fact]]);
      await pool.query(`INSERT INTO raw_messages(id,user_id,client,session_id,message_id,role,content)
        VALUES ($1,$2,'capture','session','target','user',$3)`, [randomUUID(), owner, content.toLowerCase()]);
      assert.deepEqual(await transaction(deny), { denialsAdded: 1 });
      await transaction(query => assert.rejects(pg.denyForgetFactSources(query, scope, { ...input, factIds: [] }, options),
        error => codeOnly("invalid_input")(error) && !JSON.stringify(error).includes(fact)));
      for (const table of ["core_forgotten_sources", "core_suppression_facts", "raw_messages", "core_owner_state"]) {
        assert.ok(!JSON.stringify((await pool.query("SELECT * FROM " + table + " WHERE user_id = $1", [owner])).rows).includes(fact));
      }
      return;
    }
    if (i <= 2) {
      const earlier = { ...event, eventId: "prior" };
      await enqueue(earlier);
      assert.equal((await service.runCapture(scope, earlier, { archiveMessageIds: [] })).status, "done");
      assert.equal((await recent())[0].text, sibling);
      calls.length = 0;
    }
    assert.equal((await enqueue()).status, "accepted");
    if (i === 3) {
      assert.equal((await service.runCapture(scope, event)).status, "done");
      assert.equal((await raw()).length, 1);
      assert.equal((await cards()).length, 1);
    }
    if (i === 4) {
      const other = randomUUID(), foreign = randomUUID(), edit = randomUUID(), session = randomUUID();
      await transaction(async query => {
        await insert(query);
        await query("INSERT INTO users(id) VALUES ($1)", [other]);
        await insert(query, other, foreign);
        await insert(query, owner, edit, "edit");
        await query(`INSERT INTO suppressions(id,user_id,kind,origin,client,session_id)
          VALUES ($1,$2,'session','forget','capture','session')`, [session, owner]);
        const readOnly = (sql, params) => {
          assert.doesNotMatch(sql, /\b(INSERT|DELETE|UPDATE)\b/i);
          return query(sql, params);
        };
        for (const factIds of [[id, foreign], [edit], [session], [], Array.from({ length: 129 }, () => randomUUID()), [id, id], [1]]) {
          await assert.rejects(pg.denyForgetFactSources(readOnly, scope, { ...input, factIds }, options), codeOnly("invalid_input"));
        }
        await assert.rejects(pg.denyForgetFactSources(readOnly, { owner, namespace: "other" }, input, options), codeOnly("invalid_input"));
        await assert.rejects(pg.denyForgetFactSources(readOnly, scope, { ...input, legacy: 1 }, options), codeOnly("invalid_input"));
      });
      assert.deepEqual(await denied(), []);
      await transaction(deny);
      return;
    }
    if (i === 5) {
      await insert(pool.query.bind(pool));
      await assert.rejects(deny(pool.query.bind(pool)), codeOnly("invalid_state"));
      assert.deepEqual(await denied(), []);
      assert.deepEqual(await transaction(deny), { denialsAdded: 1 });
      return;
    }
    if (i === 9) {
      during = async () => assert.deepEqual(await suppress(), { denialsAdded: 1 });
      await service.runCapture(scope, event);
      assert.equal(calls.length, 1);
      assert.deepEqual(await denied(), [{ message_id: "target" }]);
      assert.deepEqual([await recent(), await raw(), await cards()], [[], [], []]);
      assert.equal((await pool.query("SELECT 1 FROM memories WHERE user_id = $1", [owner])).rowCount, 0);
      return;
    }
    const before = await revision();
    assert.deepEqual(await suppress(), { denialsAdded: 1 });
    assert.deepEqual(await denied(), [{ message_id: "target" }]);
    if (i <= 2) {
      await service.runCapture(scope, event);
      assert.deepEqual(calls, []);
      assert.deepEqual(await recent(), []);
    } else if (i === 3) {
      assert.deepEqual([await raw(), await cards(), await recent()], [[], [], []]);
      assert.deepEqual(await service.readRawApplied(scope, { refs: [{ client: event.client, sessionId: event.sessionId, messageId: "target" }] }),
        [{ status: "not_found" }]);
      assert.equal((await pool.query("SELECT 1 FROM raw_messages WHERE user_id = $1", [owner])).rowCount, 1);
    } else if (i === 6) {
      assert.equal(await revision(), before + 1n);
      assert.deepEqual(await transaction(deny), { denialsAdded: 0 });
      assert.equal(await revision(), before + 1n);
    } else if (i === 8) {
      assert.equal((await pg.reconcilePostgresForgottenSources(source, { dryRun: true })).denialsAdded, 0);
    }
  });
});
