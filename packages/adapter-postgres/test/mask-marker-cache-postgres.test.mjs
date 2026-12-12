import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMarkerEnrichmentCache, markerCacheFixture } from "../../conformance/test/mask-marker-cache-case.mjs";
import { createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("marker enrichment invalidates masked verdicts and advances the index once per run", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "owner", namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const uow = createPostgresUnitOfWork(source);
  const suppressions = createPostgresSuppressionStore();
  await checkMarkerEnrichmentCache({ uow, suppressions }, scope);

  const fixtures = await Promise.all([
    markerCacheFixture(scope, "shipping", "The shipping contact is"),
    markerCacheFixture(scope, "billing", "The billing contact is"),
  ]);
  const write = marked => uow.run(scope.owner, {}, async tx => {
    const results = [];
    for (const fixture of fixtures) {
      results.push(await suppressions.writeFact(tx, marked ? fixture.marked : fixture.fact, fixture.incarnation));
    }
    return results;
  });
  const counters = async () => {
    const { rows: [row] } = await pool.query(
      "SELECT fact_epoch, index_revision FROM core_owner_state WHERE user_id = $1", [scope.owner]);
    return { epoch: BigInt(row.fact_epoch), revision: BigInt(row.index_revision) };
  };
  const inserted = await write(false);
  assert.ok(inserted.every(result => result.created));
  const before = await counters();
  assert.deepEqual(await write(true), inserted.map(result => ({ ...result, created: false })));
  const after = await counters();
  assert.deepEqual(after, { epoch: before.epoch + 2n, revision: before.revision + 1n });
  assert.deepEqual(await write(true), inserted.map(result => ({ ...result, created: false })));
  assert.deepEqual(await counters(), after);
});
