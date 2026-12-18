import test from "node:test";
import { registerHooks } from "node:module";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";

// Use the same CoreError class as the adapter even with frozen npm copies.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@cairn-ink/core") return next(new URL("../../core/src/index.mjs", import.meta.url).href, context);
    if (specifier === "@cairn-ink/core/service") return next(new URL("../../core/src/service/index.mjs", import.meta.url).href, context);
    return next(specifier, context);
  },
});
const { checkRace, races } = await import("@cairn-ink/conformance/capture-races").finally(() => hook.deregister());

test("postgres capture races", { ...migrationDbTest, timeout: 300_000 }, async t => {
  const { source, pool } = await migrationDatabase(t);
  let count = 0;
  const uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(sql, values) { count++; return connection.query(sql, values); } };
  } });
  for (const name of races) await t.test("postgres " + name, async () => {
    const { storage, owner, sessionKey } = await raceFixture(pool, uow);
    await checkRace(name, {
      owner, storage, sessionKey, sql: () => count, leaseProofs: true,
      async change(edit) {
        const { rows: [{ raw_request }] } = await pool.query("SELECT raw_request FROM capture_events WHERE user_id = $1 AND event_id = 'race'", [owner]);
        edit(raw_request.messages);
        await pool.query("UPDATE capture_events SET raw_request = $2 WHERE user_id = $1 AND event_id = 'race'", [owner, raw_request]);
      },
    });
  });
});
