import { deliveryRows, sourceCheck, sourceVerdicts } from "./delivery-sources.mjs";
import { CoreError } from "../../core/src/index.mjs";
import { createCaptureProofs } from "./capture-source.mjs";
import { copyReadScope, copyRefs, guardOwner, invalid, namespaceKey, pgText } from "./memory-input.mjs";
import { visibilityColumns, memorySourceDenied, readEntry, readReceipts, timestampUs } from "./memory-rows.mjs";
import { needsTextMarks, readVisibility, ROW_CHECKS, sharedRowReader, visibilityFactReader } from "./memory-visibility.mjs";
import { createRawAppliedRefReader, createRawRefReader } from "./raw-read.mjs";
import { decode, encode, readStateToken, validateToken } from "./read-snapshot.mjs";
import { retainedReceiptVisible, retainedReceipts } from "./receipt-source.mjs";
import { MEMORY_FILTER, memoryScopeParams } from "./retrieval-scope.mjs";
import { readSupersessionViews } from "./supersession-store.mjs";
import { runOperation } from "./uow.mjs";

/** @import { HydrateItems, ListRecent, ReadSnapshot, Receipt, ReceiptRoleStore, Tx, VisibilityFence } from "../../core/src/ports/index.d.ts" */
/** @import { FactMatchPolicy } from "../../core/src/index.mjs" */
/** @import { Query } from "./memory-rows.mjs" */
/** @import { VisibilityFactReader, VisibilityFactsCache } from "./memory-visibility.mjs" */
/** @typedef {ReturnType<typeof copyReadScope>} ReadSet */
/** @typedef {{cursor: string | null, limit: number}} Page */
/** @typedef {{id: string, updatedAtUs: bigint}} PageKey */

const PAGE_BATCH_SIZE = 128;

/** @param {string} cursor @param {string} owner @returns {PageKey} */
function pageAfter(cursor, owner) {
  const [cursorOwner, us, id, ...extra] = decode(cursor);
  if (extra.length || !pgText(cursorOwner) || typeof us !== "string" ||
      !/^(?:0|-?[1-9][0-9]{0,18})$/u.test(us) || !pgText(id) || !id) {
    throw new CoreError("invalid_cursor");
  }
  const updatedAtUs = BigInt(us);
  if (updatedAtUs < -210866803200000000n || updatedAtUs > 9223372036854775807n) throw new CoreError("invalid_cursor");
  if (cursorOwner !== owner) throw new CoreError("cursor_stale");
  return { id, updatedAtUs };
}

/** @param {Tx} tx @param {ReadSet} scope @param {Page} page @param {boolean} historical
 * @param {FactMatchPolicy["hashSessionKey"]} [hashSessionKey] @param {boolean} [textMarks]
 * @param {import("./delivery-sources.mjs").DeliveryOptions} [delivery] */
export function memoryPage(tx, scope, page, historical, hashSessionKey, textMarks = false, delivery = {}) {
  if (!page || typeof page !== "object") invalid();
  const { cursor, limit } = page;
  if (!Number.isSafeInteger(limit) || limit < 1) invalid();
  const start = cursor === null ? null : pageAfter(cursor, scope.owner);

  return runOperation(tx, async (query, run) => {
    let after = start;
    const items = [];
    const visibility = await readVisibility(query, scope.owner, hashSessionKey, run.visibilityFacts, sharedRowReader(tx, run), ROW_CHECKS);
    const columns = visibilityColumns(textMarks && needsTextMarks(visibility.selectedFacts(
      scope.keys.map(key => key === null ? null : JSON.parse(key)))));
    while (items.length <= limit) {
      const batchSize = Math.min(PAGE_BATCH_SIZE, Math.max(16, limit - items.length + 1));
      const { rows } = await query(`SELECT ${columns} FROM memories WHERE ${MEMORY_FILTER}
        AND ($7::bigint IS NULL OR (updated_at, id COLLATE "C") < (${timestampUs("$7")}, $8::text COLLATE "C"))
        ORDER BY updated_at DESC, id COLLATE "C" DESC LIMIT $9`,
      [...memoryScopeParams(scope, historical), after?.updatedAtUs.toString() ?? null, after?.id ?? null, batchSize]);
      const entries = rows.map(row => readEntry(row, scope.owner));
      const checked = await deliveryRows(query, scope.owner, visibility, await visibility.check(entries), delivery, run.visibilityFacts);
      for (const { memory, hidden } of checked) {
        if (hidden) continue;
        items.push(memory);
        if (items.length > limit) break;
      }
      if (rows.length < batchSize) break;
      after = entries.at(-1)?.memory ?? null;
    }
    const hasMore = items.length > limit;
    if (hasMore) items.pop();
    const last = items.at(-1);
    return { items, nextCursor: hasMore && last ? encode([scope.owner, last.updatedAtUs.toString(), last.id]) : null };
  });
}

/** @param {Query} query @param {ReadSet} scope @param {ReturnType<typeof copyRefs>} refs
 * @param {boolean} historical @param {FactMatchPolicy["hashSessionKey"]} hashSessionKey
 * @param {VisibilityFactsCache} [cache] @param {VisibilityFactReader} [readFact] @param {boolean} [textMarks]
 * @param {import("./delivery-sources.mjs").DeliveryOptions} [delivery] @param {VisibilityFactsCache} [snapshot]
 * @param {typeof ROW_CHECKS} [mode] Without readFact: decode facts for row checks only (see readVisibility). */
export async function visibleSelection(query, scope, refs, historical, hashSessionKey, cache, readFact, textMarks = false, delivery, snapshot = cache, mode) {
  const keys = new Set(scope.keys);
  const selected = refs.filter(({ ref, key }) => ref.type === "memory" && keys.has(key));
  if (!selected.length) return { rows: [], visibility: undefined };
  // Preserve the original query order when the schema option is off.
  const load = () => readVisibility(query, scope.owner, hashSessionKey, cache, readFact, mode);
  const policy = textMarks ? await load() : undefined;
  const columns = visibilityColumns(!!policy && needsTextMarks(policy.selectedFacts(
    [...new Set(selected.map(({ ref }) => ref.namespace))])));
  const { rows } = await query(`SELECT ${columns} FROM memories WHERE ${MEMORY_FILTER} AND id = ANY($7::text[])`,
    [...memoryScopeParams(scope, historical), [...new Set(selected.map(({ ref }) => ref.id))]]);
  const visibility = policy ?? await load();
  const checked = await visibility.check(rows.map(row => readEntry(row, scope.owner)));
  if (delivery) await deliveryRows(query, scope.owner, visibility, checked, delivery, snapshot);
  const byId = new Map(checked.map(entry => [entry.memory.id, entry]));
  return { visibility, rows: selected.flatMap(({ ref }) => {
    const entry = byId.get(ref.id);
    return entry && !entry.hidden && entry.memory.scope.namespace === ref.namespace
      ? [{ ref, memory: entry.memory }]
      : [];
  }) };
}

/** @param {Parameters<typeof visibleSelection>} args */
export async function visibleRefs(...args) {
  return (await visibleSelection(...args)).rows;
}

/** @param {readonly Receipt[]} receipts */
function sourceDates(receipts) {
  let firstMs = null;
  let lastMs = null;
  for (const { occurredAtMs } of receipts) {
    if (occurredAtMs === null) continue;
    firstMs = firstMs === null ? occurredAtMs : Math.min(firstMs, occurredAtMs);
    lastMs = lastMs === null ? occurredAtMs : Math.max(lastMs, occurredAtMs);
  }
  return { firstMs, lastMs };
}

/** @param {Pick<FactMatchPolicy, "hashSessionKey"> & Pick<import("./raw-visibility.mjs").RawReadOptions, "fingerprintKeys"> & {textMarks?: boolean, allowNonNullNamespace?: boolean} |
 *   (import("./raw-visibility.mjs").RawReadOptions & {textMarks?: boolean, allowNonNullNamespace?: boolean})} [options]
 * @returns {{ durableSourceDenials: true, recent: ListRecent, snapshot: ReadSnapshot, hydrate: HydrateItems, fence: VisibilityFence, receiptRoles: ReceiptRoleStore }} */
export function createPostgresMemoryReads(options = {}) {
  const visibleRawRows = "lineageSecret" in options ? createRawRefReader(options) : undefined;
  const receiptProofs = "lineageSecret" in options ? createCaptureProofs(options.lineageSecret) : undefined;
  const fingerprintKeys = "lineageSecret" in options ? options.fingerprintKeys : undefined;
  const delivery = options;
  const visibleAppliedRows = "lineageSecret" in options ? createRawAppliedRefReader(options) : undefined;
  // Raw delivery accepts mixed scopes and returns only personal raw refs.
  const { hashSessionKey, textMarks = false, allowNonNullNamespace = visibleRawRows !== undefined } = options;

  /** @param {ReturnType<typeof copyRefs>} references */
  const rawIds = references => references.flatMap(({ ref }) =>
    ref.type === "raw" && ref.namespace === null ? [ref.id] : []);

  /** @param {Tx} tx @param {import("../../core/src/ports/index.d.ts").RetrievalScope} scope @param {readonly import("../../core/src/ports/index.d.ts").ItemRef[]} refs
   * @param {boolean} includeTime */
  async function readStatements(tx, scope, refs, includeTime) {
    guardOwner(tx, scope);
    const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
    const references = copyRefs(refs);
    const positions = new Map(references.map(({ ref }, position) => [ref, position]));
    /** @param {Receipt} receipt */
    const time = ({ occurredAtMs }) => occurredAtMs !== null && Number.isFinite(occurredAtMs) ? occurredAtMs : -Infinity;
    return runOperation(tx, async (query, run) => {
      const readFact = visibilityFactReader(tx, run, ROW_CHECKS);
      const rows = await visibleRefs(query, selection, references, false, hashSessionKey, undefined, readFact, textMarks);
      const receipts = await readReceipts(query, tx.owner, [...new Set(rows.map(({ memory }) => memory.id))], undefined, true);
      const seen = new Set();
      /** @type {Map<number, { roles: Receipt["role"][]; latestAtMs: number | null }>} */
      const result = new Map();
      for (const { ref, memory } of rows) {
        const position = positions.get(ref);
        if (position === undefined || seen.has(memory.id)) continue;
        seen.add(memory.id);
        const roles = new Set();
        let latestAtMs = -Infinity;
        const ordered = receipts.get(memory.id) ?? [];
        // Stable sort preserves address order for ties. Only visible receipts set the cutoff.
        ordered.sort((a, b) => time(b) - time(a));
        for (const receipt of ordered) {
          const at = time(receipt);
          if (at <= latestAtMs) {
            if (roles.size === 2) break;
            if (roles.has(receipt.role)) continue;
          }
          if (await retainedReceiptVisible(query, memory.scope, receipt, receiptProofs, hashSessionKey, readFact, fingerprintKeys)) {
            roles.add(receipt.role);
            latestAtMs = Math.max(latestAtMs, at);
          }
        }
        result.set(position, { roles: [...roles], latestAtMs: includeTime && latestAtMs !== -Infinity ? latestAtMs : null });
      }
      return result;
    });
  }

  /** @type {ReadSnapshot["stateToken"]} */
  async function memoryStateToken(tx, scope) {
    guardOwner(tx, scope);
    const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
    return runOperation(tx, async query => {
      // The owner revision also advances for Raw writes. Use only the rows
      // and suppression facts that can affect memory ranking or delivery.
      const { rows: [row] } = await query(`WITH selected AS MATERIALIZED (
        SELECT id, xmin::text AS version, ${memorySourceDenied("m")} AS source_denied
        FROM memories m WHERE ${MEMORY_FILTER}
      ), versions AS (
        SELECT jsonb_build_array('memory', id, version, source_denied) AS row FROM selected
        UNION ALL
        SELECT jsonb_build_array('receipt', r.memory_id, r.client, r.session_id, r.message_id, r.xmin::text)
          FROM core_memory_receipts r JOIN selected m ON m.id = r.memory_id WHERE r.user_id = $1
        UNION ALL
        SELECT jsonb_build_array('fact', fact_id, xmin::text) FROM core_suppression_facts
          WHERE user_id = $1 AND kind <> 'rawSpan'
          AND array_position($2::text[], body ->> 'namespace') IS NOT NULL
        UNION ALL
        SELECT jsonb_build_array('legacy', id, xmin::text) FROM suppressions
          WHERE user_id = $1 AND array_position($2::text[], NULL::text) IS NOT NULL
      )
      SELECT encode(sha256(convert_to(COALESCE(string_agg(row::text, E'\\n' ORDER BY row), ''), 'UTF8')), 'hex') AS token
      FROM versions`, memoryScopeParams(selection, false));
      return row.token;
    });
  }

  return {
    durableSourceDenials: true,
    recent: {
      async recent(tx, scope, page) {
        guardOwner(tx, scope);
        return memoryPage(tx, copyReadScope(tx.owner, scope, allowNonNullNamespace), page, false, hashSessionKey, textMarks, delivery);
      },
    },
    snapshot: {
      findMemory: {
        stateToken: memoryStateToken,
        async assertUnchanged(tx, scope, token) {
          if (await memoryStateToken(tx, scope) !== token) throw new CoreError("cursor_stale");
        },
      },
      async stateToken(tx, scope) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        return runOperation(tx, (query, run) => readStateToken(query, selection, run));
      },
      async assertUnchanged(tx, scope, token) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        validateToken(token, allowNonNullNamespace);
        if (await runOperation(tx, (query, run) => readStateToken(query, selection, run)) !== token) throw new CoreError("cursor_stale");
      },
    },
    receiptRoles: {
      async roles(tx, scope, refs) {
        const statements = await readStatements(tx, scope, refs, false);
        return new Map([...statements].map(([position, { roles }]) => [position, roles]));
      },
      statements(tx, scope, refs) {
        return readStatements(tx, scope, refs, true);
      },
    },
    hydrate: {
      async hydrate(tx, scope, refs, intent, options) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        const references = copyRefs(refs);
        const deliverReceipts = options?.receipts !== false;
        if (intent !== "recall" && intent !== "read" && intent !== "export") invalid();
        return runOperation(tx, async (query, run) => {
          const { rows, visibility } = await visibleSelection(query, selection, references, intent !== "recall", hashSessionKey, run.visibilityFacts, sharedRowReader(tx, run), textMarks, delivery, run.visibilityFacts, ROW_CHECKS);
          const receipts = new Map();
          if (visibility && deliverReceipts) for (const namespace of new Set(rows.map(({ memory }) => memory.scope.namespace))) {
            const ids = rows.filter(({ memory }) => memory.scope.namespace === namespace).map(({ memory }) => memory.id);
            const batch = await retainedReceipts(query, { owner: tx.owner, namespace }, ids, visibility,
              { signer: receiptProofs, hashSessionKey, fingerprintKeys });
            for (const [id, sources] of batch.receipts) receipts.set(id, sources);
          }
          if (intent === "read") {
            const historical = rows.map(({ memory }) => memory).filter(memory => memory.historical);
            for (const namespace of new Set(historical.map(memory => memory.scope.namespace))) {
              const memories = historical.filter(memory => memory.scope.namespace === namespace);
              const views = await readSupersessionViews(query, tx.owner, namespaceKey(namespace, allowNonNullNamespace),
                memories.map(memory => memory.id), hashSessionKey, delivery);
              for (const memory of memories) {
                if (views.get(memory.id)?.supersededBy === null) {
                  memory.supersession = "superseded (replacement no longer available)";
                }
              }
            }
          }
          return rows.map(item => {
            const sources = receipts.get(item.memory.id) ?? [];
            return { ...structuredClone(item), receipts: structuredClone(sources), sourceDates: sourceDates(sources) };
          });
        });
      },
    },
    fence: {
      async visibleSources(tx, scope, sources) {
        guardOwner(tx, scope);
        const { owner, namespace } = scope;
        namespaceKey(namespace, allowNonNullNamespace);
        const direct = sources.map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId }));
        return runOperation(tx, async query => {
          const facts = (await readVisibility(query, owner, hashSessionKey)).sourceMasks(owner);
          const local = sourceCheck(scope, facts?.get(namespace) ?? [], delivery);
          const personal = namespace === null ? local : sourceCheck({ owner, namespace: null }, facts?.get(null) ?? [], delivery);
          if (!local && !personal) return direct.map(() => true);
          const denied = await sourceVerdicts(query, scope, [], local ?? null, delivery, direct, personal ?? null);
          return direct.map(({ client, sessionId, messageId }) => !denied.has(JSON.stringify([client, sessionId, messageId])));
        });
      },
      async allowsMemoryWrite(tx, scope, id, includeHistorical = false) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, { namespaces: [scope.namespace] }, allowNonNullNamespace);
        const refs = copyRefs([{ type: "memory", namespace: scope.namespace, id }]);
        return runOperation(tx, async (query, run) =>
          (await visibleRefs(query, selection, refs, includeHistorical, hashSessionKey, undefined, visibilityFactReader(tx, run, ROW_CHECKS), textMarks)).length > 0);
      },
      ...(visibleAppliedRows && {
        async readVisibleRawApplied(tx, scope, refs, corrections) {
          guardOwner(tx, scope);
          const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
          return runOperation(tx, query => visibleAppliedRows(query, selection, refs, corrections));
        },
      }),
      async assertVisible(tx, scope, refs, intent) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        const references = copyRefs(refs);
        if (intent !== undefined && intent !== "read") invalid();
        return runOperation(tx, async (query, run) => {
          const memories = await visibleRefs(query, selection, references, intent === "read", hashSessionKey,
            undefined, visibilityFactReader(tx, run, ROW_CHECKS), textMarks, delivery, run.visibilityFacts);
          if (!visibleRawRows) return memories.map(({ ref }) => ref);
          const raw = await visibleRawRows(query, selection, rawIds(references));
          const visibleMemoryRefs = new Set(memories.map(({ ref }) => ref));
          return references.flatMap(({ ref }) => visibleMemoryRefs.has(ref) ||
            (ref.type === "raw" && ref.namespace === null && raw.has(ref.id)) ? [ref] : []);
        });
      },
      async readVisibleRaw(tx, scope, refs, matchesVersion) {
        guardOwner(tx, scope);
        const selection = copyReadScope(tx.owner, scope, allowNonNullNamespace);
        const ids = rawIds(copyRefs(refs));
        if (!visibleRawRows) return [];
        return runOperation(tx, async query => {
          const rows = await visibleRawRows(query, selection, ids, matchesVersion);
          return [...rows.values()];
        });
      },
    },
  };
}
