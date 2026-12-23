import { RAW_MESSAGE_MAX_UNITS } from "../../core/src/routing/card.mjs";
import { CoreError } from "../../core/src/errors.mjs";
import { compareUtf8 } from "../../core/src/utf8.mjs";
import { sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import {
  copyCorrectionMembers, correctionAddress, correctionBatch, correctionLimit, correctionSession, correctionText,
  correctionUuid, decodeCorrectionCursor, encodeCorrectionCursor, planCorrection, serializeCorrectionReceipt,
} from "../../core/src/raw-corrections/storage.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { guardOwner, namespaceKey } from "./memory-input.mjs";
import { runOperation } from "./uow.mjs";

/** @import { RawCorrectionAddress, RawCorrectionMember, RawCorrectionStore, Scope } from "../../core/src/ports/index.d.ts" */
/** @import { VersionedRawCorrectionStep } from "../../core/src/ports/raw-corrections.d.ts" */
/** @import { Connection } from "./driver.mjs" */
/** @typedef {Connection["query"]} Query */
/** @typedef {{id: string, content: string, steps: (VersionedRawCorrectionStep & {groupId: string})[],
 * applied: {text: string, hash: string} | null, applied_version: number | null,
 * original_digests: string[] | null}} RawWithCorrections */

const RAW_ADDRESS = "r.user_id = $1 AND r.client = $2 AND r.session_id = $3 AND r.message_id = $4";
const STEP_COLUMNS = `c.correction_id AS "correctionId", c.group_id AS "groupId", c.start_utf16 AS start,
  c.end_utf16 AS end, c.after_text AS after, c.created_at_ms AS "createdAtMs", c.amends, c.state, c.version`;

const HISTORY_COLUMNS = `COALESCE(history.steps, '[]'::jsonb) AS steps, history.original_digests,
    a.version AS applied_version,
    CASE WHEN a.raw_id IS NOT NULL THEN jsonb_build_object('text', a.applied_text, 'hash', a.applied_hash) END AS applied`;
const HISTORY_JOINS = `
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(to_jsonb(step) - 'raw_digest' ORDER BY step.version) AS steps,
      array_agg(DISTINCT step.raw_digest) AS original_digests
    FROM (SELECT ${STEP_COLUMNS}, c.raw_digest FROM core_raw_corrections c
      WHERE c.user_id = r.user_id AND c.raw_id = r.id) step
  ) history ON true
  LEFT JOIN core_raw_applied_text a ON a.user_id = r.user_id AND a.raw_id = r.id`;
const READ_CORRECTION_HISTORY = `
  SELECT r.id, r.content, ${HISTORY_COLUMNS}
  FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input(address, position)
  LEFT JOIN raw_messages r ON r.user_id = $1 AND r.client = input.address->>'client'
    AND r.session_id = input.address->>'sessionId' AND r.message_id = input.address->>'messageId'
  ${HISTORY_JOINS}
  ORDER BY input.position`;
const RAW_WITH_CORRECTIONS = `
  SELECT r.id, r.content, COALESCE(history.steps, '[]'::jsonb) AS steps,
    CASE WHEN a.raw_id IS NOT NULL THEN jsonb_build_object('text', a.applied_text, 'hash', a.applied_hash) END AS applied
  FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input(address, position)
  LEFT JOIN raw_messages r ON r.user_id = $1 AND r.client = input.address->>'client'
    AND r.session_id = input.address->>'sessionId' AND r.message_id = input.address->>'messageId'
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(step ORDER BY step.version) AS steps
    FROM (SELECT ${STEP_COLUMNS} FROM core_raw_corrections c
      WHERE c.user_id = $1 AND c.raw_id = r.id) step
  ) history ON true
  LEFT JOIN core_raw_applied_text a ON a.user_id = $1 AND a.raw_id = r.id
  ORDER BY input.position`;

const INSERT_CORRECTION = `
  INSERT INTO core_raw_corrections (user_id, correction_id, group_id, client, session_id, message_id,
    raw_id, raw_digest, message_mac, content_mac, start_utf16, end_utf16, after_text, created_at_ms, amends, state, version)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
  ON CONFLICT (user_id, correction_id) DO NOTHING RETURNING 1`;

const UPSERT_APPLIED = `
  INSERT INTO core_raw_applied_text (user_id, raw_id, client, session_id, message_id, applied_text, applied_hash, version)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  ON CONFLICT (user_id, raw_id) DO UPDATE SET applied_text = excluded.applied_text,
    applied_hash = excluded.applied_hash, version = excluded.version`;

/** @param {Query} query @param {Scope} scope @param {readonly RawCorrectionAddress[]} addresses
 * @returns {Promise<Omit<RawWithCorrections, "applied_version" | "original_digests">[]>} */
async function readRaw(query, scope, addresses) {
  const { rows } = await query(RAW_WITH_CORRECTIONS, [scope.owner, JSON.stringify(addresses)]);
  return rows;
}

/** @param {Query} query @param {Scope} scope @param {readonly RawCorrectionAddress[]} addresses */
export async function readPostgresCorrectionHistory(query, scope, addresses) {
  const { rows } = await query(READ_CORRECTION_HISTORY, [scope.owner, JSON.stringify(addresses)]);
  return Promise.all(rows.map((row, index) => decodePostgresCorrectionHistory(row, addresses[index])));
}

/** Whether a message was ever corrected, without a look at what was. @param {string} message The alias of its raw_messages row. */
export const everCorrected = message => `(${["core_raw_corrections", "core_raw_applied_text"].map(table =>
  `EXISTS (SELECT 1 FROM ${table} c WHERE c.user_id = ${message}.user_id AND c.raw_id = ${message}.id)`).join(" OR ")})`;

/** @param {string} selection */
export function selectPostgresCorrectionHistory(selection) {
  return `SELECT r.*, ${HISTORY_COLUMNS} FROM (${selection}) r ${HISTORY_JOINS}`;
}

/** @param {RawWithCorrections} row @param {RawCorrectionAddress} address */
export async function decodePostgresCorrectionHistory({ id, content, steps, applied, applied_version, original_digests }, address) {
  if (id === null) return null;
  const rawDigest = await sha256Hex(content);
  if (original_digests?.some(digest => digest !== rawDigest) || (applied && applied_version !== steps.length)) return null;
  return { address, rawId: id, rawDigest, version: steps.length, applied, steps };
}

/** @param {Query} query @param {string} owner @param {Iterable<string>} rawIds */
async function lockRaw(query, owner, rawIds) {
  for (const rawId of [...new Set(rawIds)].sort(compareUtf8)) {
    await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [JSON.stringify(["raw-corrections", owner, rawId])]);
  }
}

/** @param {Query} query @param {string} owner @param {readonly string[]} ids */
export async function deleteRawCorrections(query, owner, ids) {
  const counts = { corrections: 0, applied: 0 };
  for (let offset = 0; offset < ids.length; offset += 500) {
    const { rows: [removed] } = await query(`WITH corrections AS (
        DELETE FROM core_raw_corrections WHERE user_id = $1 AND raw_id = ANY($2::text[]) RETURNING 1
      ), applied AS (
        DELETE FROM core_raw_applied_text WHERE user_id = $1 AND raw_id = ANY($2::text[]) RETURNING 1
      )
      SELECT (SELECT count(*)::int FROM corrections) AS corrections,
             (SELECT count(*)::int FROM applied) AS applied`, [owner, ids.slice(offset, offset + 500)]);
    counts.corrections += removed.corrections;
    counts.applied += removed.applied;
  }
  return counts;
}

/** @param {{lineageSecret?: string}} [options] @returns {RawCorrectionStore} */
export function createPostgresRawCorrectionStore({ lineageSecret } = {}) {
  const captureProofs = lineageSecret === undefined ? null : createCaptureProofs(lineageSecret);

  return {
    async component(tx, scope, input) {
      guardOwner(tx, scope);
      const address = correctionAddress(input);
      const { owner, namespace } = scope;
      if (namespace !== null) return null;
      const { client, sessionId, messageId } = address;
      return runOperation(tx, async (query) => {
        const { rows: [row] } = await query(`SELECT r.id, r.content FROM raw_messages r WHERE ${RAW_ADDRESS}`,
          [owner, client, sessionId, messageId]);
        if (!row) return null;
        const proofs = await captureProofs?.({ scope: { owner, namespace }, client }, [{ id: messageId, content: row.content }]);
        const proof = proofs?.[0];
        const contentMac = row.content === "" ? null : proof?.content_mac ?? null;
        if (captureProofs && (!proof?.message_mac || (row.content !== "" && !contentMac))) {
          throw new CoreError("raw_lineage_unavailable");
        }
        /** @type {RawCorrectionMember} */
        const root = { address, rawId: row.id, rawDigest: await sha256Hex(row.content),
          messageMac: contentMac === null ? null : proof?.message_mac ?? null, contentMac };
        if (contentMac === null) return { root, members: [root] };
        const { rows: copies } = await query(`
          SELECT r.id, r.session_id, r.content FROM raw_messages r
          WHERE r.user_id = $1 AND r.client = $2 AND r.session_id <> $3 AND r.message_id = $4
            AND EXISTS (SELECT 1 FROM capture_raw_lineage l
              WHERE l.user_id = r.user_id AND l.client = r.client AND l.session_id = r.session_id
                AND l.message_mac = $5 AND l.content_mac = $6)
          ORDER BY r.session_id COLLATE "C"`, [owner, client, sessionId, messageId, root.messageMac, root.contentMac]);
        const members = [root];
        for (const copy of copies) {
          if (await sha256Hex(copy.content) === root.rawDigest) {
            members.push({ ...root, rawId: copy.id, address: { ...address, sessionId: copy.session_id } });
          }
        }
        return { root, members };
      });
    },

    async forAddresses(tx, scope, addresses) {
      guardOwner(tx, scope);
      const inputs = correctionBatch(addresses, 200, correctionAddress);
      if (scope.namespace !== null) return inputs.map(() => null);
      const target = { ...scope };
      return runOperation(tx, query => readPostgresCorrectionHistory(query, target, inputs));
    },

    async applied(tx, scope, rawIds) {
      guardOwner(tx, scope);
      const ids = correctionBatch(rawIds, 200, correctionText);
      if (scope.namespace !== null) return new Map();
      return runOperation(tx, async (query) => {
        const { rows } = await query(`SELECT raw_id, applied_text AS text, applied_hash AS hash, version
          FROM core_raw_applied_text WHERE user_id = $1 AND raw_id = ANY($2::text[])`, [tx.owner, ids]);
        return new Map(rows.map(({ raw_id, text, hash, version }) => [raw_id, { text, hash, version }]));
      });
    },

    async write(tx, scope, input) {
      guardOwner(tx, scope, true);
      namespaceKey(scope.namespace);
      const target = { ...scope };
      const givenGroupId = input?.groupId;
      const members = copyCorrectionMembers(input?.members);
      return runOperation(tx, async (query) => {
        const owner = target.owner;
        await lockRaw(query, owner, members.map(({ rawId }) => rawId));
        const current = await readRaw(query, target, members.map(({ address }) => address));
        for (const [index, { rawId, rawDigest, expectedVersion }] of members.entries()) {
          const raw = current[index];
          if (raw.id === null || raw.id !== rawId || raw.steps.length !== expectedVersion ||
              await sha256Hex(raw.content) !== rawDigest) return { status: "stale", index };
        }

        const groupId = correctionUuid(givenGroupId);
        if (new Set(members.map(({ rawId }) => rawId)).size !== members.length) throw new CoreError("invalid_input");
        const plans = await Promise.all(members.map((member, index) =>
          planCorrection(member, current[index].content, current[index].steps)));
        if (plans.some(({ applied }) => applied && applied.text.length > RAW_MESSAGE_MAX_UNITS)) {
          throw new CoreError("invalid_input");
        }
        if (new Set(plans.map(({ step }) => step.correctionId)).size !== plans.length) throw new CoreError("invalid_input");

        for (const { rawId, address: { client, sessionId, messageId }, rawDigest, messageMac, contentMac, step,
          version, applied } of plans) {
          const { correctionId, start, end, after, createdAtMs, amends, state } = step;
          const { rows } = await query(INSERT_CORRECTION, [owner, correctionId, groupId, client, sessionId, messageId,
            rawId, rawDigest, messageMac, contentMac, start, end, after, createdAtMs, amends, state, version]);
          if (!rows.length) throw new CoreError("invalid_input");
          if (amends !== null) {
            await query("UPDATE core_raw_corrections SET state = 'amended' WHERE user_id = $1 AND correction_id = $2",
              [owner, amends]);
          }
          if (applied) {
            await query(UPSERT_APPLIED, [owner, rawId, client, sessionId, messageId, applied.text, applied.hash, version]);
          } else {
            await query("DELETE FROM core_raw_applied_text WHERE user_id = $1 AND raw_id = $2", [owner, rawId]);
          }
        }
        return { status: "written", members: plans.map(({ rawId, version, applied }) => ({ rawId, version, applied })) };
      });
    },

    async recordReceipt(tx, scope, input) {
      guardOwner(tx, scope, true);
      namespaceKey(scope.namespace);
      const correctionId = correctionUuid(input?.correctionId);
      const saveId = correctionText(input?.saveId);
      const receipt = serializeCorrectionReceipt(input?.receipt);
      return runOperation(tx, async (query) => {
        const owner = tx.owner;
        await query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
          [JSON.stringify(["raw-correction-save", owner, saveId])]);
        const { rows: [target] } = await query(`SELECT save_id FROM core_raw_corrections
          WHERE user_id = $1 AND correction_id = $2 FOR UPDATE`, [owner, correctionId]);
        if (!target) throw new CoreError("invalid_input");
        const { rows } = await query("SELECT 1 FROM core_raw_corrections WHERE user_id = $1 AND save_id = $2", [owner, saveId]);
        if (rows.length) throw new CoreError("revision_conflict");
        if (target.save_id !== null) throw new CoreError("invalid_input");
        await query(`UPDATE core_raw_corrections SET save_id = $3, receipt = $4::jsonb
          WHERE user_id = $1 AND correction_id = $2`, [owner, correctionId, saveId, receipt]);
      });
    },

    async bySaveId(tx, scope, input) {
      guardOwner(tx, scope);
      const saveId = correctionText(input);
      if (scope.namespace !== null) return null;
      return runOperation(tx, async (query) => {
        const { rows: [row] } = await query("SELECT receipt FROM core_raw_corrections WHERE user_id = $1 AND save_id = $2",
          [tx.owner, saveId]);
        return row?.receipt ?? null;
      });
    },

    async deleteFor(tx, scope, rawIds) {
      guardOwner(tx, scope, true);
      const ids = correctionBatch(rawIds, 500, correctionText);
      if (scope.namespace !== null) return { corrections: 0, applied: 0 };
      return runOperation(tx, query => deleteRawCorrections(query, tx.owner, ids));
    },

    async countBySessions(tx, scope, sessions) {
      guardOwner(tx, scope);
      const inputs = correctionBatch(sessions, 200, correctionSession);
      if (scope.namespace !== null) return inputs.map(() => 0);
      return runOperation(tx, async (query) => {
        const { rows } = await query(`
          SELECT (SELECT count(*)::int FROM core_raw_corrections c
            WHERE c.user_id = $1 AND c.client = input.session->>'client'
              AND c.session_id = input.session->>'sessionId' AND c.state = 'active') AS count
          FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input(session, position) ORDER BY input.position`,
        [tx.owner, JSON.stringify(inputs)]);
        return rows.map(row => row.count);
      });
    },

    async exportPage(tx, scope, cursor, limit) {
      guardOwner(tx, scope);
      const start = decodeCorrectionCursor(cursor);
      const size = correctionLimit(limit, 500);
      if (scope.namespace !== null) return { items: [], cursor: null };
      return runOperation(tx, async (query) => {
        const continuation = start === null ? "" : "AND (c.version, c.correction_id) > ($3, $4)";
        const values = [tx.owner, size + 1, ...(start === null ? [] : [start.version, start.correctionId])];
        const { rows } = await query(`
          SELECT ${STEP_COLUMNS}, c.raw_id AS "rawId",
            jsonb_build_object('client', c.client, 'sessionId', c.session_id, 'messageId', c.message_id) AS address
          FROM core_raw_corrections c WHERE c.user_id = $1 ${continuation}
          ORDER BY c.version, c.correction_id LIMIT $2`, values);
        const items = rows.slice(0, size).map(row => ({ ...row, createdAtMs: Number(row.createdAtMs) }));
        return { items, cursor: rows.length > size ? encodeCorrectionCursor(items[items.length - 1]) : null };
      });
    },
  };
}
