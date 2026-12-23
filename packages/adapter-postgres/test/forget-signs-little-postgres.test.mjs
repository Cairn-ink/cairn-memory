import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import * as pg from "../src/index.mjs";
import { raceFixture } from "./capture-race-fixture.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

// A forget compares every message of the owner with the forgotten sentence. While it still has that sentence, it does not
// sign the beginning and the end of every other sentence to learn that they are different.

const sha = value => createHash("sha256").update(value).digest("hex");
const text = "The boiler is serviced every second Friday.";
const unrelated = index => Array.from({ length: 24 }, (_, row) => `${index * 24 + row + 1_000} plums, quinces and ${index * 24 + row + 1_000}.`).join(" ");

test("a forget does not sign the sentences of other messages", { ...migrationDbTest, timeout: 300_000 }, async t => {
  const { pool, source } = await migrationDatabase(t), uow = pg.createPostgresUnitOfWork(source);
  const sign = crypto.subtle.sign;
  /** @type {(forgetText: string | undefined) => Promise<{denied: string[], signed: number}>} */
  const forget = async forgetText => {
    const { owner, storage, key } = await raceFixture(pool, uow, true), scope = { owner, namespace: null };
    const messages = [...Array.from({ length: 20 }, (_, index) => unrelated(index)), `${unrelated(20)} ${text} ${unrelated(21)}`, `${unrelated(22)}\n${text.toUpperCase()}`];
    await pool.query(`INSERT INTO raw_messages (user_id, id, client, session_id, message_id, role, content)
      SELECT $1, $1 || n, 'capture', 'talk', 'm' || n, 'user', content FROM unnest($2::text[]) WITH ORDINALITY AS x(content, n)`, [owner, messages]);
    const { fact, incarnation } = await predecessorFact(scope, { id: "boiler", scope, text, textHash: sha(text), createdAtMs: 1 }, key,
      { sha256Hex: async value => sha(value) }, "forget");
    const mock = t.mock.method(crypto.subtle, "sign", (...args) => sign.apply(crypto.subtle, args));
    await uow.run(owner, {}, tx => storage.suppressions.writeFact(tx, fact, incarnation, { forgetText }));
    const signed = mock.mock.callCount();
    mock.mock.restore();
    const { rows } = await pool.query(`SELECT message_id FROM core_forgotten_sources WHERE user_id = $1 ORDER BY message_id`, [owner]);
    return { denied: rows.map(row => row.message_id), signed };
  };
  const without = await forget(undefined), known = await forget(text);
  assert.deepEqual([without.denied, known.denied], [["m21", "m22"], ["m21", "m22"]]);
  t.diagnostic(`${without.signed} signatures without the sentence, ${known.signed} with it`);
  // Two for each of the other sentences, against one for each message and those for the groups of the forgotten sentence.
  assert.ok(without.signed > 22 * 48 && known.signed < without.signed / 20, `${without.signed} and ${known.signed}`);
});
