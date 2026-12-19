import { CoreError, pauseGenerationAfter } from "@cairn-ink/core";
import { ownerKey, scopeKey } from "./storage-values.mjs";

/** @import { PauseStore } from "@cairn-ink/core/ports" */
/** @typedef {ReturnType<typeof import("./uow.mjs").openSqliteUnitOfWork>["port"]} Port */
/** @typedef {Parameters<Parameters<Port>[3]>[0]} Connection */

/** @param {Connection} db @param {string} owner */
export function readPause(db, owner) {
  const row = db.prepare("SELECT paused, generation FROM cairn_pause WHERE owner_id = ?").get(ownerKey(owner));
  return { paused: row?.paused === 1, generation: Number(row?.generation ?? 0) };
}

/** @typedef {Awaited<ReturnType<PauseStore["get"]>> & { cardGeneration?: number }} SweepPause */

/** @param {Port} port @returns {Omit<PauseStore, "get"> & {
 *   get(tx: import("@cairn-ink/core/ports").Tx, owner: string, namespace?: string | true): Promise<SweepPause>
 * }} */
export function createPauseStore(port) {
  return {
    get(tx, owner, namespace) {
      return port(tx, owner, { pauseLock: true }, db => {
        if (namespace === undefined) return readPause(db, owner);
        if (namespace === true) {
          const row = db.prepare(`SELECT p.paused, p.generation,
            EXISTS (SELECT 1 FROM cairn_suppression_facts WHERE owner_id = scope.owner_id
              AND json_extract(body, '$.kind') = 'text'
              AND json_type(body, '$.text.maskedSpans') = 'integer'
              AND json_extract(body, '$.text.maskedSpans') > 0) AS marked
            FROM (SELECT ? AS owner_id) scope LEFT JOIN cairn_pause p USING (owner_id)`).get(ownerKey(owner));
          return { paused: row?.paused === 1, generation: Number(row?.generation ?? 0), ownerMarked: row?.marked === 1 };
        }
        // Keep the first-card check in the sweep's existing pause statement and snapshot.
        const row = db.prepare(`SELECT p.paused, p.generation, c.generation AS card_generation
          FROM (SELECT ? AS owner_id, ? AS namespace_key) AS scope
          LEFT JOIN cairn_pause p ON p.owner_id = scope.owner_id
          LEFT JOIN cairn_document_card_generations c ON (c.owner_id, c.namespace_key) =
            (scope.owner_id, scope.namespace_key)`).get(...scopeKey({ owner, namespace }));
        return { paused: row?.paused === 1, generation: Number(row?.generation ?? 0),
          cardGeneration: Number(row?.card_generation ?? 0) };
      });
    },
    set(tx, owner, paused) {
      return port(tx, owner, { pauseLock: true, write: true }, db => {
        if (typeof paused !== "boolean") throw new CoreError("invalid_input");
        const current = readPause(db, owner);
        if (!paused && !current.paused) return current;
        const generation = pauseGenerationAfter(current.generation, paused ? "pause" : "resume");
        if (!Number.isSafeInteger(generation)) throw new CoreError("internal_error");
        db.prepare(`INSERT INTO cairn_pause (owner_id, paused, generation) VALUES (?, ?, ?)
          ON CONFLICT (owner_id) DO UPDATE SET paused = excluded.paused, generation = excluded.generation`)
          .run(owner, Number(paused), generation);
        return { paused, generation };
      });
    },
  };
}
