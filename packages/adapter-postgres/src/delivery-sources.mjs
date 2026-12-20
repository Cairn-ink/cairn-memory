import { visibleRawCorrection } from "../../core/src/service/raw-correction-verdict.mjs";
import { decodeOutboxMessages } from "./capture-input.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { createMaskedFactCheck } from "./masked-judgment.mjs";
import { namespaceKey, pgText } from "./memory-input.mjs";
import { sourceAddressClientPredicates } from "./memory-rows.mjs";
import { decodePostgresCorrectionHistory, selectPostgresCorrectionHistory } from "./raw-corrections.mjs";

/** @import { StoredFact } from "../../core/src/index.mjs" */
/** @import { Scope, DocumentCardSourceMessage } from "../../core/src/ports/index.d.ts" */
/** @import { Query } from "./memory-rows.mjs" */
/** @import { MaskedTextVerdict } from "./masked-judgment.d.mts" */
/** @import { VisibilityFactsCache } from "./memory-visibility.mjs" */
/** @typedef {Partial<Pick<import("./raw-visibility.mjs").RawReadOptions, "fingerprintKeys" | "lineageSecret">>} DeliveryOptions */
/** @typedef {Pick<Awaited<ReturnType<typeof import("./memory-visibility.mjs").readVisibility>>, "sourceMasks">} Visibility */
/** @typedef {(texts: readonly string[], evidence: unknown) => Promise<MaskedTextVerdict>} Check */
/** @typedef {{memory:{id:string, scope:Scope}, hidden:boolean}} Candidate */

/** @typedef {{ remaining: number, exhausted: boolean }} ReceiptBudget */
const pageSize = 512;
const receiptOrder = 'memory_id COLLATE "C", client COLLATE "C", session_id COLLATE "C", message_id COLLATE "C"';
const clientMatches = sourceAddressClientPredicates("r.client", "a.client", "a.session_id");
const clients = clientMatches.join(" OR ");
// Separate exact and alias probes so the ordinary case can use the full
// client/session/message index. The three predicates are disjoint.
const turns = selectPostgresCorrectionHistory(clientMatches.map(match => `SELECT r.user_id, r.id, r.client, r.session_id,
    r.message_id, r.role, r.content FROM raw_messages r
    WHERE $4::text IS NULL AND r.user_id = $1 AND r.session_id = a.session_id
      AND r.message_id = a.message_id AND (${match})`).join(" UNION ALL ") + " OFFSET 0");

// Keep the receipt keyset separate from optional receipt projection. Group identical
// citations before probing the archive and fan the result back to all their owners.
const selectSources = `WITH delivery_citations AS MATERIALIZED (
    SELECT memory_id, client, session_id, message_id FROM core_memory_receipts
    WHERE user_id = $1 AND memory_id = ANY($2::text[]) AND forgotten_at IS NULL
      AND ($3::text[] IS NULL OR (${receiptOrder}) >
        ($3[1], $3[2], $3[3], $3[4]))
    ORDER BY ${receiptOrder} LIMIT $5
  ), addresses AS (
    SELECT client, session_id, message_id, array_agg(memory_id ORDER BY memory_id) AS ids
      FROM delivery_citations GROUP BY client, session_id, message_id
    UNION ALL SELECT client, session_id, message_id, ARRAY[key]
      FROM jsonb_to_recordset($6::jsonb) AS s(key text, client text, session_id text, message_id text)
  ), boundary AS (
    SELECT ARRAY[memory_id, client, session_id, message_id] AS cursor FROM delivery_citations
    ORDER BY ${receiptOrder} OFFSET $5 - 1 LIMIT 1
  )
  SELECT a.*, (SELECT cursor FROM boundary) AS cursor, archive.rows AS archive, admission.rows AS admitted,
    EXISTS (SELECT 1 FROM capture_raw_lineage r WHERE r.user_id = $1 AND (${clients})
      AND (r.session_id <> a.session_id OR archive.rows IS NULL)) AS possible_root
  FROM addresses a
  LEFT JOIN LATERAL (SELECT jsonb_agg(to_jsonb(t)) AS rows FROM (${turns}) t) archive ON true
  LEFT JOIN LATERAL (SELECT jsonb_agg(jsonb_build_array(r.client, r.raw_request, r.core_outbox_metadata)) AS rows
    FROM capture_events r WHERE r.user_id = $1 AND r.core_admitted AND r.raw_request IS NOT NULL
      AND r.core_namespace IS NOT DISTINCT FROM $7::text AND ($4::text IS NULL OR $7 IS NOT NULL) AND r.session_id = a.session_id AND (${clients})
    ) admission ON true`;

/** @param {any} row @param {string[]} texts */
async function appendHistory(row, texts) {
  if (!row.content || (row.role !== "assistant" && row.role !== "user")) return false;
  texts.push(row.content);
  if (!row.steps.length && !row.applied) return true;
  const segment = { client: row.client, sessionId: row.session_id, messageId: row.message_id,
    role: row.role, occurredAtMs: null, content: row.content,
    ref: { type: /** @type {const} */ ("raw"), namespace: null, id: row.id } };
  const history = await decodePostgresCorrectionHistory(row, segment);
  return !!await visibleRawCorrection(segment, history, async version => {
    texts.push(version.content);
    return true;
  });
}

// Lineage proofs are personal. Only a personal citation can refer to the
// same session in the same scope. Missing payloads cannot prove equality.
const linkedSessions = `SELECT p.position, p.client, p.missing, l.session_id, l.content_mac FROM jsonb_to_recordset($2::jsonb)
    AS p(position int, client text, session_id text, message_mac text, content_mac text, missing boolean)
  JOIN capture_raw_lineage l ON l.user_id = $1 AND l.client = p.client
    AND l.message_mac = p.message_mac
    AND ((p.missing AND l.session_id = p.session_id) OR (NOT p.missing
      AND ($3::boolean OR l.session_id <> p.session_id)
      AND (l.content_mac IS NULL OR l.content_mac = p.content_mac)))`;

/** @param {Query} query @param {Scope} scope @param {string[]} ids @param {Check | null} check
 * @param {DeliveryOptions & {regroup?: boolean, budget?: ReceiptBudget}} options @param {DocumentCardSourceMessage[]} [direct]
 * @param {Check | null} [personal] */
export async function sourceVerdicts(query, scope, ids, check, options, direct = [], personal = check) {
  const { owner, namespace } = scope;
  /** @type {Map<string, MaskedTextVerdict>} */
  const withheld = new Map();
  const signer = options.lineageSecret && createCaptureProofs(options.lineageSecret);
  const directRows = direct.map(({ client, sessionId, messageId }) => ({
    key: JSON.stringify([client, sessionId, messageId]), client, session_id: sessionId, message_id: messageId,
  }));
  /** @param {string[]} ids @param {MaskedTextVerdict} verdict */
  function record(ids, verdict) {
    if (verdict === "clear") return;
    for (const id of ids) if (withheld.get(id) !== "masked") withheld.set(id, verdict);
  }
  /** @param {any[]} rows @param {boolean} root */
  async function qualify(rows, root) {
    const proofs = [];
    for (const [position, row] of rows.entries()) {
      /** @type {string[]} */
      const texts = [];
      const evidence = [];
      const originals = [];
      let invalid = false;
      for (const turn of row.archive ?? []) {
        try {
          if (!await appendHistory(turn, texts)) invalid = true;
        } catch {
          invalid = true;
        }
        originals.push(turn);
        evidence.push([turn.id, turn.client, turn.steps, turn.applied]);
      }
      for (const [client, raw, metadata] of row.admitted ?? []) {
        try {
          for (const message of decodeOutboxMessages(raw, metadata)) {
            if (message.id !== row.message_id) continue;
            if (!message.content) invalid = true;
            texts.push(message.content);
            originals.push({ client, content: message.content });
            evidence.push([client, message.id, message.role]);
          }
        } catch {
          invalid = true;
        }
      }
      // Only an original at the authenticated client can establish a parent.
      // Aliases and corrected versions still participate in the veto below.
      if (root) {
        const own = originals.filter(turn => turn.client === row.client);
        const signed = signer && await signer({ scope: { owner, namespace: null }, client: row.client },
          own.map(({ content }) => ({ id: row.message_id, content })));
        if (!row.proof || !signed || !signed.some(proof => proof.content_mac === row.proof)) invalid = true;
      }
      if (invalid) {
        record(row.ids, "unavailable");
        continue;
      }
      // An unmarked project can still have a marked personal ancestor.
      // Require a provider only for the scope whose texts we are judging.
      const compare = root ? personal : check;
      if (texts.length && compare) {
        // The regroup writer must find a prepared verdict for each individual
        // receipt, even when many receipts refer to the same archived turn.
        const groups = options.regroup ? row.ids.map((/** @type {string} */ id) => [id]) : [row.ids];
        for (const group of groups) {
          const verdict = !options.fingerprintKeys ? "unavailable" : await compare(texts,
            [group, row.client, row.session_id, row.message_id, evidence, texts]);
          record(group, verdict);
        }
      }
      if (root || row.ids.every((/** @type {string} */ id) => withheld.has(id))) continue;
      if (!row.possible_root) continue;
      // A retained anchor at this exact address is evidence of a verifiable
      // turn even if both the archive and the admission payload are missing.
      if (!texts.length) originals.push({ client: row.client, content: "" });
      if (!signer) {
        record(row.ids, "unavailable");
        continue;
      }
      for (const turn of originals) {
        const signed = await signer({ scope, client: turn.client }, [{ id: row.message_id, content: turn.content }]);
        if (!signed) record(row.ids, "unavailable");
        else proofs.push({ position, missing: !texts.length, client: turn.client, session_id: row.session_id, ...signed[0] });
      }
    }
    if (!proofs.length) return;
    const { rows: ancestors } = await query(linkedSessions, [owner, JSON.stringify(proofs), namespace !== null]);
    if (!ancestors.length) return;
    const parents = ancestors.flatMap(({ position, client, session_id, missing }, index) => {
      const row = rows[position];
      if (missing) {
        record(row.ids, "unavailable");
        return [];
      }
      return [{ key: String(index), client, session_id, message_id: row.message_id }];
    });
    for (let i = 0; i < parents.length; i += pageSize) {
      const { rows: copies } = await query(selectSources, [owner, [], null, null, pageSize,
        JSON.stringify(parents.slice(i, i + pageSize)), null]);
      for (const copy of copies) {
        const parent = ancestors[Number(copy.ids[0])];
        copy.ids = rows[parent.position].ids;
        copy.proof = parent.content_mac;
      }
      await qualify(copies, true);
    }
  }
  for (let offset = 0; offset < Math.max(ids.length, directRows.length); offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    /** @type {string[] | null} */
    let cursor = null;
    do {
      const { budget } = options;
      // Include a lookahead when the remaining allowance is smaller than
      // the page. Never publish partial verdicts for a multi-receipt memory.
      const limit = budget ? Math.min(pageSize, budget.remaining + 1) : pageSize;
      const { rows } = await query(selectSources, [owner, batch, cursor, namespaceKey(namespace, true), limit,
        JSON.stringify(cursor ? [] : directRows.slice(offset, offset + 200)),
        // Capture stores the literal namespace. Only memories use the encoded namespace key.
        pgText(namespace) ? namespace : null]);
      if (budget) {
        for (const row of rows) budget.remaining -= row.ids.length;
        if (budget.remaining < 0) {
          budget.exhausted = true;
          record(ids, "unavailable");
          return withheld;
        }
      }
      await qualify(rows, false);
      cursor = rows[0]?.cursor;
    } while (cursor);
  }
  return withheld;
}

/** @param {Scope} scope @param {readonly StoredFact[]} facts @param {DeliveryOptions} options */
export function sourceCheck(scope, facts, options) {
  if (!facts.length) return;
  const compare = createMaskedFactCheck(scope, facts, () => {
    if (!options.fingerprintKeys) throw new Error("Missing owner fingerprint provider");
    return options.fingerprintKeys(scope.owner);
  }, "delivery");
  if (!compare) return;
  // Share only the pure text comparison. Each address still resolves its
  // own copies, validity, history and lineage under this snapshot.
  /** @type {Map<string, Promise<MaskedTextVerdict>>} */
  const repeated = new Map();
  return (/** @type {readonly string[]} */ texts) => {
    if (texts.length !== 1 || texts[0].length < 512) return compare(texts);
    const cached = repeated.get(texts[0]);
    if (cached) return cached;
    const result = compare(texts);
    if (repeated.size < 32) repeated.set(texts[0], result);
    return result;
  };
}

// A cache belongs to the read-only repeatable-read run. Writer operations
// always resolve again. Independently constructed providers cannot share it.
/** @type {WeakMap<VisibilityFactsCache, Map<DeliveryOptions["fingerprintKeys"], {results: Map<string, boolean>, readers: Map<string, ReturnType<typeof sourceCheck>>}>>} */
const bySnapshot = new WeakMap();

/** @template {Candidate} T @param {Query} query @param {string} owner @param {Visibility} visibility
 * @param {T[]} checked @param {DeliveryOptions & {budget?: ReceiptBudget}} options @param {VisibilityFactsCache} [snapshot] */
export async function deliveryRows(query, owner, visibility, checked, options, snapshot) {
  const masks = visibility.sourceMasks(owner);
  if (!masks?.size || !checked.length) return checked;
  let contexts = snapshot && bySnapshot.get(snapshot);
  if (!contexts && snapshot) bySnapshot.set(snapshot, contexts = new Map());
  let state = contexts?.get(options.fingerprintKeys);
  if (!state) {
    state = { results: new Map(), readers: new Map() };
    contexts?.set(options.fingerprintKeys, state);
  }
  const { results, readers } = state;
  const reader = (/** @type {Scope["namespace"]} */ namespace) => {
    const facts = masks.get(namespace);
    if (!facts?.length) return;
    const key = JSON.stringify([owner, namespace, facts.map(({ factId, incarnation }) => [factId, incarnation])]);
    if (!readers.has(key)) readers.set(key, sourceCheck({ owner, namespace }, facts, options));
    return readers.get(key);
  };
  const key = (/** @type {string} */ id) => JSON.stringify([owner, options.lineageSecret, id]);
  /** @type {Map<Scope["namespace"], T[]>} */
  const groups = new Map();
  for (const row of checked) {
    const { namespace } = row.memory.scope;
    let group = groups.get(namespace);
    if (!group) groups.set(namespace, group = []);
    group.push(row);
  }
  for (const [namespace, group] of groups) {
    const ids = [...new Set(group.flatMap(({ memory, hidden }) => hidden || results.has(key(memory.id)) ? [] : [memory.id]))];
    if (!ids.length) continue;
    const scope = { owner, namespace };
    const check = reader(namespace);
    const personal = namespace === null ? check : reader(null);
    if (!check && !personal) continue;
    const denied = await sourceVerdicts(query, scope, ids, check ?? null, options, [], personal ?? null);
    if (options.budget?.exhausted) {
      for (const row of checked) row.hidden = true;
      return checked;
    }
    for (const id of ids) results.set(key(id), denied.has(id));
  }
  for (const row of checked) if (results.get(key(row.memory.id))) row.hidden = true;
  return checked;
}
