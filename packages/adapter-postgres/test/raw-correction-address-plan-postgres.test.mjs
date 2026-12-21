import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { member, now, sha } from "../../adapter-memory/test/raw-correction-denial.test.mjs?shared";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";
import { open } from "./raw-correction-denial-postgres.test.mjs?shared";

const session = { client: "capture", sessionId: "plan" };
const original = "Barges transport grain along the canal.";
const edit = "Maple leaves turn orange in October.";

/** Rows each plan node produced, summed over its loops. */
function touched(node) {
  return node["Actual Rows"] * node["Actual Loops"] + (node.Plans ?? []).reduce((sum, child) => sum + touched(child), 0);
}

// The planner estimates an owner's Raw and applied rows from the table averages. For an owner far
// above average it once scanned all of the owner's Raw, joined each row to all of the owner's
// applied rows and only then matched the requested addresses.
test("correction reads look up each address instead of scanning the owner's Raw", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  await db.pool.query("INSERT INTO users(id) SELECT 'fleet-' || g FROM generate_series(1, 2000) g");
  await db.pool.query(`INSERT INTO raw_messages(id, user_id, client, session_id, message_id, occurred_at, role, content)
    SELECT 'fleet-' || g || '-' || k, 'fleet-' || g, 'capture', 's' || (k % 5), 'm' || k, now(), 'user', 'fleet text ' || k
    FROM generate_series(1, 2000) g, generate_series(1, 1 + g % 60) k`);
  await db.pool.query("ANALYZE");

  const plans = [];
  const source = { async connect() {
    const client = await db.source.connect();
    return { ...client, async query(sql, values) {
      if (typeof sql === "string" && sql.includes("FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input")) {
        const { rows: [row] } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, values);
        plans.push({ addresses: JSON.parse(values[1]).length, plan: row["QUERY PLAN"][0].Plan });
      }
      return client.query(sql, values);
    } };
  } };
  const scope = { owner: randomUUID(), namespace: null };
  const { storage } = await open({ ...db, source }, scope, "full");
  const n = 1000;
  const rows = Array.from({ length: n }, (_, i) => ({ id: "plan-" + i, role: "user", content: original, occurredAtMs: now + i }));
  const write = fn => storage.uow.run(scope.owner, { pauseLock: true }, fn);
  await write(async tx => {
    for (let i = 0; i < n; i += 100) {
      const key = { scope, ...session, eventId: "batch-" + i, payloadDigest: sha(String(i)) };
      assert.equal((await storage.raw.archive(tx, key, rows.slice(i, i + 100))).archived, 100);
    }
  });
  const component = index => storage.uow.run(scope.owner, { readOnly: true }, async tx =>
    (await storage.rawCorrections.component(tx, scope, { ...session, messageId: rows[index].id })).root);
  const save = members => write(async tx => {
    assert.equal((await storage.rawCorrections.write(tx, scope, { groupId: randomUUID(), members })).status, "written");
  });
  const edited = [];
  for (let i = 0; i < n / 10; i++) edited.push(member(await component(i), original, edit));
  await save(edited);

  plans.length = 0;
  const group = [];
  for (const index of [n - 3, n - 2, n - 1]) group.push(member(await component(index), original, edit));
  await save(group);
  const addresses = [5, n - 3, n - 10].map(index => ({ ...session, messageId: rows[index].id }));
  const histories = await storage.uow.run(scope.owner, { readOnly: true },
    tx => storage.rawCorrections.forAddresses(tx, scope, addresses));
  assert.deepEqual(histories.map(history => history?.version), [1, 1, 0]);

  assert.equal(plans.length, 2);
  for (const { addresses: count, plan } of plans) {
    const rowsTouched = touched(plan);
    t.diagnostic(`${count} addresses: ${rowsTouched} rows across plan nodes`);
    assert.ok(rowsTouched <= 20 * count, `${rowsTouched} rows for ${count} addresses`);
  }
});
