import { CoreError, tokenizeT1 } from "../../core/src/index.mjs";
import { copyReadScope, copyRefs, guardOwner, inputText, invalid, pgText } from "./memory-input.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { retainedReceipts } from "./receipt-source.mjs";
import { visibleRefs, visibleSelection } from "./memory-read.mjs";
import { memoryReceiptsSql } from "./memory-rows.mjs";
import { visibilityFactReader } from "./memory-visibility.mjs";
import { MEMORY_FILTER, memoryScopeParams } from "./retrieval-scope.mjs";
import { query, requireLiveRun, runIndexOperation, runOperation } from "./uow.mjs";

/** @import { CallOptions, ContextEvidenceRow, ContextReadSelection, ContextReadSet, ContextReadStore, Tx } from "../../core/src/ports/index.d.ts" */
/** @import { FactMatchPolicy } from "../../core/src/index.mjs" */
/** @typedef {Extract<ContextEvidenceRow, { type: "memory" }>} MemoryEvidence */

/** @typedef {import("./driver.mjs").Connection["query"]} Query */

const receiptLimit = 16;

const rankerVersion = "pgroonga-memory-v1";
const poolOverfetch = 4;
const maxPool = 256;
const admissionBatch = 128;
const scoreSql = "pgroonga_score(tableoid, ctid)";
const ownerStateSql = "SELECT index_revision::text FROM core_owner_state WHERE user_id = $1";
const readTimeoutSql = "SELECT setting::int AS timeout_ms FROM pg_settings WHERE name = 'statement_timeout'";

/** @param {Tx} tx @param {ContextReadSet} readSet @param {ContextReadSelection["types"]} types */
function guardScope(tx, readSet, types) {
  guardOwner(tx, readSet);
  if (!tx.readOnly) throw new CoreError("internal_error");
  if (readSet.namespaces.length !== 1 || readSet.namespaces[0] !== null || types.includes("card")) {
    throw new CoreError("capability_unavailable");
  }
}

/** @param {Query} query @param {string} owner */
async function ownerRevision(query, owner) {
  const { rows: [row] } = await query(ownerStateSql, [owner]);
  const revision = Number(row?.index_revision ?? "0");
  if (!Number.isSafeInteger(revision) || revision < 0) throw new CoreError("internal_error");
  return revision;
}

/**
 * Apply the remaining budget before each pool and the owner-state read.
 * Preserve any shorter host timeout. PostgreSQL restores it on rollback.
 * @template T
 * @param {Tx} tx @param {CallOptions} options @param {() => number} now
 * @param {(query: Query, run: import("./uow.mjs").Run, limitStatement: () => Promise<void>) => Promise<T>} read
 */
function readWithinDeadline(tx, { deadlineAtMs = Infinity, signal }, now, read) {
  return runIndexOperation(tx, async (query, run) => {
    function remaining() {
      if (signal?.aborted) throw new CoreError("index_unavailable");
      const ms = Math.min(30_000, Math.floor(deadlineAtMs - now() - 5));
      if (!(ms > 0)) throw new CoreError("index_unavailable");
      return ms;
    }
    const bounded = Number.isFinite(deadlineAtMs);
    /** @type {number | undefined} */
    let previousTimeout;
    /** @type {number | undefined} */
    let timeout;
    /** @type {Query} */
    const checked = async (sql, parameters) => {
      remaining();
      const result = await query(sql, parameters);
      remaining();
      return result;
    };
    async function limitStatement() {
      remaining();
      if (!bounded) return;
      if (previousTimeout === undefined) {
        const { rows: [setting] } = await checked(readTimeoutSql);
        if (!Number.isSafeInteger(setting?.timeout_ms) || setting.timeout_ms < 0) throw new CoreError("index_unavailable");
        previousTimeout = /** @type {number} */ (setting.timeout_ms);
      }
      timeout = Math.min(remaining(), previousTimeout || Infinity);
      await checked(`SET LOCAL statement_timeout = '${timeout}ms'`);
    }
    const result = await read(checked, run, limitStatement);
    remaining();
    if (previousTimeout !== undefined && timeout !== previousTimeout) {
      await checked(`SET LOCAL statement_timeout = '${previousTimeout}ms'`);
    }
    return result;
  }, signal);
}

/**
 * The host configures this port and the contextRead capability together.
 * @param {{ storeId: string, cursorKey: Uint8Array } & Pick<FactMatchPolicy, "hashSessionKey"> & { monotonicMs?: () => number } & Partial<import("./raw-visibility.mjs").RawReadOptions>} config
 * @returns {ContextReadStore}
 */
export function createPostgresContextReadStore(config) {
  const { storeId, cursorKey, hashSessionKey, monotonicMs = () => performance.now() } = config ?? {};
  if (!pgText(storeId) || !storeId || !(cursorKey instanceof Uint8Array) || cursorKey.byteLength < 32) {
    throw new CoreError("invalid_input");
  }
  const signer = config.lineageSecret === undefined ? undefined : createCaptureProofs(config.lineageSecret);
  const signingKey = new Uint8Array(cursorKey);
  const identity = () => ({ storeId, cursorKey: signingKey.slice() });

  return {
    maintenanceAvailable: false,
    async identity(tx) {
      requireLiveRun(tx);
      return identity();
    },
    async identityForFind() { return identity(); },
    async snapshotState(tx, readSet, types) {
      guardScope(tx, readSet, types);
      return [{ memory: await ownerRevision((sql, params) => query(tx, sql, params), tx.owner) }];
    },
    async observeIndex(tx, readSet, { types, intent }, options = {}) {
      guardScope(tx, readSet, types);
      return readWithinDeadline(tx, options, monotonicMs, async (query, _run, limitStatement) => {
        await limitStatement();
        const revision = await ownerRevision(query, tx.owner);
        return {
          ready: true, indexState: JSON.stringify([rankerVersion, tx.owner, readSet.namespaces, types, intent, revision]),
          byType: { memory: { eligible: null, indexed: null } },
          maintenance: { available: false, state: "ready", buildState: "ready", reason: null, progress: null },
        };
      });
    },
    async lexical(tx, readSet, { types, intent }, queryText, depth, options) {
      guardScope(tx, readSet, types);
      const scope = copyReadScope(tx.owner, readSet);
      const text = inputText(queryText);
      if (!Number.isSafeInteger(depth) || depth < 1) invalid();
      const historical = intent === "history";
      const limit = Math.min(maxPool, depth * poolOverfetch);
      return readWithinDeadline(tx, options, monotonicMs, async (query, run, limitStatement) => {
        if (!tokenizeT1(text).length) return { rows: [], matched: 0 };
        const readFact = visibilityFactReader(tx, run);
        const admitted = [];
        /** @type {{ id: string, score: number } | undefined} */
        let after;
        /** @type {string[]} */
        let firstPoolIds = [];
        for (let pool = 0; pool < 2; pool++) {
          await limitStatement();
          // Negate score so the keyset follows descending score and ascending UTF-8 ID.
          // A different scan plan can change scores between the two pools.
          const boundary = after ? `AND (-${scoreSql}, id COLLATE "C") > (-$9::float8, $10::text)
            AND id <> ALL($11::text[])` : "";
          const args = [...memoryScopeParams(scope, historical), text, limit,
            ...(after ? [after.score, after.id, firstPoolIds] : [])];
          const { rows } = await query(`SELECT id, ${scoreSql} AS score
            FROM memories WHERE ${MEMORY_FILTER} AND text &@~ pgroonga_query_escape($7)
            ${boundary} ORDER BY score DESC, id COLLATE "C" LIMIT $8`, args);
          const scores = new Map(rows.map(({ id, score }) => [id, Number(score)]));
          for (let start = 0; start < rows.length; start += admissionBatch) {
            const refs = copyRefs(rows.slice(start, start + admissionBatch).map(({ id }) =>
              ({ type: "memory", id, namespace: null })));
            const visible = await visibleRefs(query, scope, refs, historical, hashSessionKey, run.visibilityFacts, readFact);
            for (const { memory: { id, scope, revision } } of visible) {
              const score = scores.get(id);
              if (score === undefined || !Number.isFinite(score)) throw new CoreError("index_unavailable");
              admitted.push({ ref: { type: /** @type {const} */ ("memory"), id, scope, revision }, score });
            }
          }
          if (rows.length < limit) return { rows: admitted.slice(0, depth), matched: admitted.length };
          if (admitted.length >= depth) break;
          const last = rows[rows.length - 1];
          after = { id: last.id, score: Number(last.score) };
          firstPoolIds = [...scores.keys()];
        }
        return { rows: admitted.slice(0, depth), matched: null };
      });
    },
    async evidence(tx, readSet, refs, intent) {
      guardOwner(tx, readSet);
      const selection = copyReadScope(tx.owner, readSet);
      const requested = refs.map(({ type, scope, id }) => type === "memory" && scope.owner === tx.owner &&
        readSet.namespaces.includes(scope.namespace) ? { type, id, namespace: scope.namespace } : null);
      const references = copyRefs(requested.filter(ref => ref !== null));
      return runOperation(tx, async (query, run) => {
        const readFact = visibilityFactReader(tx, run);
        const { rows: visible, visibility } = await visibleSelection(query, selection, references, intent === "history", hashSessionKey, undefined, readFact);
        const memories = new Map(visible.map(({ memory }) => [memory.id, memory]));
        const receiptCounts = new Map();
        if (memories.size && visibility?.checkReceipts) {
          const { receipts } = await retainedReceipts(query, { owner: tx.owner, namespace: null }, [...memories.keys()],
            visibility, { signer, hashSessionKey, fingerprintKeys: config.fingerprintKeys });
          for (const [id, list] of receipts) receiptCounts.set(id, list.length);
        } else if (memories.size) {
          const { rows: counts } = await query(`SELECT memory_id, count(*)::text AS count
            FROM (${memoryReceiptsSql("$2::text[]", "NULL", true)}) AS deliverable
            GROUP BY memory_id`, [tx.owner, [...memories.keys()]]);
          for (const row of counts) receiptCounts.set(row.memory_id, Number(row.count));
        }
        /** @type {Map<string, MemoryEvidence>} */
        const evidence = new Map();
        for (const [id, { scope, revision, text, historical, kind, origin, confidence }] of memories) {
          const withheld = receiptCounts.get(id) ?? 0;
          evidence.set(id, {
            type: "memory", ref: { type: "memory", scope, id, revision }, text,
            metadata: { state: historical ? "historical" : "active", reviewState: "none",
              filing: { status: "unfiled" }, kind, origin, confidence },
            qualification: null, attribution: { status: "unassessed", commitment: "unknown" },
            sourceAccess: historical ? "unavailable-for-noncurrent-memory" : "available",
            receiptCoverage: { status: withheld ? "budget_exhausted" : "complete",
              included: 0, omitted: withheld > receiptLimit ? null : withheld }, receipts: [],
          });
        }
        return requested.map(ref => ref === null ? null : evidence.get(ref.id) ?? null);
      });
    },
  };
}
