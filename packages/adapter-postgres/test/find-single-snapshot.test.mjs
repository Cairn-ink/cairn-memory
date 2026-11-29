import assert from "node:assert/strict";
import test from "node:test";
import { serialize } from "node:v8";
import { Pool } from "pg";
import { findMethod } from "../../core/src/service/find.mjs";
import { findMethod as legacyFind } from "../../core/test/fixtures/single-snapshot/find.mjs";
import { findFixture, options, query as text, scope, takeCursors } from "../../core/test/helpers/find-layer-cursor-fixture.mjs";
import { countReads } from "../../core/test/helpers/single-snapshot-find.mjs";
import { createPostgresUnitOfWork, query } from "../src/uow.mjs";

const url = process.env.CORE_PG_TEST_URL;

test("find replays healthy layers after a ranking statement aborts the shared Postgres snapshot",
  { skip: !url, timeout: 20_000 }, async () => {
    const pool = new Pool({ connectionString: url, connectionTimeoutMillis: 3_000 });
    try {
      const { deps, storage, identity, memories, raw } = findFixture({ semantic: false });
      const begins = [];
      const uow = createPostgresUnitOfWork({ async connect() {
        const client = await pool.connect();
        return { query(sql, params) {
          begins.push(...sql.split(";").map(statement => statement.trim()).filter(statement => /^BEGIN\b/i.test(statement)));
          return client.query(sql, params);
        }, release: destroy => client.release(destroy) };
      } });
      const refs = memories.map(({ id }) => ({ id, namespace: scope.namespace, type: "memory" }));
      const current = { ...storage, uow, capabilities: { ...storage.capabilities, semanticRetrieval: false },
        contextRead: { async identity() { return identity; }, async identityForFind() { return identity; } },
        snapshot: {
          async stateToken(tx) { await query(tx, "SELECT 1"); return "current"; },
          async assertUnchanged(tx, _scope, token) {
            await query(tx, "SELECT 1");
            assert.equal(token, "current");
          },
        },
        lexical: { async lexical(tx) {
          await query(tx, "SELECT 1");
          return { rows: refs.map((ref, index) => ({ ref, score: refs.length - index, updatedAtUs: 0n })) };
        } },
        hydrate: { async hydrate(tx, _scope, requested) {
          await query(tx, "SELECT 1");
          return requested.map(ref => ({ ref, memory: memories.find(row => row.id === ref.id) }));
        } },
        fence: {
          async assertVisible(tx, _scope, requested) { await query(tx, "SELECT 1"); return requested; },
          async readVisibleRaw(tx, _scope, requested, matches) {
            await query(tx, "SELECT 1");
            return raw.filter(row => requested.some(ref => ref.id === row.ref.id) && matches(row));
          },
        },
      };

      const first = { ...options, cursors: {} };
      const counted = countReads(current);
      const run = findMethod({ ...deps, storage: counted.storage });
      const reference = legacyFind({ ...deps, storage: current });
      let page = await run(scope, text, first);
      assert.deepEqual(begins, ["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"]);
      assert.deepEqual(serialize(page), serialize(await reference(scope, text, first)));
      assert.equal(counted.reads(), 1);
      const next = { ...options, cursors: takeCursors(page.layers) };
      page = await run(scope, text, next);
      assert.deepEqual(serialize(page), serialize(await reference(scope, text, next)));
      assert.equal(counted.reads(), 2);

      const broken = { ...current, raw: { async raw(tx) {
        await query(tx, "SELECT 1 / 0");
      } } };
      const failed = countReads(broken);
      const actual = await findMethod({ ...deps, storage: failed.storage })(scope, text, first);
      const expected = await legacyFind({ ...deps, storage: broken })(scope, text, first);
      assert.deepEqual(serialize(actual), serialize(expected));
      assert.equal(failed.reads(), 5);
      assert.equal(actual.layers.raw.status, "unavailable");
      assert.equal(actual.layers.memory.count, options.limit);
      assert.equal(actual.layers.card.count, options.limit);
    } finally {
      await pool.end();
    }
  });
