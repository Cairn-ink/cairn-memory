import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { runRawCorrectionWithdrawnCase } from "@cairn-ink/conformance/raw-correction-withdrawn";
import { capabilities } from "../../core/src/index.mjs";
import { rawCorrectionReads } from "../../core/src/service/raw-correction-reads.mjs";
import {
  createPostgresMemoryReads, createPostgresRawCorrectionStore, createPostgresRawPorts, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres hides messages with a malformed withdrawal", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: randomUUID(), namespace: null };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const options = { lineageSecret: randomUUID() };
  const storage = {
    capabilities: capabilities({ rawArchive: true, rawCorrections: true }),
    uow: createPostgresUnitOfWork(source),
    raw: createPostgresRawPorts(options).raw,
    rawCorrections: createPostgresRawCorrectionStore(options),
    fence: createPostgresMemoryReads(options).fence,
  };

  await runRawCorrectionWithdrawnCase({
    storage, scope, service: rawCorrectionReads(storage),
    async replaceAfter(correctionId, after) {
      const result = await pool.query(`UPDATE core_raw_corrections SET after_text = $1
        WHERE user_id = $2 AND correction_id = $3 AND state = 'withdrawn'`, [after, scope.owner, correctionId]);
      assert.equal(result.rowCount, 1);
    },
  }, (title, run) => t.test(title, run));
});
