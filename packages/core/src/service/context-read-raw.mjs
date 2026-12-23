import { CoreError } from "../errors.mjs";
import { createBM25, scoreBM25 } from "../retrieval/bm25.mjs";
import { termFrequencies, tokenizeT1 } from "../retrieval/tokenize.mjs";
import { compareUtf8 } from "../utf8.mjs";
import { COMPACT_MEMORY_REPRESENTATION, CONTEXT_HORIZON, namespaceSlot } from "./context-read-input.mjs";
import { fitCardAmendments } from "./context-read-pack.mjs";
import { canReplaceCitedMemory, cardHits, citesMemory, compareDates, FRAMING, isDateTime, minute, sourceDate, turnKey,
  wireItem } from "./context-read-projection.mjs";

/** @import { CallOptions, ContextAssemblyRawExcerpt, ContextAssemblyRepresentation, ContextRawCoverage,
  ContextRawReadStore, ContextRawTurn, ContextReadSet, UnitOfWork } from "../ports/index.d.ts" */
/** @import { PackDiagnostics, PackOptions, Projection, meter } from "./context-read-pack.mjs" */
/** @import { PreparedItem } from "./context-read-projection.mjs" */
/** @typedef {{ turns: readonly ContextRawTurn[], coverage: ContextRawCoverage }} Channel */
/** @typedef {ContextAssemblyRawExcerpt & { start: number, end: number, body: string }} RawExcerpt */
/** @typedef {{key: string, session: string, rank: number, wire: RawExcerpt}} Excerpt */
/** @typedef {{members: PreparedItem[], evidence: Excerpt[], turns: string[]}} Group */

const deadline = new Error("raw assembly deadline");

/** @param {ContextRawReadStore | undefined} store @param {UnitOfWork} uow @param {ContextReadSet} readSet
 * @param {string} query @param {boolean} lexicalOnly @param {CallOptions} options @param {() => number} now
 * @param {number} end @param {number} [readStarted] @returns {Promise<Channel>} */
export async function readRawChannel(store, uow, readSet, query, lexicalOnly, options, now, end, readStarted) {
  if (!store) return { turns: [], coverage: "unavailable" };
  // Legacy context-read-three-layer.mjs:21–102. Scope, cap and timeout apply
  // to the qualified search and preparation together.
  const started = readStarted ?? now();
  const cutoff = Math.min(end - 50, started + (end - started) * 0.4);
  /** @type {Channel} */
  const partial = { turns: [], coverage: "partial" };
  if (cutoff <= started || options.signal?.aborted) return partial;
  const remaining = cutoff - now();
  if (readStarted !== undefined && remaining <= 0) return partial;
  const timeout = AbortSignal.timeout(Math.max(1, Math.ceil(remaining)));
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let onAbort = () => {};
  try {
    const search = uow.run(readSet.owner, { readOnly: true }, async tx => {
      if (signal.aborted) return partial;
      const result = await store.search(tx, readSet, query, { limit: CONTEXT_HORIZON, lexicalOnly, deadlineAtMs: cutoff, signal });
      if (now() >= cutoff || signal.aborted) return partial;
      if (result.coverage !== "included" && result.coverage !== "partial") {
        return { turns: [], coverage: result.coverage };
      }
      const keys = new Set();
      const turns = result.turns.slice(0, CONTEXT_HORIZON).filter(turn => {
        const key = turnKey(turn);
        if (namespaceSlot(readSet, turn.scope) < 0 || keys.has(key) || !turn.ranges.length) return false;
        keys.add(key);
        return true;
      });
      const coverage = turns.length < result.turns.length && result.coverage === "included" ? "partial" : result.coverage;
      return { turns: structuredClone(turns), coverage };
    });
    return await Promise.race([search, new Promise(resolve => {
      onAbort = () => resolve(partial);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } catch {
    return now() >= cutoff || signal.aborted ? partial : { turns: [], coverage: "unavailable" };
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** @param {Set<string>} a @param {Set<string>} b */
function overlap(a, b) {
  let common = 0;
  for (const term of a) if (b.has(term)) common++;
  return common / (a.size + b.size - common || 1);
}

/** The longest span from `start` within 1,600 units and 200 tokens, scored by the query terms in it.
 * @param {string} text @param {number} start @param {Set<string>} terms @param {(text: string) => number} count
 * @param {() => void} check @param {number} [last] an earlier end */
function measuredSpan(text, start, terms, count, check, last) {
  if (/[\uDC00-\uDFFF]/u.test(text[start] ?? "")) start++;
  let end = Math.min(text.length, last ?? start + 1600);
  if (/[\uD800-\uDBFF]/u.test(text[end - 1] ?? "")) end--;
  if (count(text.slice(start, end)) > 200) {
    const offsets = [start];
    let offset = start;
    for (const character of text.slice(start, end)) {
      offset += character.length;
      offsets.push(offset);
    }
    let lo = 0, hi = offsets.length - 1;
    while (lo < hi) {
      check();
      const middle = Math.ceil((lo + hi) / 2);
      if (count(text.slice(start, offsets[middle])) <= 200) lo = middle;
      else hi = middle - 1;
    }
    end = offsets[lo];
  }
  if (end <= start) return;
  const body = text.slice(start, end), matched = tokenizeT1(body).filter(term => terms.has(term));
  return { start, end, body, score: new Set(matched).size * 10000 + matched.length };
}

// Each start costs up to twelve token counts. A long message that repeats a word of the question has hundreds of them.
const MANY_STARTS = 32;
const COUNTS_PER_START = 12;

/** @param {string} text @param {Set<string>} terms @param {(text: string) => number} count @param {() => void} check */
function querySpan(text, terms, count, check) {
  // Legacy context-read-three-layer.mjs:120–158. Probe exact UTF-16 slices
  // near lexical hits and avoid splitting surrogate pairs at either edge.
  const starts = new Set([0]);
  // The first counts alone. The search goes on from there, so it reads more than this.
  let toRead = Math.min(1600, text.length);
  for (const hit of text.matchAll(/\p{Script=Han}|[\p{L}\p{N}]+/gu)) {
    check();
    const probe = /\p{Script=Han}/u.test(hit[0]) ? text.slice(hit.index, hit.index + 4) : hit[0];
    if (tokenizeT1(probe).some(term => terms.has(term))) {
      for (const start of [Math.max(0, hit.index - 160), hit.index]) {
        if (!starts.has(start)) toRead += Math.min(1600, text.length - start);
        starts.add(start);
      }
      if (toRead > 2 * text.length + 200_000) break;
    }
  }
  // The quick choice reads the whole message, a short one twice, and measures one window. The rest is optional.
  if (starts.size > MANY_STARTS && toRead >= 2 * text.length + 1600 * (COUNTS_PER_START + 1)) {
    return quickSpan(text, terms, count, check, toRead);
  }
  let best;
  for (const start of starts) {
    check();
    const span = measuredSpan(text, start, terms, count, check);
    if (span && (!best || span.score > best.score || (span.score === best.score && span.start < best.start))) best = span;
  }
  return best;
}

const INDEXED_RUNS = /(?:(?=[\p{L}\p{N}])\p{Script=Han})+|(?:(?!\p{Script=Han})[\p{L}\p{N}])+/gu;

/** Where in the text each unit of its normalized lowercase form comes from, as start and end. Only marks, Korean letters
 * and one vowel of Kirat Rai join what is before them. A Korean word is always one term, so it is one place.
 * @param {string} text */
function sourcePlaces(text) {
  /** @type {[number, number][]} */
  const places = [];
  for (const { 0: piece, index } of text.matchAll(/\p{Script=Hangul}[\p{Script=Hangul}\p{M}]*|[^\p{M}\u{16D67}][\p{M}\u{16D67}]*|[\p{M}\u{16D67}]+/gu)) {
    for (let i = piece.normalize("NFKC").toLowerCase().length; i > 0; i--) places.push([index, index + piece.length]);
  }
  return places;
}

/** Every place of a query term in the text, in order, by the rules of `tokenizeT1`, which reads the normalized text.
 * @param {string} text @param {Set<string>} terms */
function termHits(text, terms) {
  /** @type {{ at: number, end: number, term: string }[]} */
  const hits = [];
  // A Greek sigma has another lowercase form at the end of a word, so the text is lowercased as a whole.
  const lower = text.normalize("NFKC").toLowerCase();
  let read = 0;
  // A space, a control or a punctuation mark never normalizes to a letter, so what is between them normalizes alone.
  for (const { 0: part, index } of text.matchAll(/[\p{L}\p{N}\p{M}\p{S}]+|[^\p{L}\p{N}\p{M}\p{S}]+/gu)) {
    const normal = part.normalize("NFKC"), { length } = normal.toLowerCase();
    const value = lower.slice(read, read += length);
    const places = normal === part && length === part.length ? undefined : sourcePlaces(part);
    const add = (/** @type {number} */ from, /** @type {string} */ term) => {
      if (!terms.has(term)) return;
      const to = from + term.length;
      hits.push({ at: index + (places ? places[from][0] : from), end: index + (places ? places[to - 1][1] : to), term });
    };
    for (const { 0: run, index: from } of value.matchAll(INDEXED_RUNS)) {
      if (!/^\p{Script=Han}/u.test(run)) { add(from, run); continue; }
      // A Han run has one term for each pair of neighbors, and a single character is its own term.
      const characters = [...run];
      let at = from;
      for (let i = 0; i < Math.max(1, characters.length - 1); i++) {
        add(at, characters[i] + (characters[i + 1] ?? ""));
        at += characters[i].length;
      }
    }
  }
  return hits;
}

const TOKEN_STEP = 50;
// Each step is counted on its own, so an estimate can be a little too high.
const LIKELY_FITS = 204;
const MAY_FIT = 250;
const MEASURED_WINDOWS = 4;
const TRIES_FOR_ANOTHER_WORD = 32;
/** @type {Set<string>} */
const NO_TERMS = new Set();

/** The same order of choice as `querySpan`: the most query terms, then the most matches, then the earliest start.
 * `querySpan` counts tokens about twelve times for each match, which takes seconds for a question in Chinese or for long
 * messages. Here the text near the matches is counted once, in short steps, to compare the windows. A few are measured.
 * @param {string} text @param {Set<string>} terms @param {(text: string) => number} count @param {() => void} check
 * @param {number} room how many characters may be counted, so that no message costs more than with `querySpan` */
function quickSpan(text, terms, count, check, room) {
  const hits = termHits(text, terms);
  /** @type {ReturnType<typeof measuredSpan>} */
  let best;
  const score = () => best?.score ?? 0;
  // An estimate can promise a few matches in a hundred too many.
  const goal = () => score() + Math.floor(score() % 10000 * 0.03);
  /** Keep a window that fits if it holds more than the best one. @param {number} start @param {number} end */
  function take(start, end) {
    const held = hits.filter(hit => hit.at >= start && hit.end <= end);
    const score = new Set(held.map(({ term }) => term)).size * 10000 + held.length;
    if (!best || score > best.score || (score === best.score && start < best.start)) best = { start, end, body: text.slice(start, end), score };
  }
  /** @param {string} body */
  function paid(body) {
    check();
    room -= body.length;
    return count(body);
  }
  if (text.length <= 1600 && paid(text) <= 200) {
    take(0, text.length);
    return best;
  }
  /** @type {number[]} */
  const edges = [];
  /** @type {number[]} */
  const density = [];
  /** A step ends before a space or a mark if one is near. A tokenizer starts a new token there anyway.
   * @param {number} i */
  function edge(i) {
    if (edges[i] === undefined) {
      let at = i * TOKEN_STEP;
      if (/[\uDC00-\uDFFF]/u.test(text[at] ?? "")) at++;
      const ahead = i ? text.slice(at, at + 16).search(/[^\p{L}\p{N}\p{M}]/u) : 0;
      edges[i] = Math.min(text.length, at + Math.max(0, ahead));
    }
    return edges[i];
  }
  /** @param {number} from @param {number} to at most the length of the text */
  function estimate(from, to) {
    let tokens = 0, i = Math.floor(from / TOKEN_STEP);
    if (edge(i) > from) i--;
    for (; edge(i) < to; i++) {
      const at = edge(i), end = edge(i + 1);
      density[i] ??= paid(text.slice(at, end)) / (end - at);
      tokens += density[i] * (Math.min(to, end) - Math.max(from, at));
    }
    return tokens;
  }
  /** The matches in a window from each start, as far as the next one is wanted.
   * @param {readonly number[]} starts @param {(start: number, end: number, words: number) => boolean} wanted */
  function slide(starts, wanted) {
    /** @type {Map<string, number>} */
    const inside = new Map();
    let first = 0, next = 0;
    return starts.map(start => {
      check();
      for (; first < next && hits[first].at < start; first++) {
        const { term } = hits[first], left = /** @type {number} */ (inside.get(term)) - 1;
        if (left) inside.set(term, left);
        else inside.delete(term);
      }
      if (first === next) while (next < hits.length && hits[next].at < start) first = ++next;
      for (; next < hits.length && hits[next].end - start <= 1600 && wanted(start, hits[next].end, inside.size); next++) {
        inside.set(hits[next].term, (inside.get(hits[next].term) ?? 0) + 1);
      }
      return { start, end: next > first ? hits[next - 1].end : start, words: inside.size, score: inside.size * 10000 + next - first };
    });
  }
  /** The longest window from here. Its end is looked for up to where the estimate says that nothing more fits.
   * @param {number} start */
  function measure(start) {
    const last = Math.min(text.length, start + 1600);
    let end = start;
    do end = Math.min(last, end + TOKEN_STEP); while (end < last && estimate(start, end) <= MAY_FIT);
    if (best && room < COUNTS_PER_START * (end - start)) return;
    const span = measuredSpan(text, start, NO_TERMS, paid, check, end);
    if (span) take(span.start, span.end);
  }
  const fits = (/** @type {number} */ start, /** @type {number} */ end) => estimate(start, end) <= LIKELY_FITS;
  // From its first match on, a window holds as many as from any place before it. Only places where `querySpan` measures
  // too are used, so each window costs no more than there. It does not see Chinese that follows other letters directly.
  const unseen = new Set();
  for (const { 0: run, index } of text.matchAll(/(?!\p{Script=Han})[\p{L}\p{N}]+/gu)) {
    if (/\p{Script=Han}/u.test(run)) for (let i = index; i < index + run.length; i++) unseen.add(i);
  }
  const places = [...new Set(hits.map(({ at }) => at))].filter(at => !unseen.has(at));
  const promising = slide(places, fits).sort((a, b) => b.score - a.score || a.start - b.start).slice(0, MEASURED_WINDOWS);
  for (const window of promising) if (window.score > goal()) measure(window.start);
  if (!best) measure(0);
  // The estimate can be wrong where dense text meets plain text. So look for a short window with one more word.
  const words = new Set(hits.map(({ term }) => term)).size;
  const tooLong = new Set();
  for (let tries = TRIES_FOR_ANOTHER_WORD; tries > 0;) {
    const more = Math.floor(score() / 10000) + 1;
    if (more > words) break;
    /** @type {Map<number, number>} */
    const shortest = new Map();
    for (const window of slide(places, (_start, _end, words) => words < more)) {
      if (window.words === more) shortest.set(window.end, window.start);
    }
    const found = [...shortest].map(([end, start]) => ({ start, end, tokens: estimate(start, end) }))
      .filter(({ tokens }) => tokens <= MAY_FIT).sort((a, b) => a.tokens - b.tokens || a.start - b.start)
      .find(({ start, end }) => {
        const body = text.slice(start, end);
        if (!tries || room < body.length || tooLong.has(body)) return false;
        tries--;
        if (paid(body) <= 200) return true;
        tooLong.add(body);
        return false;
      });
    if (!found) break;
    take(found.start, found.end);
    measure(found.start);
  }
  // The same matches with some of the text before them.
  let tries = MEASURED_WINDOWS;
  const starts = [...new Set([0, ...places.flatMap(at => [Math.max(0, at - 160), at])])].sort((a, b) => a - b);
  for (const window of slide(starts, fits)) {
    if (!tries || window.start >= (best?.start ?? 0)) break;
    if (window.score < goal()) continue;
    tries--;
    measure(window.start);
  }
  return best;
}

/** @param {ContextRawTurn} turn @param {number} i @param {ContextReadSet} readSet @param {Set<string>} terms
 * @param {ContextAssemblyRepresentation} representation @param {(text: string) => number} count @param {() => void} check
 * @returns {Excerpt | null} */
function excerptFor(turn, i, readSet, terms, representation, count, check) {
  /** @type {{ start: number, text: string }[]} */
  const ranges = [];
  for (const range of turn.ranges) {
    const previous = ranges.at(-1);
    // Coalesce only adjacent authorized ranges, preserving gaps.
    if (previous && previous.start + previous.text.length === range.start) previous.text += range.text;
    else ranges.push({ ...range });
  }
  const spans = ranges.flatMap(({ start, text }) => {
    const span = querySpan(text, terms, count, check);
    return span ? [{ ...span, start: start + span.start, end: start + span.end }] : [];
  });
  const span = spans.sort((a, b) => b.score - a.score || a.start - b.start)[0];
  if (!span) return null;
  const { scope, conversationId, messageId, role, occurredAtMs } = turn;
  return { key: turnKey(turn), session: JSON.stringify([scope.namespace, conversationId]), rank: i + 1,
    wire: { ref: { ns: namespaceSlot(readSet, scope), type: "raw", conversationId, messageId }, role,
      ...(isDateTime(occurredAtMs) && { occurredAt: new Date(occurredAtMs).toISOString(),
        ...(representation === "representation-v2-dated" && { date: minute(occurredAtMs) }) }),
      start: span.start, end: span.end, body: span.body } };
}

/** @param {readonly PreparedItem[]} items @param {Excerpt[]} excerpts @param {boolean} rankWhole */
function groupContext(items, excerpts, rankWhole) {
  /** @type {Group[]} */
  const groups = [];
  // Legacy context-read-three-layer.mjs:228–246. Only shared qualified
  // receipt lineage may merge two Memories or attach a Raw excerpt.
  for (const item of items) {
    const linked = rankWhole ? [] : groups.filter(group => item.turnIds.some(turn => group.turns.includes(turn)));
    const group = linked[0] ?? { members: [], turns: [], evidence: [] };
    if (!linked.length) groups.push(group);
    group.members.push(item);
    for (const other of linked.slice(1)) {
      group.members.push(...other.members);
      groups.splice(groups.indexOf(other), 1);
    }
    group.turns = [...new Set(group.members.flatMap(member => member.turnIds))];
  }
  /** @type {Map<string, Group>} */
  const owners = new Map();
  for (const group of groups) for (const turn of group.turns) {
    if (!owners.has(turn)) owners.set(turn, group);
  }
  for (const excerpt of excerpts) {
    const group = owners.get(excerpt.key);
    if (group) group.evidence.push(excerpt);
    else groups.push({ members: [], turns: [excerpt.key], evidence: [excerpt] });
  }
  return groups;
}

/** @param {RawExcerpt} wire @param {ContextAssemblyRepresentation} representation */
function projectRawExcerpt(wire, representation) {
  if (representation !== "representation-v2-dated") return wire;
  const { start, end, ...row } = wire;
  if (row.date !== undefined) delete row.occurredAt;
  return row;
}

/** @param {Group} group @param {ContextAssemblyRepresentation} representation @param {number} count */
function projectUnit(group, representation, count) {
  const members = group.members.slice().sort((a, b) => a.rank - b.rank);
  const evidence = group.evidence.slice().sort((a, b) => compareDates(a.wire.occurredAt?.slice(0, 16), b.wire.occurredAt?.slice(0, 16)) || a.rank - b.rank);
  const first = members[0];
  /** @type {{ text: string, terms: Set<string> }[]} */
  const bodies = [];
  for (const { body } of members) {
    const terms = new Set(tokenizeT1(body));
    if (!bodies.some(other => body === other.text || overlap(terms, other.terms) >= 0.6)) bodies.push({ text: body, terms });
  }
  const text = bodies.map(body => body.text).join("\n");
  const rawDates = evidence.flatMap(({ wire }) => wire.occurredAt ? [minute(Date.parse(wire.occurredAt))] : []);
  const date = [...members.flatMap(item => item.sortDate ? [item.sortDate] : []), ...rawDates].sort(compareUtf8)[0];
  const turns = [...new Set([...members.flatMap(item => item.turnIds), ...evidence.map(item => item.key)])];
  const sessions = [...new Set([...evidence.map(item => item.session), ...members.flatMap(item =>
    item.turnIds.length ? item.turnIds.map(turn => JSON.stringify(JSON.parse(turn).slice(0, 2))) : item.sessionIds)])];
  const lexical = [...bodies.map(body => body.text), ...evidence.map(({ wire }) => wire.body)].join(" ");
  const rank = first ? first.rank : count + evidence[0].rank;
  const id = first ? JSON.stringify(first.compact) : evidence[0].key;

  if (!first) return { ...group, members, evidence, date, turns, sessions, lexical, rank, id,
    wire: { layer: /** @type {const} */ ("Raw"), ...projectRawExcerpt(evidence[0].wire, representation) } };

  // Legacy context-read-three-layer.mjs:247–289. Keep secondary date-only
  // sources qualified by their individual refs, then attach exact Raw slices.
  /** @type {import("../ports/index.d.ts").ContextAssemblySource[]} */
  const sources = first.sources.map(source => ({ index: source.index, ...sourceDate(source, representation), role: source.role,
    ...(source.excerpt === text ? { sameAsBody: true } : { excerpt: source.excerpt }) }));
  const primarySources = sources.length;
  if (representation === "representation-v2-dated") for (const member of members.slice(1)) {
    for (const source of member.sources) if (source.date || source.dates?.length) {
      sources.push({ memory: member.compact, index: source.index, ...sourceDate(source, representation), role: source.role });
    }
  }
  const originalDate = [...members.flatMap(item => item.receiptDate ? [item.receiptDate] : []), ...rawDates].sort(compareUtf8)[0];
  const itemDate = originalDate ?? members.flatMap(item => item.date ? [item.date] : []).sort(compareUtf8)[0];
  const attached = evidence.map(({ wire }) => {
    const row = projectRawExcerpt(wire, representation);
    const { body, ...ref } = row;
    return body === text ? { ...ref, sameAsBody: /** @type {const} */ (true) } : row;
  });
  const wire = { ...wireItem(first, representation, sources, first.sourcesComplete && sources.length === primarySources, text),
    ...(attached.length && { evidence: attached }) };
  // Legacy updates an existing primary date in place and appends a new date after the evidence.
  if (representation === "representation-v2-dated" && itemDate) wire.date = itemDate;
  return { ...group, members, evidence, date, turns, sessions, lexical, rank, id, wire };
}

/** @param {readonly PreparedItem[]} items @param {Channel} raw @param {ContextReadSet} readSet @param {string} query
 * @param {PackOptions} options @param {ReturnType<typeof meter>} metering */
export function packRawContext(items, raw, readSet, query, options, metering) {
  const { now, representation, deadline: end, budget } = options;
  if (representation === COMPACT_MEMORY_REPRESENTATION) return null;
  const rawRepresentation = representation;
  const { tokens, trace, stops, check } = metering;
  const cutoff = end - Math.min(250, Math.max(25, (end - now()) * 0.25));
  const active = () => { if (now() >= cutoff) throw deadline; };
  const count = (/** @type {string} */ text) => { active(); return tokens(text); };
  try {
    const terms = new Set(tokenizeT1(query));
    const excerpts = raw.turns.flatMap((turn, index) => {
      const excerpt = excerptFor(turn, index, readSet, terms, representation, count, active);
      return excerpt ? [excerpt] : [];
    });
    if (excerpts.length !== raw.turns.length) return null;
    const hasDocumentCards = items.some(item => item.evidence.documentCard);
    const rankWhole = options.policy === "rank-first-whole-v1" && hasDocumentCards;
    const groups = groupContext(items, excerpts, rankWhole);
    const docs = groups.map(group => {
      const unit = projectUnit(group, representation, items.length);
      return { unit, text: unit.lexical, ref: { namespace: null, type: /** @type {const} */ ("raw"), id: unit.id } };
    });
    // Legacy context-read-three-layer.mjs:295–298. Score every group against
    // the same corpus, including those beyond the final item ceiling.
    const corpus = createBM25(docs);
    const scores = docs.map(doc => scoreBM25(terms, termFrequencies(doc.text), corpus) ?? 0);
    const max = Math.max(1e-12, ...scores);
    const units = docs.map(({ unit }, i) => ({ ...unit, terms: new Set(tokenizeT1(unit.lexical)),
      cost: count(JSON.stringify(unit.wire)), bm25: scores[i] / max,
      prior: unit.members[0]?.compact.type === "memory" ? 61 / (60 + unit.rank) : 0, cardHit: false }));
    const hits = cardHits(items, budget.maxItems);
    const byMemory = new Map(units.flatMap(unit => unit.members.map(member => [member, unit])));
    for (const unit of units) {
      const hit = unit.members.map(card => hits.get(card)).filter(member => member !== undefined).sort((a, b) => a.rank - b.rank)[0];
      const source = hit && byMemory.get(hit);
      if (source) Object.assign(unit, { bm25: source.bm25, prior: source.prior, rank: source.rank, cardHit: true });
    }
    /** @typedef {typeof units[number]} Unit */
    /** @type {Unit[]} */
    const selected = [], remaining = units.slice();
    const sessions = new Set(), turns = new Set();
    const { ledger } = options;
    const breadth = /\b(how many|how often|number of|count|total|list|all|which)\b|\bhow much\b(?!\s+(earlier|later|more|less|longer|shorter)\b)/iu.test(query);
    /** @param {Unit[]} proposed @returns {Projection} */
    function project(proposed) {
      const cards = proposed.flatMap(unit => unit.members).filter(canReplaceCitedMemory);
      const surviving = proposed.flatMap(unit => {
        const members = unit.members.filter(item => !cards.some(card => citesMemory(card, item)));
        if (members.length === unit.members.length) return [unit];
        return members.length || unit.evidence.length ? [projectUnit({ ...unit, members }, rawRepresentation, items.length)] : [];
      });
      const selected = surviving.flatMap(unit => unit.members);
      const rendered = surviving.slice().sort((a, b) =>
        (representation === "representation-v2-dated" ? compareDates(a.date, b.date) : 0) || a.rank - b.rank);
      const wire = rendered.map(unit => unit.wire);
      return { value: { framing: FRAMING, ...(ledger && { ledgerDigest: ledger }), items: wire }, selected,
        details: selected.map(({ evidence, metadata }) => ({ ref: evidence.item.ref, metadata })) };
    }
    /** @param {Projection} projection @param {number} size @returns {PackDiagnostics} */
    function diagnostics(projection, size) {
      const omitted = units.length - size;
      return { items: projection.details, omitted: { items: omitted, bodies: omitted, sources: 0, unavailable: 0, oversized: 0 },
        dedup: { sources: 0, body: 0 }, trace: trace(), stops };
    }
    const empty = project([]);
    if (!check(empty, p => diagnostics(p, 0))?.fits) {
      active();
      throw new CoreError("context_item_too_large");
    }
    // Legacy context-read-three-layer.mjs:310–365. Pack ranked units together,
    // including their provenance, and update diversity only on acceptance.
    let accepted = empty;
    const availableItems = budget.maxItems - Number(!!ledger);
    while (remaining.length) {
      const full = accepted.value.items.length >= availableItems;
      if (full && (!hasDocumentCards || !remaining.some(unit => unit.members[0]?.evidence.documentCard))) break;
      active();
      const score = (/** @type {Unit} */ unit) => unit.bm25 + unit.prior - (unit.cardHit ? 0 : 0.15 * unit.cost / 250)
        + (breadth ? 0.30 : 0.15) * unit.sessions.filter(session => !sessions.has(session)).length
        + 0.05 * unit.turns.filter(turn => !turns.has(turn)).length
        - 0.30 * Math.max(0, ...selected.map(other => overlap(unit.terms, other.terms)));
      remaining.sort((a, b) => {
        // Default document-card reads visit candidate bodies in lexical rank order.
        // Raw-only units keep their existing scoring and use the remaining budget.
        if (rankWhole && (a.members.length || b.members.length)) {
          return Number(!a.members.length) - Number(!b.members.length) || a.rank - b.rank;
        }
        return score(b) - score(a) || a.rank - b.rank || compareUtf8(a.id, b.id);
      });
      const unit = /** @type {Unit} */ (remaining.shift());
      const first = unit.members[0];
      if (full && !first?.evidence.documentCard) { stops.items = true; continue; }
      if (!unit.cardHit && unit.members.some(card => card.engine && accepted.selected.some(memory =>
        memory.rank < card.rank && citesMemory(card, memory)))) continue;
      const trial = project([...selected, unit]);
      if (trial.value.items.length > availableItems) { stops.items = true; continue; }
      if (trial.value.items.length === accepted.value.items.length &&
          trial.selected.length === accepted.selected.length && !unit.members.some(canReplaceCitedMemory)) continue;
      const value = check(trial, p => diagnostics(p, selected.length + 1));
      active();
      if (!value?.fits) { stops.budget = true; continue; }
      const amended = first?.evidence.amendments.length ? fitCardAmendments(first, value.used, budget, (body, sources) => {
        active();
        const revised = { ...unit, ...projectUnit({ ...unit, members: [{ ...first, body, sources }] }, representation, items.length) };
        const projection = project([...selected, revised]);
        const result = check(projection, p => diagnostics(p, selected.length + 1));
        active();
        return result ? { result, value: { revised, projection } } : null;
      }) : null;
      selected.push(amended?.revised ?? unit);
      accepted = amended?.projection ?? trial;
      unit.sessions.forEach(session => sessions.add(session));
      unit.turns.forEach(turn => turns.add(turn));
    }
    stops.items ||= remaining.length > 0;
    active();
    const final = check(accepted, p => diagnostics(p, selected.length));
    active();
    if (!final?.fits) throw new CoreError("context_item_too_large");
    return { ...accepted, used: final.used, diagnostics: diagnostics(accepted, selected.length) };
  } catch (error) {
    if (error === deadline) return null;
    throw error;
  }
}
