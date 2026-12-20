import { createHmac, randomUUID } from "node:crypto";
import { compareCanonical, CoreError, scoreBM25, termFrequencies, tokenizeT1 } from "../../core/src/index.mjs";
import { documentCardSearchText, visibleDocumentCardRows } from "../../core/src/routing/index.mjs";
import { contextDeadline, contextEpochs, namespaceCardGenerations } from "./context-read-state.mjs";
import { readMaskedProjection } from "./masked-read.mjs";
import { keepBest } from "./keep-best.mjs";
import { decodeEntry, decodeJson, LIVE_SCOPE, MEMORY_COLUMNS } from "./memory-rows.mjs";
import { exactScope } from "./placement-visibility.mjs";
import { scopeKey, sha256 } from "./storage-values.mjs";
import { scopedSuppression } from "./suppressions.mjs";

/** @import { ContextIndexObservation, ContextReadRef, ContextReadSelection, ContextReadSet, ContextReadStore,
 * ItemRef, Scope, Tx } from "@cairn-ink/core/ports" */
/** @import { Connection, Port } from "./storage-values.mjs" */
/** @import { SessionHasher } from "./suppressions.mjs" */
/** @typedef {ReturnType<typeof contextEpochs> & {hidden?: Set<string>, hiddenLength?: number, cards?: {hidden: Set<string>, hiddenLength: number}}} Epochs */
/** @typedef {{ fence: string, incarnation: string, sequence: number, base_sequence: number, checkpoint: number,
 * phase: number, last_id: string, eligible: number, total_length: number, published: 0 | 1, rebuilt: 0 | 1,
 * pendingRemovals: number }} Generation */
/** @typedef {{ ref: ItemRef, qualified: ContextReadRef,
 * length: number, frequencies: Map<string, number> }} Match */
/** @typedef {{ ref: ItemRef, qualified: ContextReadRef, score: number }} MatchResult */
/** @typedef {ReturnType<typeof import("./document-cards.mjs").createDocumentCards>["visibilityInputs"]} LoadCards */
/** @typedef {{canonicalRows: number, sidecarRows: number, textRows: number, textUnits: number,
 * transformed: number, removed: number}} Metrics */
/** @typedef {{ref: ItemRef, revision: number, text: string}} CardDocument */
/** @typedef {{ remaining: number, stopped: () => boolean }} PostingBudget */

const MAX_ROWS = 1024;
// Limit how many memory documents share a background commit.
const BACKGROUND_MEMORY_ROWS = 64;
const MAX_TEXT_UNITS = 2_000_000;
// Bound the posting work left for a foreground mixed read and its commit.
const MIXED_CARD_TEXT_UNITS = 64_000;
const CARD_POSTING_BUDGET = 4096;
const CARD_POSTING_BATCH = 256;
const CARD_STATES = ["draft", "confirmed", "cancelled", "deleted"];
// Canonical UUIDs and imported IDs cannot start with this control character.
const CHECKPOINT_PREFIX = "\x1f";

/** @returns {Metrics} */
function maintenanceMetrics() {
  return { canonicalRows: 0, sidecarRows: 0, textRows: 0, textUnits: 0, transformed: 0, removed: 0 };
}

/** @param {ContextReadSet} readSet @param {ContextReadSelection} selection */
function projectionKey({ owner, namespaces }, { types, intent }) {
  return sha256(JSON.stringify(["candidate-text-v1", "hr1-t1-v1", owner, namespaces, types, intent]));
}

/** @param {ContextReadSet} readSet @param {ContextReadSelection} selection @param {string | undefined} unicodeVersion */
function cardProjectionKey({ owner, namespaces }, { intent }, unicodeVersion) {
  return sha256(JSON.stringify(["document-card-text-v1", "hr1-t1-v1", unicodeVersion, owner, namespaces, intent]));
}

/** @param {Epochs} epochs @param {ContextReadSet} readSet @param {ContextReadSelection} selection */
function fence({ canonical, suppression }, { accessGenerations }, { types }) {
  return sha256(JSON.stringify([accessGenerations, ...(types.includes("memory") ? [canonical, suppression] : [])]));
}

/** @param {Connection} db @param {ContextReadSet} readSet @param {Epochs} epochs */
function cardFence(db, readSet, { canonical, suppression, raw }) {
  // Raw and inherited lineage can change across namespaces. Each changing card
  // operation advances both the owner revision and its namespace generation.
  const nonCardRevision = db.prepare(`SELECT COALESCE((SELECT revision FROM cairn_index_revisions WHERE owner_id = ?), 0)
    - COALESCE((SELECT SUM(generation) FROM cairn_document_card_generations WHERE owner_id = ?), 0) AS revision`)
    .get(readSet.owner, readSet.owner)?.revision;
  return sha256(JSON.stringify([readSet.accessGenerations, canonical, suppression, raw, nonCardRevision,
    namespaceCardGenerations(db, readSet)]));
}

/** @param {Connection} db @param {string} key */
function generation(db, key) {
  const row = /** @type {Omit<Generation, "pendingRemovals"> | undefined} */ (
    db.prepare("SELECT * FROM cairn_context_publications WHERE projection = ?").get(key)
  );
  if (!row) return undefined;
  const [last_id, pendingRemovals] = row.last_id.startsWith(CHECKPOINT_PREFIX)
    ? /** @type {[string, number]} */ (decodeJson(row.last_id.slice(1)))
    : [row.last_id, 0];
  return { ...row, last_id, pendingRemovals };
}

/** @param {string} id @param {number} pendingRemovals */
function lexicalCheckpoint(id, pendingRemovals) {
  return pendingRemovals ? CHECKPOINT_PREFIX + JSON.stringify([id, pendingRemovals]) : id;
}

/** @param {Connection} db @param {string} namespaceKey @param {string} id */
export function eraseContextDocuments(db, namespaceKey, id) {
  const removed = db.prepare("DELETE FROM cairn_context_documents WHERE namespace_key = ? AND id = ? RETURNING projection")
    .all(namespaceKey, id);
  // Terms cascade with the documents. Preserve only a count for the next reconciliation.
  const update = db.prepare("UPDATE cairn_context_publications SET last_id = ? WHERE projection = ?");
  for (const { projection } of removed) {
    const key = String(projection), prior = generation(db, key);
    if (!prior) throw new CoreError("storage_error");
    update.run(lexicalCheckpoint(prior.last_id, prior.pendingRemovals + 1), key);
  }
}

/** @param {Generation | undefined} prior @param {string} captured @returns {Generation} */
function startGeneration(prior, captured) {
  return prior?.fence === captured ? prior : {
    fence: captured, incarnation: prior?.incarnation ?? randomUUID(), sequence: (prior?.sequence ?? 0) + 1,
    base_sequence: prior?.published ? prior.sequence : prior?.base_sequence ?? 0,
    checkpoint: prior?.checkpoint ?? 0, phase: 0, last_id: "", eligible: 0, total_length: 0,
    published: 0, rebuilt: prior ? 0 : 1, pendingRemovals: prior?.pendingRemovals ?? 0,
  };
}

/** @param {Generation | undefined} state @param {string} captured @returns {state is Generation & { published: 1 }} */
function published(state, captured) {
  return state?.published === 1 && state.fence === captured;
}

/** @param {Generation} state */
function publicationStamp({ fence, sequence, checkpoint, incarnation }) {
  return [fence, sequence, checkpoint, incarnation];
}

/** @param {Connection} db @param {string} key @param {Generation} state */
function saveGeneration(db, key, state) {
  db.prepare(`INSERT INTO cairn_context_publications VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (projection) DO UPDATE SET fence = excluded.fence, sequence = excluded.sequence,
    base_sequence = excluded.base_sequence, checkpoint = excluded.checkpoint, phase = excluded.phase,
    last_id = excluded.last_id, eligible = excluded.eligible, total_length = excluded.total_length,
    published = excluded.published, rebuilt = excluded.rebuilt`)
    .run(key, state.fence, state.incarnation, state.sequence, state.base_sequence, state.checkpoint, state.phase,
      lexicalCheckpoint(state.last_id, state.pendingRemovals), state.eligible, state.total_length, state.published, state.rebuilt);
}

/** @param {Connection} db @param {string} key @param {Generation} state */
function documentWriter(db, key, state) {
  const insert = db.prepare("INSERT INTO cairn_context_documents VALUES (?, ?, ?, ?, ?, ?)");
  const terms = db.prepare(`INSERT INTO cairn_context_terms (projection, namespace_key, id, term, frequency)
    SELECT ?, ?, ?, key, value FROM json_each(?)`);
  const address = "projection = ? AND namespace_key = ? AND id = ?";
  const remove = db.prepare(`DELETE FROM cairn_context_documents WHERE ${address}`);
  const update = db.prepare(`UPDATE cairn_context_documents SET revision = ?, sequence = ?, token_length = ?
    WHERE ${address}`);
  /** @type {ReturnType<Connection["prepare"]> | undefined} */
  let clearTerms;

  /** @param {string} ns @param {string} id @param {PostingBudget} budget */
  function discardCard(ns, id, budget) {
    // If the fence changes mid-delete, the next generation must rebuild these
    // postings even when the canonical revision still matches the old row.
    db.prepare(`UPDATE cairn_context_documents SET revision = 0 WHERE ${address} AND revision != 0`).run(key, ns, id);
    const deleteTerms = db.prepare(`DELETE FROM cairn_context_terms WHERE ${address} AND term IN
      (SELECT term FROM cairn_context_terms WHERE ${address} LIMIT ?)`);
    while (budget.remaining > 0 && !budget.stopped()) {
      const limit = Math.min(budget.remaining, CARD_POSTING_BATCH);
      const removed = Number(deleteTerms.run(key, ns, id, key, ns, id, limit).changes);
      budget.remaining -= removed;
      if (removed < limit) return Number(remove.run(key, ns, id).changes);
    }
    return null;
  }

  return {
    /** @param {string} ns @param {string} id @param {number} revision @param {number} length @param {string} postings */
    put(ns, id, revision, length, postings) {
      // Updating metadata in place avoids the term scans of a parent-row cascade.
      const replaced = Number(update.run(revision, state.sequence, length, key, ns, id).changes);
      if (replaced) {
        if (!clearTerms) {
          // Older planners can choose the primary key on projection alone.
          // Open also accepts stores whose secondary index has been dropped.
          const byDocument = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'index'
            AND tbl_name = 'cairn_context_terms' AND name = 'cairn_context_terms_by_document'`).get();
          const index = byDocument ? " INDEXED BY cairn_context_terms_by_document" : "";
          clearTerms = db.prepare(`DELETE FROM cairn_context_terms${index} WHERE ${address}`);
        }
        clearTerms.run(key, ns, id);
      } else insert.run(key, ns, id, revision, state.sequence, length);
      terms.run(key, ns, id, postings);
      return replaced;
    },
    /** @param {string} ns @param {string} id @param {number} revision @param {number} length
     * @param {Map<string, number>} frequencies @param {(term: string) => string} termKey @param {PostingBudget} budget
     * @param {Metrics} metrics */
    putCard(ns, id, revision, length, frequencies, termKey, budget, metrics) {
      const prior = db.prepare(`SELECT revision, sequence FROM cairn_context_documents WHERE ${address}`).get(key, ns, id);
      let offset = 0;
      if (prior?.revision === -revision && prior.sequence === state.sequence) {
        offset = Number(db.prepare(`SELECT COUNT(*) AS count FROM cairn_context_terms WHERE ${address}`)
          .get(key, ns, id)?.count);
      } else {
        if (prior) {
          const removed = discardCard(ns, id, budget);
          if (removed === null) return false;
          metrics.sidecarRows += removed;
        }
        if (budget.stopped() || budget.remaining === 0) return false;
        // A staged row is never carried as a finished document.
        insert.run(key, ns, id, -revision, state.sequence, length);
      }
      const entries = frequencies.entries();
      for (let i = 0; i < offset; i++) entries.next();
      while (offset < frequencies.size && budget.remaining > 0 && !budget.stopped()) {
        const count = Math.min(frequencies.size - offset, budget.remaining, CARD_POSTING_BATCH);
        const postings = Object.fromEntries(Array.from({ length: count }, () => {
          const [term, frequency] = /** @type {[string, number]} */ (entries.next().value);
          return [termKey(term), frequency];
        }));
        if (budget.stopped()) return false;
        terms.run(key, ns, id, JSON.stringify(postings));
        offset += count;
        budget.remaining -= count;
      }
      if (offset !== frequencies.size) return false;
      db.prepare(`UPDATE cairn_context_documents SET revision = ? WHERE ${address}`).run(revision, key, ns, id);
      return true;
    },
    /** @param {number} limit @param {PostingBudget} [budget] */
    sweep(limit, budget) {
      if (budget) {
        const old = db.prepare(`SELECT namespace_key, id
          FROM cairn_context_documents WHERE projection = ? AND sequence < ? LIMIT ?`)
          .all(key, state.sequence, limit);
        let removed = 0;
        for (const row of old) {
          if (budget.stopped() || budget.remaining === 0) break;
          const result = discardCard(String(row.namespace_key), String(row.id), budget);
          if (result === null) break;
          removed += result;
        }
        return removed;
      }
      return Number(db.prepare(`DELETE FROM cairn_context_documents WHERE (projection, namespace_key, id) IN (
        SELECT projection, namespace_key, id FROM cairn_context_documents WHERE projection = ? AND sequence < ? LIMIT ?
      )`).run(key, state.sequence, limit).changes);
    },
    hasOld() {
      return Boolean(db.prepare("SELECT 1 FROM cairn_context_documents WHERE projection = ? AND sequence < ? LIMIT 1")
        .get(key, state.sequence));
    },
  };
}

/** @template {{ ref: ItemRef }} T
 * @param {LoadCards} loadCards @param {Tx} tx @param {Scope} scope @param {readonly T[]} candidates
 * @param {() => boolean} stopped @param {boolean} [forVectors] @param {boolean} [originalOnly] */
export async function visibleSqliteCardRows(loadCards, tx, scope, candidates, stopped, forVectors = false, originalOnly = false) {
  const inputs = await loadCards(tx, scope, candidates.map(({ ref }) => ref), { stopped, forVectors, originalOnly });
  const byId = new Map(candidates.map(({ ref }, i) => [ref.id, inputs[i]]));
  return visibleDocumentCardRows(candidates, ref => stopped() ? null : byId.get(ref.id) ?? null, forVectors && tx.readOnly);
}

/** @param {Port} port @param {SessionHasher} hashSession @param {string} storeKey @param {() => number} monotonicMs
 * @param {LoadCards} [loadCards] @param {string} [unicodeVersion] @param {import("./inspect.mjs").ReceiptReadSafety} [safety] */
export function createContextLexical(port, hashSession, storeKey, monotonicMs, loadCards, unicodeVersion = process.versions.unicode, safety) {
  // Keep the durable posting list independent of transient mask failures.
  // Compute the live corpus statistics and posting exclusions together, in
  // the read snapshot. A recovered source needs no index rebuild.
  /** @param {Tx} tx @param {ContextReadSet} readSet @param {ContextReadSelection} selection
   * @returns {Promise<Epochs>} */
  async function deliveryEpochs(tx, readSet, selection, stopped = () => false) {
    const epochs = await readMaskedProjection(check => port(tx, readSet.owner, {}, db => {
      const epochs = contextEpochs(db, readSet);
      if (!epochs.marked || !selection.types.includes("memory")) return epochs;
      if (!safety) throw new CoreError("index_unavailable");
      const hidden = new Set();
      let hiddenLength = 0;
      const key = projectionKey(readSet, selection);
      const ids = db.prepare(`SELECT id, token_length FROM cairn_context_documents
        WHERE projection = ? AND namespace_key = ? ORDER BY id`);
      for (const namespace of readSet.namespaces) {
        const scope = { owner: readSet.owner, namespace };
        const ns = scopeKey(scope)[1];
        const policy = scopedSuppression(db, scope, hashSession);
        for (const row of safety.deliveryRows(db, scope, policy, ids.iterate(key, ns), row => String(row.id))) {
          if (!safety.deliveryHidden(db, scope, policy, String(row.id), check)) continue;
          hidden.add(JSON.stringify([ns, row.id]));
          hiddenLength += Number(row.token_length);
        }
      }
      return { ...epochs, hidden, hiddenLength };
    }));
    if (!epochs.marked || !loadCards || !readsCards(selection)) return epochs;
    const key = cardProjectionKey(readSet, selection, unicodeVersion);
    const hidden = new Set();
    let hiddenLength = 0;
    for (const namespace of readSet.namespaces) {
      const scope = { owner: readSet.owner, namespace };
      const ns = scopeKey(scope)[1];
      let after = "";
      for (;;) {
        if (stopped()) throw new CoreError("index_unavailable");
        const page = await port(tx, readSet.owner, {}, db => db.prepare(`SELECT id, token_length
          FROM cairn_context_documents WHERE projection = ? AND namespace_key = ? AND id > ?
          ORDER BY id LIMIT ?`).all(key, ns, after, CARD_POSTING_BATCH).map(row => ({
            ref: { type: /** @type {const} */ ("card"), namespace, id: String(row.id) }, length: Number(row.token_length),
          })));
        if (!page.length) break;
        // Corpus statistics use the batch judge for one immutable scope.
        // The ranked prefix has its own delivery fence below.
        const inputs = await loadCards(tx, scope, page.map(row => row.ref), { stopped });
        const byId = new Map(page.map(({ ref }, i) => [ref.id, inputs[i]]));
        const { rows } = await visibleDocumentCardRows(page, ref => stopped() ? null : byId.get(ref.id) ?? null, tx.readOnly);
        if (stopped()) throw new CoreError("index_unavailable");
        const visible = new Set(rows.map(row => row.ref.id));
        for (const { ref, length } of page) {
          if (visible.has(ref.id)) continue;
          hidden.add(JSON.stringify([ns, ref.id]));
          hiddenLength += length;
        }
        if (page.length < CARD_POSTING_BATCH) break;
        after = page[page.length - 1].ref.id;
      }
    }
    return { ...epochs, cards: { hidden, hiddenLength } };
  }

  const secret = Buffer.from(storeKey, "hex");
  /** @param {string} term */
  const termKey = term => createHmac("sha256", secret).update("context-term-v1\0").update(term).digest("hex");

  /** @param {ContextReadSelection} selection */
  const readsCards = selection => Boolean(loadCards) && selection.types.includes("card");

  /** @param {ReturnType<typeof documentWriter>} documents @param {Generation} state @param {Metrics} metrics
   * @param {string} ns @param {string} id @param {number} revision @param {string} text */
  function indexText(documents, state, metrics, ns, id, revision, text) {
    metrics.textRows++;
    metrics.textUnits += text.length;
    const { length, frequencies } = termFrequencies(text);
    const postings = Object.fromEntries([...frequencies].map(([term, frequency]) => [termKey(term), frequency]));
    metrics.sidecarRows += documents.put(ns, id, revision, length, JSON.stringify(postings));
    metrics.transformed++;
    state.eligible++;
    state.total_length += length;
  }

  /** @param {ReturnType<typeof documentWriter>} documents @param {Generation} state @param {Metrics} metrics
   * @param {number} maxRows @param {PostingBudget} [cardBudget] */
  function sweep(documents, state, metrics, maxRows, cardBudget) {
    const budget = maxRows - metrics.canonicalRows - metrics.removed;
    const removed = documents.sweep(budget, cardBudget);
    const erased = Math.min(state.pendingRemovals, budget - removed);
    state.pendingRemovals -= erased;
    metrics.removed += removed + erased;
    metrics.sidecarRows += removed + erased;
    state.published = state.pendingRemovals || documents.hasOld() ? 0 : 1;
  }

  /** @param {Connection} db @param {ContextReadSet} readSet @param {ContextReadSelection} selection
   * @param {Epochs} epochs @param {() => boolean} stopped @param {boolean} background */
  function reconcile(db, readSet, selection, epochs, stopped, background) {
    const metrics = maintenanceMetrics();
    const key = projectionKey(readSet, selection), captured = fence(epochs, readSet, selection);
    const prior = generation(db, key);
    if (published(prior, captured) || stopped()) return { metrics, progressed: false };

    // Match the legacy generation lifecycle. A resumed scan keeps its
    // sequence. A new fence starts a generation from the last publication.
    const state = startGeneration(prior, captured);
    const { phase, last_id: lastId } = state;
    state.checkpoint++;
    saveGeneration(db, key, state);
    const documents = documentWriter(db, key, state);
    // Each namespace contributes a Memory stream and four Card state
    // streams when selected. Disabled Card streams have no rows to scan.
    const streams = readSet.namespaces.flatMap(namespace => selection.types.flatMap(type =>
      type === "card" ? CARD_STATES.map(() => null) : [{ namespace }]));
    const maxRows = background ? BACKGROUND_MEMORY_ROWS : MAX_ROWS;
    const budget = () => maxRows - metrics.canonicalRows - metrics.removed;
    const rows = db.prepare(`SELECT ${MEMORY_COLUMNS} FROM cairn_memories WHERE ${LIVE_SCOPE} AND id > ?
      ${selection.intent === "current" ? "AND historical = 0" : ""} ORDER BY id LIMIT ?`);
    while (state.phase < streams.length && budget() > 0 && !stopped()) {
      const stream = streams[state.phase];
      if (stream) {
        const scope = { owner: readSet.owner, namespace: stream.namespace };
        const coordinates = scopeKey(scope);
        const policy = scopedSuppression(db, scope, hashSession);
        const maximum = budget();
        let examined = 0, ended = true;
        for (const record of rows.iterate(...coordinates, state.last_id, maximum)) {
          examined++;
          metrics.canonicalRows++;
          if (stopped() || metrics.textUnits >= MAX_TEXT_UNITS) {
            ended = false;
            break;
          }
          const entry = decodeEntry(scope, record);
          const { id, revision, text } = entry.row;
          state.last_id = id;
          if (policy.hides(entry)) continue;
          indexText(documents, state, metrics, coordinates[1], id, revision, text);
        }
        if (!ended || examined === maximum) break;
      }
      state.phase++;
      state.last_id = "";
    }
    if (state.phase === streams.length && !stopped()) sweep(documents, state, metrics, maxRows);
    saveGeneration(db, key, state);
    const progressed = state.phase !== phase || state.last_id !== lastId || state.published === 1 || metrics.removed > 0;
    return { metrics, progressed };
  }

  /** @param {Tx} tx @param {ContextReadSet} readSet @param {ContextReadSelection} selection
   * @param {() => boolean} stopped @param {boolean} bounded @param {AbortSignal} [signal] */
  async function reconcileCards(tx, readSet, selection, stopped, bounded, signal) {
    const metrics = maintenanceMetrics();
    if (!loadCards || stopped()) return { metrics, progressed: false };
    const key = cardProjectionKey(readSet, selection, unicodeVersion);
    const textLimit = bounded ? MIXED_CARD_TEXT_UNITS : MAX_TEXT_UNITS;
    const state = await port(tx, readSet.owner, {}, db => {
      const captured = cardFence(db, readSet, contextEpochs(db, readSet)), prior = generation(db, key);
      return published(prior, captured) ? null : startGeneration(prior, captured);
    });
    if (!state) return { metrics, progressed: false };

    const { phase, last_id: lastId } = state;
    // Only the first card chunk (including postings) or empty page may overrun the slice.
    let first = true, chunkSize = 1;
    const chunkStopped = () => first ? Boolean(signal?.aborted) : stopped();
    const budget = bounded ? { remaining: CARD_POSTING_BUDGET, stopped: chunkStopped } : undefined;
    let textUnits = 0, checkpoint = false;
    /** @param {Connection} db */
    function beginCheckpoint(db) {
      if (checkpoint || !state) return;
      checkpoint = true;
      state.checkpoint++;
      saveGeneration(db, key, state);
    }

    scan: while (state.phase < readSet.namespaces.length && !chunkStopped() && textUnits < textLimit && budget?.remaining !== 0) {
      const limit = Math.min(bounded ? 8 : 32, MAX_ROWS - metrics.canonicalRows);
      if (!limit) break;
      const namespace = readSet.namespaces[state.phase], scope = { owner: readSet.owner, namespace };
      const [, ns] = scopeKey(scope);
      const { candidates, ended } = await port(tx, readSet.owner, {}, db => {
        const rows = db.prepare(`SELECT id, revision, title, body FROM cairn_document_cards
          WHERE ${exactScope} AND state = 'active' AND id > ? ORDER BY id LIMIT ?`);
        /** @type {CardDocument[]} */
        const candidates = [];
        let ended = true;
        for (const row of rows.iterate(...scopeKey(scope), state.last_id, limit)) {
          metrics.canonicalRows++;
          if (candidates.length ? stopped() : chunkStopped()) { ended = false; break; }
          const id = String(row.id);
          const text = documentCardSearchText({ title: String(row.title), body: String(row.body) });
          candidates.push({ ref: { type: "card", namespace, id }, revision: Number(row.revision), text });
          if (stopped()) { ended = false; break; }
        }
        return { candidates, ended: ended && candidates.length < limit };
      });
      // Never advance past unchecked cards. A completed chunk includes invisible rows.
      for (let offset = 0; offset < candidates.length;) {
        if (chunkStopped()) break scan;
        const chunk = candidates.slice(offset, offset + chunkSize);
        const { rows } = await visibleSqliteCardRows(loadCards, tx, scope, chunk, chunkStopped, false, true);
        if (chunkStopped()) break scan;
        const written = await port(tx, readSet.owner, { write: true }, db => {
          beginCheckpoint(db);
          const documents = documentWriter(db, key, state);
          const carry = db.prepare(`UPDATE cairn_context_documents SET sequence = ?
            WHERE projection = ? AND namespace_key = ? AND id = ? AND revision = ? RETURNING token_length`);
          for (const { ref, revision, text } of rows) {
            if (chunkStopped()) return false;
            const carried = carry.get(state.sequence, key, ns, ref.id, revision);
            if (carried) {
              metrics.sidecarRows++;
              state.eligible++;
              state.total_length += Number(carried.token_length);
            } else {
              if (budget?.remaining === 0) return false;
              if (textUnits > 0 && textUnits + text.length > textLimit) return false;
              textUnits += text.length;
              if (budget) {
                metrics.textRows++;
                metrics.textUnits += text.length;
                const { length, frequencies } = termFrequencies(text);
                if (chunkStopped() || !documents.putCard(ns, ref.id, revision, length, frequencies, termKey, budget, metrics)) return false;
                metrics.transformed++;
                state.eligible++;
                state.total_length += length;
              } else indexText(documents, state, metrics, ns, ref.id, revision, text);
            }
            state.last_id = ref.id;
          }
          state.last_id = chunk[chunk.length - 1].ref.id;
          return true;
        });
        if (!written) break scan;
        first = false;
        offset += chunk.length;
        if (!bounded) chunkSize = Math.min(32, chunkSize * 2);
      }
      if (ended) {
        first = false;
        state.phase++;
        state.last_id = "";
      } else if (candidates.length < limit) break;
    }

    first = false; // A sweep without candidates still respects the deadline.
    const scanned = state.phase === readSet.namespaces.length && !stopped();
    const cursorMoved = state.phase !== phase || state.last_id !== lastId;
    if (checkpoint || scanned || cursorMoved) {
      await port(tx, readSet.owner, { write: true }, db => {
        beginCheckpoint(db);
        if (scanned) sweep(documentWriter(db, key, state), state, metrics, MAX_ROWS, budget);
        saveGeneration(db, key, state);
      });
    }
    // Posting batches can advance a staged document before its cursor moves.
    const postingsChanged = budget !== undefined && budget.remaining < CARD_POSTING_BUDGET;
    const progressed = checkpoint && (cursorMoved || state.published === 1 || metrics.removed > 0 || postingsChanged);
    return { metrics, progressed };
  }

  /** @type {ContextReadStore["observeIndex"]} */
  async function observeIndex(tx, readSet, selection) {
    const epochs = await deliveryEpochs(tx, readSet, selection);
    return port(tx, readSet.owner, {}, db => {
      const memory = generation(db, projectionKey(readSet, selection));
      const captured = fence(epochs, readSet, selection);
      const memoryReady = published(memory, captured);
      const cards = readsCards(selection);
      const card = cards ? generation(db, cardProjectionKey(readSet, selection, unicodeVersion)) : undefined;
      const capturedCardFence = cards ? cardFence(db, readSet, epochs) : null;
      const cardReady = capturedCardFence !== null && published(card, capturedCardFence);
      const cardPending = cards && !cardReady;
      const current = memoryReady && cards ? card : memory;
      /** @type {ContextIndexObservation["maintenance"]} */
      const maintenance = { available: true, state: "rebuilding", buildState: "rebuilding", reason: null, progress: null };
      if (current) maintenance.progress = { phase: current.phase, checkpoint: current.checkpoint,
        sequence: current.sequence, baseSequence: current.base_sequence };
      if (cardPending) {
        const scanned = card && card.fence === capturedCardFence ? card.phase : 0;
        maintenance.cardPendingUnits = readSet.namespaces.length - scanned + 1;
      }
      if (!memoryReady) return { ready: false, indexState: "", byType: {}, maintenance,
        memoryReplacementInProgress: memory?.published === 0 && memory.fence === captured && memory.base_sequence > 0 };
      if (!cardPending && current) {
        maintenance.state = "ready";
        maintenance.buildState = current.rebuilt ? "rebuilt" : "ready";
        maintenance.reason = current.rebuilt ? "missing" : null;
      }
      const byType = Object.fromEntries(selection.types.filter(type => type !== "card" || !cardPending).map(type => {
        const count = type === "memory" ? memory.eligible - (epochs.hidden?.size ?? 0) : (card?.eligible ?? 0) - (epochs.cards?.hidden.size ?? 0);
        return [type, { eligible: count, indexed: count }];
      }));
      const stamp = publicationStamp(memory);
      if (epochs.hidden?.size) stamp.push(sha256(JSON.stringify([...epochs.hidden])));
      if (epochs.cards?.hidden.size) stamp.push(sha256(JSON.stringify([...epochs.cards.hidden])));
      const binding = cards ? [stamp, cardReady ? publicationStamp(card) : ["rebuilding", capturedCardFence]] : stamp;
      return { ready: true, byType, maintenance, ...(cardPending && { cardPending: true }),
        indexState: sha256(JSON.stringify(binding)) };
    });
  }

  /** @param {Connection} db @param {string} owner @param {string} key @param {Generation} current
   * @param {string[]} terms @param {number} depth @param {() => boolean} stopped @param {boolean} cards @param {Pick<Epochs, "hidden" | "hiddenLength">} [epochs] */
  function search(db, owner, key, current, terms, depth, stopped, cards, epochs) {
    const byTerm = db.prepare(`SELECT d.namespace_key, d.id, d.revision, d.token_length, frequency${cards ? ", c.body_revision" : ""}
      FROM cairn_context_terms JOIN cairn_context_documents d USING (projection, namespace_key, id)
      ${cards ? `JOIN cairn_document_cards c ON c.owner_id = ? AND c.namespace_key = d.namespace_key
        AND c.id = d.id AND c.revision = d.revision AND c.state = 'active'` : ""}
      WHERE projection = ? AND term = ?`);
    const keys = cards ? [owner, key] : [key];
    /** @type {Map<string, Match>} */
    const matches = new Map();
    /** @type {Map<string, ItemRef>} */
    const excluded = new Map();
    const df = new Map();
    for (const term of terms) {
      let count = 0;
      for (const row of byTerm.iterate(...keys, term)) {
        if (stopped()) throw new CoreError("index_unavailable");
        const address = JSON.stringify([row.namespace_key, row.id]);
        if (epochs?.hidden?.has(address)) {
          if (cards) excluded.set(address, { type: "card", namespace: decodeJson(row.namespace_key), id: String(row.id) });
          continue;
        }
        let doc = matches.get(address);
        if (!doc) {
          const namespace = /** @type {Scope["namespace"]} */ (decodeJson(row.namespace_key));
          const id = String(row.id), scope = { owner, namespace }, revision = Number(row.revision);
          const qualified = cards
            ? { type: /** @type {const} */ ("card"), scope, id, revision, bodyRevision: Number(row.body_revision) }
            : { type: /** @type {const} */ ("memory"), scope, id, revision };
          doc = { ref: { namespace, id, type: qualified.type }, qualified,
            length: Number(row.token_length), frequencies: new Map() };
          matches.set(address, doc);
        }
        doc.frequencies.set(term, Number(row.frequency));
        count++;
      }
      df.set(term, count);
    }
    /** @type {MatchResult[]} */
    const ranked = [];
    /** @typedef {{ item: MatchResult, ordinal: number }} Candidate */
    /** @type {Candidate[]} */
    const heap = [];
    let ordinal = 0;
    // Heap swaps can reorder distinct refs with identical canonical bytes.
    /** @param {Candidate} a @param {Candidate} b */
    const order = (a, b) => b.item.score - a.item.score || compareCanonical(a.item, b.item)
      || a.ordinal - b.ordinal;
    const bounded = Number.isFinite(depth);
    const stats = { N: current.eligible - (epochs?.hidden?.size ?? 0),
      totalLength: current.total_length - (epochs?.hiddenLength ?? 0), df };
    for (const doc of matches.values()) {
      if (stopped()) throw new CoreError("index_unavailable");
      const score = scoreBM25(terms, doc, stats);
      if (score === null) continue;
      const item = { ref: doc.ref, qualified: doc.qualified, score };
      if (!bounded) ranked.push(item);
      else if (depth >= 1) keepBest(heap, { item, ordinal: ordinal++ }, Math.floor(depth), order);
    }
    // The unbounded card visibility path performs its own ordering.
    if (bounded) {
      heap.sort(order);
      for (const { item } of heap) ranked.push(item);
    }
    return { ranked, matched: matches.size, excluded };
  }

  /** @type {ContextReadStore["lexical"]} */
  async function lexical(tx, readSet, selection, query, depth, options) {
    const epochs = await deliveryEpochs(tx, readSet, selection, contextDeadline(options, monotonicMs));
    const snapshot = await port(tx, readSet.owner, {}, db => {
      const stopped = contextDeadline(options, monotonicMs);
      const key = projectionKey(readSet, selection), current = generation(db, key);
      if (!published(current, fence(epochs, readSet, selection)) || options.signal?.aborted) {
        throw new CoreError("index_unavailable");
      }
      const terms = [...new Set(tokenizeT1(query))].map(termKey);
      const memory = search(db, readSet.owner, key, current, terms, depth, stopped, false, epochs);
      if (!loadCards || !readsCards(selection)) return { memory };
      const cardKey = cardProjectionKey(readSet, selection, unicodeVersion), card = generation(db, cardKey);
      if (!published(card, cardFence(db, readSet, epochs))) return { memory };
      const mixed = selection.types.includes("memory");
      const now = monotonicMs();
      const cardStopped = mixed ? contextDeadline({ ...options,
        deadlineAtMs: now + Math.min(250, ((options.deadlineAtMs ?? Infinity) - now) / 3) }, monotonicMs) : stopped;
      try {
        if (cardStopped()) throw new CoreError("index_unavailable");
        const cards = search(db, readSet.owner, cardKey, card, terms, depth, cardStopped, true, epochs.cards);
        return { memory, cards, mixed, cardStopped };
      } catch (error) {
        if (!mixed || !(error instanceof CoreError) || error.code !== "index_unavailable" || !cardStopped()) throw error;
        return { memory, cardTimedOut: true };
      }
    });
    /** @param {MatchResult[]} rows */
    const resultRows = rows => rows.map(({ qualified: ref, score }) => ({ ref, score }));
    const { memory, cards, mixed, cardStopped, cardTimedOut } = snapshot;
    const memoryRows = resultRows(memory.ranked);
    if (cardTimedOut) return { rows: memoryRows, matched: null, cardTimedOut: true };
    if (!cards || !loadCards || !cardStopped) return { rows: memoryRows, matched: memory.matched };

    const cardRows = cards.ranked;
    if (epochs.cards) {
      // Check both sides of the cutoff against individual card proofs.
      // A disagreement with the batch judge invalidates the scores as
      // well as the page. Never promote an excluded posting on a retry.
      for (const namespace of readSet.namespaces) {
        const scope = { owner: readSet.owner, namespace };
        const winners = cardRows.filter(row => row.ref.namespace === namespace);
        const excluded = [...cards.excluded.values()].filter(ref => ref.namespace === namespace);
        const candidates = [...winners, ...excluded.map(ref => ({ ref }))];
        for (let start = 0; start < candidates.length; start += CARD_POSTING_BATCH) {
          const page = candidates.slice(start, start + CARD_POSTING_BATCH);
          const { rows } = await visibleSqliteCardRows(loadCards, tx, scope, page, cardStopped);
          if (cardStopped() && mixed) return { rows: memoryRows, matched: null, cardTimedOut: true };
          if (cardStopped() || rows.length !== Math.min(page.length, Math.max(0, winners.length - start)) ||
              rows.some((row, i) => row !== page[i])) throw new CoreError("index_unavailable");
        }
      }
    }
    const ranked = [...memory.ranked, ...cardRows].sort((a, b) => b.score - a.score || compareCanonical(a, b));
    return { rows: resultRows(ranked.slice(0, depth)), matched: memory.matched + cards.matched,
      ...(mixed && cardRows.length && { memoryRows }) };
  }
  return { reconcile, reconcileCards, observeIndex, lexical };
}
