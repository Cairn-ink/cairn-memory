import { CoreError } from "../../core/src/index.mjs";
import { pgText } from "./capture-input.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { FORGOTTEN_ELSEWHERE, FORGOTTEN_MESSAGE_IDS } from "./memory-rows.mjs";

/** @import { CaptureMessage } from "../../core/src/ports/capture.d.ts" */
/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { Signer } from "./capture-source.mjs" */
/** @import { Query } from "./memory-rows.mjs" */
/** @import { Repeat } from "./said-again.mjs" */
/** @typedef {{scope: Scope, client: string, sessionId: string}} Conversation */
/** @typedef {readonly Pick<CaptureMessage, "id" | "role" | "content">[]} Batch */

// A tool that branches a conversation sends the earlier messages again, with the same IDs and the same text. The records
// of the two conversations then prove that it is the same message. The same ID with another text proves nothing.
const COPIES_OF_SOURCES = `WITH one AS (
    SELECT own.user_id, own.client, own.session_id, own.message_mac, own.content_mac, source.message_id, source.role
    FROM jsonb_to_recordset($2::jsonb) AS source(client text, session_id text, message_id text, role text, message_mac text)
    JOIN capture_raw_lineage own ON own.user_id = $1 AND own.client = source.client AND own.session_id = source.session_id
      AND own.message_mac = source.message_mac
  )
  SELECT DISTINCT one.client, copy.session_id AS "sessionId", one.message_id AS "messageId", one.role
  FROM one JOIN capture_raw_lineage copy ON copy.user_id = one.user_id AND copy.client = one.client
    AND copy.message_mac = one.message_mac AND copy.content_mac = one.content_mac AND copy.session_id <> one.session_id`;

// A null stands for marks of messages with these IDs in the other conversations. Only then the records are compared.
const FORGOTTEN_HERE = `${FORGOTTEN_MESSAGE_IDS}
  UNION ALL
  (SELECT NULL::text FROM (${FORGOTTEN_ELSEWHERE}) elsewhere LIMIT 1)`;

const COPIES_OF_FORGOTTEN = `SELECT DISTINCT elsewhere.memory_id, incoming.message_id, incoming.role
  FROM jsonb_to_recordset($5::jsonb) AS incoming(message_id text, role text, message_mac text, content_mac text)
  JOIN (${FORGOTTEN_ELSEWHERE}) elsewhere ON elsewhere.message_id = incoming.message_id
  WHERE EXISTS (SELECT 1 FROM capture_raw_lineage original WHERE original.user_id = $1 AND original.client = $2
    AND original.session_id = elsewhere.session_id AND original.message_mac = incoming.message_mac
    AND original.content_mac = incoming.content_mac)`;

const MARK_COPIES_OF_FORGOTTEN = `WITH copies AS MATERIALIZED (${COPIES_OF_FORGOTTEN}), marks AS (
    INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    SELECT $1, memory_id, $2, $3, message_id, role, now() FROM copies
    ON CONFLICT (user_id, memory_id, client, session_id, message_id) DO NOTHING
  )
  SELECT message_id FROM copies`;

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

/** @param {Conversation} conversation @param {Batch} batch */
const addresses = ({ scope, client, sessionId }, batch) => [scope.owner, client, sessionId, batch.map(({ id }) => id)];

/** The copies of messages that were forgotten in other conversations, with their proofs.
 * @param {Query} query @param {Conversation} conversation @param {Batch} batch @param {Signer} signer
 * @param {string} [statement] What to do with them. */
export async function forgottenElsewhere(query, conversation, batch, signer, statement = COPIES_OF_FORGOTTEN) {
  const readable = batch.filter(({ id }) => pgText(id));
  if (!readable.length) return new Map();
  const proofs = await signer(conversation, readable);
  if (proofs === null) throw new CoreError("fingerprint_unavailable");
  const { rows } = await query(statement, [...addresses(conversation, readable),
    JSON.stringify(readable.map(({ id, role }, at) => ({ message_id: id, role, ...proofs[at] })))]);
  const copies = new Set(rows.map(({ message_id: id }) => id));
  return new Map(readable.flatMap(({ id }, at) => copies.has(id) ? [[id, proofs[at]]] : []));
}

/** @param {Query} query @param {Conversation} conversation @param {Batch} batch @param {Signer} signer
 * @param {string} statement What to do with the copies. @returns {Promise<{forgotten: Set<string>, copies: Set<string>}>} */
async function findForgotten(query, conversation, batch, signer, statement) {
  const readable = batch.filter(({ id }) => pgText(id));
  if (!readable.length) return { forgotten: new Set(), copies: new Set() };
  const { rows: here } = await query(FORGOTTEN_HERE, addresses(conversation, readable));
  const forgotten = new Set(here.map(({ message_id: id }) => id));
  const others = forgotten.delete(null) ? readable.filter(({ id }) => !forgotten.has(id)) : [];
  const copies = new Set((await forgottenElsewhere(query, conversation, others, signer, statement)).keys());
  return { forgotten: new Set([...forgotten, ...copies]), copies };
}

/** The IDs of the messages that were forgotten: in this conversation, or in another one that they are a copy from.
 * @param {Query} query @param {Conversation} conversation @param {Batch} batch @param {Signer} signer */
export async function forgottenMessages(query, conversation, batch, signer) {
  return (await findForgotten(query, conversation, batch, signer, COPIES_OF_FORGOTTEN)).forgotten;
}

/** The same, and the copies are recorded as forgotten in this conversation too, with the same memories.
 * @param {Query} query @param {Conversation} conversation @param {Batch} batch @param {Signer} signer */
export async function markForgottenMessages(query, conversation, batch, signer) {
  return findForgotten(query, conversation, batch, signer, MARK_COPIES_OF_FORGOTTEN);
}

/** @type {typeof import("./index.d.mts").withholdForgottenMessages} */
export async function withholdForgottenMessages(query, owner, { client, sessionId }, messages, lineageSecret) {
  const conversation = { scope: { owner, namespace: null }, client, sessionId };
  return (await markForgottenMessages(query, conversation, messages, createCaptureProofs(lineageSecret))).forgotten;
}
