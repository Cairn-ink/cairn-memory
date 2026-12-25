import { encodeTextMarks } from "./text-marks.mjs";
import { compareUtf8, CoreError, NEAR_DUPLICATE_DISTANCE } from "../../core/src/index.mjs";
import { pauseLockedWrite } from "./capture-lock.mjs";
import {
  copyContent, copyMerge, copyQueries, copyReceipts, copySource, guardOwner, inputText, invalid, namespaceKey, writeTime,
} from "./memory-input.mjs";
import {
  advanceIndex, attachReceipts, contentDigests, deleteActiveReceipts, readReceipts, selectMemory,
  storageHash, TEXT_HASH, timestampParts, timestampUs,
} from "./memory-rows.mjs";
import { duplicateMatches, exactCandidates } from "./memory-duplicates.mjs";
import { readVisibility, visibilityFactReader } from "./memory-visibility.mjs";
import { memoryPage } from "./memory-read.mjs";
import { eraseReceiptRaw } from "./raw-purge.mjs";
import { runOperation } from "./uow.mjs";

/** @import { FactMatchPolicy } from "../../core/src/index.mjs" */
/** @import { MemoryStore, Tx } from "../../core/src/ports/index.d.ts" */

const CONTENT_COLUMNS = "text, kind, origin, confidence, embedding, embedding_model, source_kind, source_client, source_session_id, core_digests";
const TARGET = "user_id = $1 AND core_namespace IS NOT DISTINCT FROM $2 AND id = $3";

/** @param {Awaited<ReturnType<typeof copyContent>>} content @param {number} revision @param {boolean} textMarks */
async function contentValues(content, revision, textMarks) {
  const { text, kind, origin, confidence, vector, model, source } = content;
  const digests = await contentDigests(content);
  const values = [text, kind, origin, confidence, vector, model, source.kind, source.client, source.sessionId, JSON.stringify(digests)];
  // Only the adapter-generated digests are known to be unkeyed aliases of stored text.
  if (textMarks) values.push(await encodeTextMarks(text, revision, content.digests == null ? digests : undefined));
  return values;
}

/** @param {Tx} tx @param {boolean} committed */
function readIndexRevision(tx, committed) {
  return runOperation(tx, async (query, run) => {
    // The owner lock or the read-only snapshot keeps the revision stable before the first advance.
    let value = run.indexStart;
    if (value === undefined || committed) {
      const { rows: [row] } = await query("SELECT index_revision::text FROM core_owner_state WHERE user_id = $1",
        [tx.owner]);
      value = BigInt(row?.index_revision ?? "0");
    }
    const revision = Number(value);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new CoreError("internal_error");
    return revision;
  });
}

/** `maxOwnRows`: an owner with more rows is searched for similar memories through the shared vector index.
 * @param {Pick<FactMatchPolicy, "hashSessionKey"> & Pick<import("./raw-options.d.mts").RawOptions, "purgeCards">
 *   & {textMarks?: boolean, nearDuplicate?: boolean, allowNonNullNamespace?: boolean, maxOwnRows?: number}} [options]
 * @returns {MemoryStore} */
export function createPostgresMemoryStore({ textMarks = false, nearDuplicate = true, allowNonNullNamespace = false, maxOwnRows, hashSessionKey,
  purgeCards } = {}) {
  const columns = textMarks ? CONTENT_COLUMNS + ", core_text_marks" : CONTENT_COLUMNS;
  return {
    async insert(tx, scope, row, receipts, nowMs) {
      guardOwner(tx, scope, true);
      const ns = namespaceKey(scope.namespace, allowNonNullNamespace);
      const content = copyContent(row);
      const evidence = copyReceipts(receipts);
      let updatedAtUs = writeTime(nowMs);
      const { sourceTimeMs, createdAtMs: suppliedTime } = row;
      let updatedAtMs = nowMs;
      if (sourceTimeMs !== undefined) {
        if (!Number.isSafeInteger(sourceTimeMs) || suppliedTime !== undefined) invalid();
        updatedAtMs = Math.min(Math.max(sourceTimeMs, 0), nowMs);
        updatedAtUs = writeTime(updatedAtMs);
      }
      const createdAtMs = suppliedTime === undefined ? updatedAtMs : suppliedTime;
      if (!Number.isSafeInteger(createdAtMs) || createdAtMs > nowMs) invalid();
      const created = timestampParts(createdAtMs);

      return runOperation(tx, async (query, run) => {
        const owner = tx.owner;
        const id = crypto.randomUUID();
        const valuesToWrite = await contentValues(content, 1, textMarks);
        const { rows } = await query(`INSERT INTO memories (user_id, id, core_namespace, text_hash,
          created_at, core_created_at_ms, updated_at, ${columns})
          VALUES ($1, $2, $3, $4, COALESCE(${timestampUs("$5")}, '-infinity'::timestamptz), $6,
            ${timestampUs("$7")}, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17${textMarks ? ", $18" : ""})
          ON CONFLICT (user_id, text_hash) DO NOTHING RETURNING id`,
        [owner, id, ns, storageHash(content.textHash), created.us, created.exact, updatedAtUs.toString(), ...valuesToWrite]);
        if (!rows.length) throw new CoreError("memory_conflict");
        await attachReceipts(query, owner, id, evidence);
        await advanceIndex(query, owner, run);
        return { id, revision: 1, createdAtMs, updatedAtMs, updatedAtUs };
      });
    },

    async touchDuplicate(tx, scope, id, receipts, merge, nowMs, captureTime) {
      guardOwner(tx, scope, true);
      const ns = namespaceKey(scope.namespace, allowNonNullNamespace);
      const key = inputText(id);
      const incoming = copyReceipts(receipts);
      const values = copyMerge(merge);
      const writeTimeUs = writeTime(nowMs);
      const { sourceTimeMs } = captureTime ?? {};
      if (sourceTimeMs !== undefined && !Number.isSafeInteger(sourceTimeMs)) invalid();
      const sourceKey = sourceTimeMs === undefined ? 0n : writeTime(Math.min(Math.max(sourceTimeMs, 0), nowMs));
      return runOperation(tx, async (query, run) => {
        const owner = tx.owner;
        const entry = await selectMemory(query, owner, ns, key);
        if (!entry) throw new CoreError("memory_not_found");
        const { memory } = entry;
        const us = captureTime ? (sourceKey > memory.updatedAtUs ? sourceKey : memory.updatedAtUs) : writeTimeUs;
        const { kind = memory.kind, origin = memory.origin, confidence } = values;
        const changed = !memory.historical &&
          (kind !== memory.kind || origin !== memory.origin || confidence !== memory.confidence);
        const revision = memory.revision + Number(changed);
        const updated = changed || memory.updatedAtUs !== us;
        if (updated) {
          await query(`UPDATE memories SET updated_at = ${timestampUs("$4")},
            kind = COALESCE($5, kind), origin = COALESCE($6, origin), confidence = COALESCE($7, confidence),
            revision = $8 WHERE ${TARGET}`,
          [owner, ns, key, us.toString(), changed ? kind : null, changed ? origin : null,
            changed ? confidence : null, revision]);
        }
        const attached = await attachReceipts(query, owner, key, incoming);
        if (updated || attached) await advanceIndex(query, owner, run);
        return { outcome: changed ? "changed" : "touched", revision };
      });
    },

    async readRevision(tx, scope, id) {
      guardOwner(tx, scope);
      const ns = namespaceKey(scope.namespace, true);
      const key = inputText(id);
      return runOperation(tx, async (query) => {
        const { rows: [row] } = await query(`SELECT revision, ${TEXT_HASH} AS "textHash" FROM memories WHERE ${TARGET}`,
          [tx.owner, ns, key]);
        return row ?? null;
      });
    },

    async replaceContent(tx, scope, id, expectedRevision, next, receipts, nowMs) {
      guardOwner(tx, scope, true);
      const ns = namespaceKey(scope.namespace, allowNonNullNamespace);
      const key = inputText(id);
      if (!Number.isInteger(expectedRevision)) invalid();
      const content = copyContent(next);
      const evidence = receipts === null ? null : copyReceipts(receipts);
      const us = writeTime(nowMs);
      return runOperation(tx, async (query, run) => {
        const owner = tx.owner;
        const values = [owner, ns, key];
        const entry = await selectMemory(query, owner, ns, key);
        if (!entry) throw new CoreError("memory_not_found");
        const { memory } = entry;
        if (memory.revision !== expectedRevision) throw new CoreError("revision_conflict");
        if (memory.historical) throw new CoreError("memory_historical");
        if (content.textHash === memory.textHash || content.text === memory.text) {
          return { outcome: "unchanged", revision: memory.revision };
        }
        const storedHash = storageHash(content.textHash);
        const collisions = await exactCandidates(query, owner, "id", [storedHash], key);
        if (collisions.length) throw new CoreError("memory_conflict");

        const revision = memory.revision + 1;
        const valuesToWrite = await contentValues(content, revision, textMarks);
        await query(`UPDATE memories SET text_hash = $4, revision = $5,
          updated_at = ${timestampUs("$6")}, (${columns}) = ($7, $8, $9, $10, $11, $12, $13, $14, $15, $16${textMarks ? ", $17" : ""})
          WHERE ${TARGET}`, [...values, storedHash, revision, us.toString(), ...valuesToWrite]);
        if (evidence !== null) {
          await deleteActiveReceipts(query, owner, key);
          await attachReceipts(query, owner, key, evidence);
        }
        await advanceIndex(query, owner, run);
        return { outcome: "changed", revision };
      }, true);
    },

    async indexRevision(tx) {
      return readIndexRevision(tx, false);
    },

    async committedIndexRevision(tx) {
      return readIndexRevision(tx, true);
    },

    async get(tx, scope, id) {
      guardOwner(tx, scope);
      const ns = namespaceKey(scope.namespace, true);
      const key = inputText(id);
      return runOperation(tx, async (query) => (await selectMemory(query, tx.owner, ns, key))?.memory ?? null);
    },

    receiptSourcesForForget(tx, scope, id) {
      return pauseLockedWrite(tx, () => {
        guardOwner(tx, scope, true);
        const ns = namespaceKey(scope.namespace, true);
        const key = inputText(id);
        return async query => {
          if (!await selectMemory(query, tx.owner, ns, key)) return [];
          const receipts = await readReceipts(query, tx.owner, [key]);
          return (receipts.get(key) ?? []).map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId }));
        };
      });
    },

    async erase(tx, scope, id) {
      guardOwner(tx, scope, true);
      const ns = namespaceKey(scope.namespace, allowNonNullNamespace);
      const key = inputText(id);
      return runOperation(tx, async (query, run) => {
        const owner = tx.owner;
        const deleted = await query(`DELETE FROM memories WHERE ${TARGET} RETURNING id`, [owner, ns, key]);
        if (!deleted.rows.length) return false;
        // Postgres Raw is null-namespace only.
        if (ns === null) {
          // Core forget holds the pause lock while erasing receipt Raw and scrubbing the capture ledger.
          await eraseReceiptRaw(query, run, { owner, namespace: null }, key, purgeCards);
          await query(`UPDATE core_memory_receipts SET forgotten_at = now()
            WHERE user_id = $1 AND memory_id = $2 AND forgotten_at IS NULL`, [owner, key]);
        } else {
          await deleteActiveReceipts(query, owner, key);
        }
        for (const table of ["memory_topics", "memory_placements"]) {
          await query(`DELETE FROM ${table} WHERE user_id = $1 AND memory_id = $2`, [owner, key]);
        }
        await query(`DELETE FROM memory_supersessions WHERE user_id = $1
          AND (previous_memory_id = $2 OR replacement_memory_id = $2)`, [owner, key]);
        await query(`DELETE FROM memory_conflicts WHERE user_id = $1
          AND (left_memory_id = $2 OR right_memory_id = $2)`, [owner, key]);
        await query(`UPDATE topic_title_sources SET memory_revision = 0
          WHERE user_id = $1 AND memory_id = $2 AND memory_revision <> 0`, [owner, key]);
        await advanceIndex(query, owner, run);
        return true;
      });
    },

    async findDuplicates(tx, scope, batch, match, options) {
      guardOwner(tx, scope);
      const { namespace } = scope;
      const selection = { owner: tx.owner, namespace };
      const ns = namespaceKey(namespace, true);
      const queries = copyQueries(batch);
      if (!match) invalid();
      const { nearDistance, excludeId } = match;
      const approximateNear = options?.approximateNear === true;
      if (!Number.isFinite(nearDistance) || nearDistance < 0) invalid();
      const excluded = excludeId === undefined ? undefined : inputText(excludeId);
      return runOperation(tx, async (query, run) => {
        const visibility = await readVisibility(query, tx.owner, hashSessionKey, run.visibilityFacts, visibilityFactReader(tx, run));
        const { matches, visible } = await duplicateMatches(query, selection, ns, visibility, queries, nearDuplicate, nearDistance,
          excluded, approximateNear, textMarks, maxOwnRows);
        return matches.map(group => group.filter(match => match.kind === "prior" || visible.has(match.id)));
      });
    },

    async readWritePolicy(tx, scope, batch, source, mode, editId, options) {
      guardOwner(tx, scope);
      const { namespace } = scope;
      const selection = { owner: tx.owner, namespace };
      const ns = namespaceKey(namespace, true);
      const queries = copyQueries(batch);
      const incoming = copySource(source);
      if (mode !== "hash" && mode !== "full") invalid();
      const excluded = editId === undefined ? undefined : inputText(editId);
      const approximateNear = options?.approximateNear === true;
      return runOperation(tx, async (query, run) => {
        const visibility = await readVisibility(query, tx.owner, hashSessionKey, run.visibilityFacts, visibilityFactReader(tx, run));
        const edit = excluded === undefined ? null : await selectMemory(query, tx.owner, ns, excluded);
        const sourceMemory = edit && { id: edit.memory.id, createdAtMs: edit.memory.createdAtMs };
        const blockedSession = visibility.blocksSession(selection, incoming, excluded !== undefined);
        const blockedPositions = queries.flatMap((item, i) => visibility.blocks(selection, item, mode, sourceMemory) ? [i] : []);
        const near = nearDuplicate && options?.nearDuplicate !== false;
        const { matches, visible } = await duplicateMatches(query, selection, ns, visibility, queries, near, NEAR_DUPLICATE_DISTANCE,
          excluded, approximateNear, textMarks, maxOwnRows);
        const hiddenIds = [...new Set(matches.flatMap(group => group.flatMap(match =>
          match.kind === "stored" && !visible.has(match.id) ? [match.id] : [])))].sort(compareUtf8);
        return { matches, blockedPositions, blockedSession, hiddenIds };
      });
    },

    async exportPage(tx, scope, page) {
      guardOwner(tx, scope);
      return memoryPage(tx, { owner: tx.owner, keys: [namespaceKey(scope.namespace, true)], clients: null, since: null, until: null, hasWindow: false },
        page, true, hashSessionKey, textMarks);
    },
  };
}
