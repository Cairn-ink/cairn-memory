import { CoreError, PRIVACY_REDACTION_VERSIONS } from "../../core/src/index.mjs";
import { encodeTextMarks, unicodeIdentity } from "./text-marks.mjs";
import { isTransportFailure } from "./errors.mjs";
import { query } from "./uow.mjs";

/** @import { Tx } from "../../core/src/index.mjs" */
/** @import { PostgresUnitOfWork, TextMarkWorkOptions, TextMarkWorkResult } from "./index.mjs" */

const PENDING = "(core_text_marks IS NULL OR jsonb_typeof(core_text_marks->'revision') IS DISTINCT FROM 'number' OR (core_text_marks->>'revision') IS DISTINCT FROM revision::text)";
const DUE = "(verified_at IS NULL OR verified_at < now() - interval '24 hours')";
const USERS = 500;
const SWEEP = 1000;
const PAUSED = "EXISTS (SELECT 1 FROM memory_pause WHERE user_id=$1 AND paused)";
const WRITE_RESERVE = 100;
const PAGE = 32;
const BYTES = 256 * 1024;

async function currentKey() {
  const unicode = await unicodeIdentity();
  const { core, v1 } = PRIVACY_REDACTION_VERSIONS;
  return unicode && JSON.stringify({ core, v1, unicode });
}

/** @param {unknown} error */
function failure(error) {
  const retryable = error instanceof CoreError && (isTransportFailure(error) ||
    ["storage_error", "commit_outcome_unknown", "lock_timeout", "statement_timeout", "storage_busy"].includes(error.code));
  const code = retryable ? "text_mark_connection" : "text_mark_invalid_data";
  return Object.assign(new Error(code), { code, retryable });
}

/** @param {PostgresUnitOfWork} uow @param {{limit:number, after?:string|null, scanLimit?:number}} options */
export async function listTextMarkWorkOwners(uow, { limit, after = null, scanLimit = USERS }) {
  if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(scanLimit) || scanLimit <= 0) throw failure(null);
  const key = await currentKey();
  if (!key) return { owners: [], next: null };
  try {
    return await uow.run("", { readOnly: true }, async tx => {
      const bound = Math.min(USERS, scanLimit);
      // OFFSET 0 keeps the existence tests correlated even on a long clean prefix.
      const { rows } = await query(tx, `WITH batch AS MATERIALIZED (
          SELECT id FROM users WHERE ($1::text IS NULL OR id > $1) ORDER BY id LIMIT $3
        ) SELECT u.id, (
          EXISTS (SELECT 1 FROM memories WHERE user_id=u.id AND ${PENDING} OFFSET 0)
          OR CASE WHEN s.user_id IS NULL THEN
            EXISTS (SELECT 1 FROM memories WHERE user_id=u.id OFFSET 0)
          ELSE s.swept_key IS DISTINCT FROM $2 OR ${DUE} END
        ) AS runnable
        FROM batch u LEFT JOIN LATERAL (
          SELECT user_id, swept_key, verified_at FROM core_text_mark_state WHERE user_id=u.id
          LIMIT 1
        ) s ON true ORDER BY u.id`, [after, key, bound]);
      const owners = [];
      for (const row of rows) {
        if (row.runnable) owners.push(String(row.id));
        if (owners.length === limit) return { owners, next: String(row.id) };
      }
      return { owners, next: rows.length === bound ? String(rows.at(-1)?.id) : null };
    });
  } catch (error) {
    throw failure(error);
  }
}

/** @param {Tx} tx @param {string} owner @param {string} token */
async function acquire(tx, owner, token) {
  const { rows: [row] } = await query(tx, `WITH leased AS (
    INSERT INTO core_text_mark_state AS s (user_id, lease_token, lease_until)
    SELECT id, $2, now() + interval '30 seconds' FROM users WHERE id=$1 AND NOT ${PAUSED}
    ON CONFLICT (user_id) DO UPDATE SET lease_token=$2, lease_until=excluded.lease_until
      WHERE s.lease_token IS NULL OR s.lease_token=$2 OR s.lease_until <= now()
    RETURNING cursor, pending_cursor, swept_key, ${DUE} AS due, lease_token
  ) SELECT ${PAUSED} AS paused, EXISTS (SELECT 1 FROM users WHERE id=$1) AS present,
    leased.* FROM (VALUES (1)) AS singleton LEFT JOIN leased ON true`, [owner, token]);
  return row;
}

/** @param {Tx} tx @param {string} owner @param {string|null} cursor
 * @param {string|null} sweep @param {number} cap */
async function page(tx, owner, cursor, sweep, cap) {
  // Limit before filtering by version. A clean boundary row carries the resume id.
  // One extra mismatch signals truncation without transferring its text.
  const rewrite = sweep ? "core_text_marks->'versions' IS DISTINCT FROM $3::jsonb" : "true";
  const { rows } = await query(tx, `WITH candidates AS (
    SELECT id, revision, text, ${rewrite} AS rewrite
    FROM memories WHERE user_id=$1 AND ($2::text IS NULL OR id > $2)
      ${sweep ? "" : "AND " + PENDING}
    ORDER BY id LIMIT ${sweep ? SWEEP : cap}
  ), numbered AS (
    SELECT *, row_number() OVER (ORDER BY id) AS examined FROM candidates
  ), sized AS (
    SELECT *, sum(octet_length(text)) FILTER (WHERE rewrite) OVER (ORDER BY id) AS bytes,
      row_number() OVER (ORDER BY id) AS position FROM numbered
    WHERE rewrite OR examined=${SWEEP} ORDER BY id LIMIT ${cap + 1}
  ), bounded AS (
    SELECT *, rewrite AND position <= ${cap} AND (position=1 OR bytes <= ${BYTES}) AS send FROM sized
  ) SELECT id, revision, rewrite, send, examined=${SWEEP} AS boundary,
      CASE WHEN send THEN text END AS text,
      CASE WHEN send THEN encode(sha256(convert_to(text, 'UTF8')), 'hex') END AS digest
    FROM bounded ORDER BY id`, sweep ? [owner, cursor, sweep] : [owner, cursor]);
  const tail = rows.at(-1);
  return { rows: rows.filter(row => row.send), boundary: tail?.boundary ? tail.id : null,
    truncated: rows.some(row => row.rewrite && !row.send) };
}

/** @param {unknown} value */
function validPosition(value) {
  return typeof value === "string" && !/[\0\p{Cs}]/u.test(value);
}

/** @param {PostgresUnitOfWork} uow @param {TextMarkWorkOptions} options @returns {Promise<TextMarkWorkResult>} */
export async function advanceTextMarkWork(uow, { owner, deadlineMs, signal }) {
  const start = performance.now();
  let cap = PAGE;
  /** @type {number[]} */
  const rowCaps = [];
  let maxWriteLockMs = 0;
  let maxFailedWriteLockMs = 0;
  const budget = () => signal?.aborted ? 0 : (deadlineMs ?? Infinity) - Date.now();
  /** @param {TextMarkWorkResult["status"]} status */
  function result(status) {
    return { status, remaining: Number(status !== "done" && status !== "noop"),
      timing: { elapsedMs: performance.now() - start, steps: rowCaps.length, rowCaps, maxWriteLockMs, maxFailedWriteLockMs } };
  }
  if (!owner || (!signal && !Number.isFinite(deadlineMs))) throw failure(null);
  const key = await currentKey();
  if (!key) return result("noop");
  const token = crypto.randomUUID();
  const lockOptions = () => ({
    pauseLock: true,
    lockTimeoutMs: Math.min(2000, Math.floor(budget() - WRITE_RESERVE)),
  });
  let held = false;
  let acquiring = false;
  let locked = 0;
  const readTimeout = () => lockOptions().lockTimeoutMs;
  /** @param {Tx} tx */
  async function budgetRead(tx) {
    const ms = Math.min(30000, Math.floor(budget()));
    if (ms <= WRITE_RESERVE) throw new CoreError("statement_timeout");
    await query(tx, `SET LOCAL statement_timeout = '${ms}ms'`);
    if (budget() <= WRITE_RESERVE) throw new CoreError("statement_timeout");
  }
  /** @returns {Promise<TextMarkWorkResult["status"]>} */
  async function work() {
    while (true) {
      const leaseOptions = lockOptions();
      if (leaseOptions.lockTimeoutMs < 1) break;
      acquiring = true;
      const state = await uow.run(owner, leaseOptions, tx => acquire(tx, owner, token));
      acquiring = false;
      if (state.paused) return "paused";
      if (!state.present) return "noop";
      if (!state.lease_token) return "busy";
      held = true;
      const lockTimeoutMs = readTimeout();
      if (lockTimeoutMs < 1) break;
      const resume = state.cursor === null ? null : JSON.parse(state.cursor);
      if (state.cursor !== null && (!Array.isArray(resume) || resume.length !== 2 ||
          !resume.every(validPosition))) throw failure(null);
      if (state.pending_cursor !== null && !validPosition(state.pending_cursor)) throw failure(null);
      const { sweep, rows, boundary, truncated } = await uow.run(owner, { readOnly: true, lockTimeoutMs }, async tx => {
        await budgetRead(tx);
        let pending = await page(tx, owner, state.pending_cursor, null, cap);
        if (!pending.rows.length && state.pending_cursor !== null) {
          await budgetRead(tx);
          pending = await page(tx, owner, null, null, cap);
        }
        if (pending.rows.length || (state.swept_key === key && !state.due)) {
          return { sweep: false, ...pending };
        }
        const cursor = resume?.[0] === key ? resume[1] : null;
        await budgetRead(tx);
        return { sweep: true, ...await page(tx, owner, cursor, key ?? null, cap) };
      });
      const changes = [];
      const until = performance.now() + 5000;
      // Start with a 5 ms floor, then reserve twice the slowest sample
      // (a conservative upper bound on the observed p95).
      let allowance = 5;
      for (const { id, revision, text, digest } of rows) {
        const before = performance.now();
        if (Math.min(budget() - WRITE_RESERVE, until - before) < allowance) break;
        if (!Number.isInteger(revision) || revision <= 0 || typeof text !== "string") throw failure(null);
        const marks = await encodeTextMarks(text, revision);
        if (!marks) return "noop";
        changes.push({ id, revision, digest, marks: JSON.parse(marks) });
        allowance = Math.max(allowance, 2 * (performance.now() - before));
      }
      if ((rows.length && !changes.length) || budget() <= WRITE_RESERVE) break;
      const payload = JSON.stringify(changes);
      const last = changes.at(-1)?.id ?? null;
      const position = truncated || changes.length < rows.length ? last : boundary;
      const next = sweep && position !== null ? JSON.stringify([key, position]) : null;
      const writeOptions = lockOptions();
      if (writeOptions.lockTimeoutMs < 1) break;
      const status = await uow.run(owner, writeOptions, async tx => {
        locked = performance.now();
        const { rows: [lease] } = await query(tx, `SELECT ${PAUSED} AS paused FROM core_text_mark_state
          WHERE user_id=$1 AND lease_token=$2 AND lease_until > clock_timestamp() FOR UPDATE`, [owner, token]);
        if (!lease || budget() <= 0) return "more";
        if (lease.paused) return "paused";
        if (changes.length) {
          await query(tx, `UPDATE memories AS m SET core_text_marks=c.marks
            FROM jsonb_to_recordset($2::jsonb) AS c(id text, revision integer, digest text, marks jsonb)
            WHERE m.user_id=$1 AND m.id=c.id AND m.revision=c.revision
              AND encode(sha256(convert_to(m.text, 'UTF8')), 'hex')=c.digest`, [owner, payload]);
        }
        const { rows: [progress] } = await query(tx, `WITH check_work AS (
          SELECT $3::text IS NULL AND $5::text IS NULL AND NOT EXISTS (
            SELECT 1 FROM memories WHERE user_id=$1 AND ${PENDING}) AS done
        ) UPDATE core_text_mark_state SET
          cursor=CASE WHEN $6 THEN $3 ELSE cursor END, pending_cursor=$5,
          swept_key=CASE WHEN NOT $6 THEN swept_key WHEN done THEN $4 END,
          verified_at=CASE WHEN $6 AND done THEN now() ELSE verified_at END,
          lease_token=CASE WHEN NOT done THEN lease_token END,
          lease_until=CASE WHEN NOT done THEN lease_until END
          FROM check_work WHERE user_id=$1 AND lease_token=$2 RETURNING done`,
        [owner, token, next, key, sweep ? null : last, sweep]);
        return progress.done ? "done" : "continue";
      });
      const hold = performance.now() - locked;
      locked = 0;
      maxWriteLockMs = Math.max(maxWriteLockMs, hold);
      rowCaps.push(cap);
      if (hold > 250) cap = Math.max(1, Math.floor(cap / 2));
      if (status === "done") held = false;
      if (status !== "continue") return status;
    }
    return "more";
  }
  /** @type {TextMarkWorkResult["status"]} */
  let status;
  try {
    status = await work();
    if (status === "paused") held = false;
  } catch (error) {
    if (locked) maxFailedWriteLockMs = performance.now() - locked;
    if (!(error instanceof CoreError)) throw failure(error);
    if (error.code === "lock_timeout") status = acquiring ? "busy" : "more";
    else if (error.code === "statement_timeout" || error.code === "storage_busy") status = "more";
    else throw failure(error);
  } finally {
    if (held) {
      try {
        await uow.run(owner, { pauseLock: true, lockTimeoutMs: 50 }, async tx => {
          await query(tx, `UPDATE core_text_mark_state SET lease_token=NULL, lease_until=NULL
            WHERE user_id=$1 AND lease_token=$2 AND NOT ${PAUSED}`, [owner, token]);
        });
      } catch {
        // The next holder can reclaim the lease after its TTL.
      }
    }
  }
  return result(status);
}
