import { CoreError } from "../../core/src/index.mjs";
import { pgText } from "./capture-input.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { FORGOTTEN_ELSEWHERE, FORGOTTEN_MESSAGE_IDS } from "./memory-rows.mjs";
import { markForgotten } from "./said-again.mjs";

/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { Proof, Signer } from "./capture-source.mjs" */
/** @import { Query } from "./memory-rows.mjs" */
/** @import { Repeat } from "./said-again.mjs" */
/** @typedef {{scope: Scope, client: string, sessionId: string}} Conversation */
/** @typedef {{memoryId: string} & Repeat} Mark */

// A tool that branches a conversation sends the earlier messages again, with the same IDs and the same text. The records
// of the two conversations then prove that it is the same message. The same ID with another text proves nothing.
const COPY = `copy.user_id = one.user_id AND copy.client = one.client AND copy.message_mac = one.message_mac
    AND copy.content_mac = one.content_mac AND copy.session_id <> one.session_id`;

const COPIES_OF_SOURCES = `WITH one AS (
    SELECT own.user_id, own.client, own.session_id, own.message_mac, own.content_mac, source.message_id, source.role
    FROM jsonb_to_recordset($2::jsonb) AS source(client text, session_id text, message_id text, role text, message_mac text)
    JOIN capture_raw_lineage own ON own.user_id = $1 AND own.client = source.client AND own.session_id = source.session_id
      AND own.message_mac = source.message_mac
  )
  SELECT DISTINCT one.client, copy.session_id AS "sessionId", one.message_id AS "messageId", one.role
  FROM one JOIN capture_raw_lineage copy ON ${COPY}`;

const COPIES_OF_FORGOTTEN = `WITH one AS (
    SELECT $1::text AS user_id, $2::text AS client, $3::text AS session_id, incoming.*
    FROM jsonb_to_recordset($5::jsonb) AS incoming(message_id text, message_mac text, content_mac text)
  )
  SELECT DISTINCT ON (one.message_id) one.message_id, elsewhere.memory_id
  FROM one JOIN (${FORGOTTEN_ELSEWHERE}) elsewhere ON elsewhere.message_id = one.message_id
  WHERE EXISTS (SELECT 1 FROM capture_raw_lineage copy WHERE ${COPY} AND copy.session_id = elsewhere.session_id)`;

const FORGOTTEN_MESSAGES = `SELECT here.message_id, NULL::text AS memory_id FROM (${FORGOTTEN_MESSAGE_IDS}) here
  UNION ALL
  (${COPIES_OF_FORGOTTEN})`;

/** The copies of the messages that a memory cites, in the other conversations of the same client.
 * @param {Query} query @param {Scope} scope @param {string} memoryId @param {Signer} signer @returns {Promise<Repeat[]>} */
export async function copiesOfSources(query, scope, memoryId, signer) {
  const { rows: sources } = await query(`SELECT client, session_id, message_id, role FROM core_memory_receipts
    WHERE user_id = $1 AND memory_id = $2 AND forgotten_at IS NULL`, [scope.owner, memoryId]);
  if (!sources.length) return [];
  const signed = await Promise.all(sources.map(async source => ({ ...source, message_mac: await signer.sign(source.message_id) })));
  const { rows } = await query(COPIES_OF_SOURCES, [scope.owner, JSON.stringify(signed)]);
  return rows;
}

/** Which messages of a conversation were forgotten: their own address has the mark, or they are a copy of a message that has it.
 * Each such copy still needs a mark where it is now.
 * @param {Query} query @param {Conversation} conversation @param {readonly Pick<CaptureMessage, "id" | "role">[]} batch
 * @param {readonly Proof[]} proofs @returns {Promise<{forgotten: Set<string>, unmarked: Mark[]}>} */
export async function forgottenMessages(query, { scope, client, sessionId }, batch, proofs) {
  const readable = batch.flatMap(({ id }, at) => pgText(id) ? [{ message_id: id, ...proofs[at] }] : []);
  const { rows } = await query(FORGOTTEN_MESSAGES,
    [scope.owner, client, sessionId, readable.map(row => row.message_id), JSON.stringify(readable)]);
  const roles = new Map(batch.map(({ id, role }) => [id, role]));
  const marked = new Set(rows.flatMap(({ message_id: id, memory_id: memoryId }) => memoryId === null ? [id] : []));
  const unmarked = rows.flatMap(({ message_id: messageId, memory_id: memoryId }) => marked.has(messageId) ? [] :
    [{ memoryId, client, sessionId, messageId, role: roles.get(messageId) }]);
  return { forgotten: new Set(rows.map(({ message_id: id }) => id)), unmarked };
}

/** Record that the copies were forgotten with the same memories as the messages they repeat.
 * @param {Query} query @param {string} owner @param {readonly Mark[]} copies */
export async function markCopies(query, owner, copies) {
  /** @type {Map<string, Repeat[]>} */
  const byMemory = new Map();
  for (const { memoryId, ...copy } of copies) byMemory.set(memoryId, [...byMemory.get(memoryId) ?? [], copy]);
  for (const [memoryId, repeats] of byMemory) await markForgotten(query, owner, memoryId, repeats);
}

/** @type {typeof import("./index.d.mts").withholdForgottenMessages} */
export async function withholdForgottenMessages(query, owner, { client, sessionId }, messages, lineageSecret) {
  const scope = { owner, namespace: null };
  const proofs = await createCaptureProofs(lineageSecret)({ scope, client }, messages);
  if (proofs === null) throw new CoreError("fingerprint_unavailable");
  const { forgotten, unmarked } = await forgottenMessages(query, { scope, client, sessionId }, messages, proofs);
  await markCopies(query, owner, unmarked);
  return forgotten;
}
