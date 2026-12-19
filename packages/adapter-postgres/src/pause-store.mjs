import { CoreError } from "../../core/src/index.mjs";
import { advanceIndex } from "./memory-rows.mjs";
import { requireLiveRun, runOperation } from "./uow.mjs";

/** @import { OwnerId, PauseStore, Tx } from "../../core/src/ports/index.d.ts" */

/** @param {{paused: boolean, generation: number, explicitOnly?: boolean}} [row] */
function pauseState(row) {
  const { paused = false, generation = 0, explicitOnly } = row ?? {};
  return { paused, generation, ...(explicitOnly && { explicitOnly: true }) };
}
const fields = `paused, generation, COALESCE((to_jsonb(memory_pause)->>'explicit_only')::boolean, false) AS "explicitOnly"`;
const select = `SELECT ${fields} FROM memory_pause WHERE user_id = $1`;

/** @param {Tx} tx @param {OwnerId} owner @param {boolean} [write] */
function guardPause(tx, owner, write) {
  const run = requireLiveRun(tx, write);
  if (!run.pauseLock || owner !== tx.owner) throw new CoreError("internal_error");
}

/** @returns {PauseStore} */
export function createPostgresPauseStore() {
  return {
    async get(tx, owner, includeSourceMasks) {
      guardPause(tx, owner);
      return runOperation(tx, async (query) => {
        if (includeSourceMasks) {
          const { rows: [row] } = await query(`SELECT p.*,
            EXISTS (SELECT 1 FROM core_suppression_facts WHERE user_id = $1 AND kind = 'text'
              AND (body -> 'text') ? 'maskedSpans') AS marked
            FROM (SELECT 1) seed LEFT JOIN (${select}) p ON true`, [owner]);
          return { ...pauseState(row.paused == null ? undefined : row), ownerMarked: row.marked };
        }
        const { rows: [row] } = await query(select, [owner]);
        return pauseState(row);
      });
    },
    async set(tx, owner, paused) {
      guardPause(tx, owner, true);
      if (typeof paused !== "boolean") throw new CoreError("invalid_input");
      return runOperation(tx, async (query, run) => {
        if (paused) {
          const { rows: [row] } = await query(`INSERT INTO memory_pause (user_id, paused, generation)
            VALUES ($1, true, 1) ON CONFLICT (user_id) DO UPDATE
            SET paused = true, generation = memory_pause.generation + 1 RETURNING ${fields}`, [owner]);
          await advanceIndex(query, owner, run);
          return pauseState(row);
        }
        const { rows: [changed] } = await query(`UPDATE memory_pause SET paused = false
          WHERE user_id = $1 AND paused RETURNING ${fields}`, [owner]);
        if (changed) {
          await advanceIndex(query, owner, run);
          return pauseState(changed);
        }
        const { rows: [row] } = await query(select, [owner]);
        return pauseState(row);
      });
    },
  };
}
