import { detach, identifier, validateDenseArray, validateObject } from '../capture/validate.mjs';
import { CoreError } from '../errors.mjs';
import { compareUtf8 } from '../utf8.mjs';
import { titleKey } from './plan.mjs';
import { placementTitle, uniqueIds } from './proposal.mjs';

/** @import { Topic, TopicRegroupProposal, TopicRegroupSnapshot, TopicTitleSource } from '../ports/topics.d.ts' */

export const MAX_ISLANDS = 8;
const MAX_PARENTS = 3;
const MAX_NAME_TOPICS = 5;

/** @param {number} indexRevision @param {Topic[]} catalog @param {ReadonlyMap<string, number>} counts
 * @param {ReadonlyMap<string, TopicTitleSource[]>} sources @returns {TopicRegroupSnapshot} */
export function topicRegroupSnapshot(indexRevision, catalog, counts, sources) {
  const islands = new Map(catalog.filter(({ level }) => level === 'L2')
    .map(({ id, title }) => [id, { id, title, topicIds: /** @type {string[]} */ ([]) }]));
  const topics = catalog.filter(({ level }) => level === 'L1').sort(byId).map(({ id, title, parentIds }) => {
    const parents = parentIds.filter(parent => islands.has(parent)).sort(compareUtf8);
    for (const parent of parents) islands.get(parent)?.topicIds.push(id);
    return { id, title, parentIds: parents, members: counts.get(id) ?? 0,
      titleSources: title === null ? [] : [...(sources.get(id) ?? [])].sort((a, b) => compareUtf8(a.memoryId, b.memoryId)) };
  });
  return { indexRevision, topics, islands: [...islands.values()].sort(byId) };
}

/** @param {{id: string}} a @param {{id: string}} b */
const byId = (a, b) => compareUtf8(a.id, b.id);

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal['mode']} mode */
export function regroupCandidates(snapshot, mode) {
  return snapshot.topics.filter(topic => topic.title !== null &&
    (mode === 'full' || (topic.members > 0 && !topic.parentIds.length)));
}

/** @param {TopicRegroupSnapshot} snapshot @param {ReadonlySet<string>} covered */
function protectedParents(snapshot, covered) {
  return new Set(snapshot.topics.filter(({ id }) => !covered.has(id)).flatMap(({ parentIds }) => parentIds));
}

/** @param {TopicRegroupSnapshot} snapshot @returns {'idle' | 'join' | 'full'} */
export function regroupMode(snapshot) {
  const visible = regroupCandidates(snapshot, 'full');
  const eligible = visible.filter(({ members }) => members > 0);
  const { islands } = snapshot;
  if (!islands.length) return eligible.length >= 2 ? 'full' : 'idle';
  const unparented = eligible.filter(({ parentIds }) => !parentIds.length).length;
  const protectedIds = protectedParents(snapshot, new Set(visible.map(({ id }) => id)));
  // Uncovered children keep their edges. An island with only such children cannot
  // be removed, and a masked name cannot be repaired without eligible evidence.
  if (unparented > MAX_ISLANDS ||
      (islands.length > MAX_ISLANDS && islands.length > protectedIds.size) ||
      islands.some(({ id, title }) => title === null &&
        (!protectedIds.has(id) || (eligible.length > 0 && protectedIds.size <= MAX_ISLANDS)))) return 'full';
  return unparented ? 'join' : 'idle';
}

/** @returns {never} */
const invalid = () => { throw new CoreError('invalid_input'); };

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal['mode']} mode @param {unknown} output
 * @param {(id: string) => string | undefined} [decodeId] @returns {TopicRegroupProposal} */
export function validateRegroupProposal(snapshot, mode, output, decodeId = id => id) {
  const topics = new Map(regroupCandidates(snapshot, mode).map(topic => [topic.id, topic]));
  const islands = new Map(snapshot.islands.map(island => [island.id, island]));
  /** @param {unknown} raw @param {ReadonlyMap<string, unknown>} known */
  const id = (raw, known) => {
    const decoded = decodeId(identifier(raw));
    if (decoded === undefined || !known.has(decoded)) return invalid();
    return decoded;
  };
  if (mode === 'join') {
    const { assignments } = validateObject(output, ['assignments']);
    if (regroupMode(snapshot) !== 'join') invalid();
    const rows = validateDenseArray(assignments, topics.size, Math.min(MAX_ISLANDS, topics.size))
      .map(row => {
        const { topicId, islandIds } = validateObject(row, ['topicId', 'islandIds']);
        return { topicId: id(topicId, topics),
          islandIds: uniqueIds(islandIds, MAX_PARENTS, 1).map(parent => id(parent, islands)) };
      });
    uniqueIds(rows.map(row => row.topicId), MAX_ISLANDS, 1);
    return { mode, assignments: rows };
  }
  if (mode !== 'full') return invalid();
  const rows = validateObject(output, ['islands']).islands;
  /** @type {Map<string, number>} */
  const parents = new Map();
  const groups = validateDenseArray(rows, topics.size ? 1 : 0, MAX_ISLANDS).map(row => {
    const { keepId, title, topicIds, nameFrom } = validateObject(row, ['keepId', 'title', 'topicIds', 'nameFrom']);
    const members = uniqueIds(topicIds, topics.size, 1).map(member => id(member, topics));
    const evidence = uniqueIds(nameFrom, MAX_NAME_TOPICS, 1).map(source => id(source, topics));
    if (evidence.some(source => !members.includes(source))) invalid();
    for (const member of members) {
      const count = (parents.get(member) ?? 0) + 1;
      if (count > MAX_PARENTS) invalid();
      parents.set(member, count);
    }
    return { keepId: keepId === null ? null : id(keepId, islands), title: placementTitle(title),
      topicIds: members, nameFrom: evidence };
  });
  uniqueIds(groups.flatMap(({ keepId }) => keepId === null ? [] : [keepId]), MAX_ISLANDS);
  if (parents.size !== topics.size) invalid();
  return { mode, islands: groups };
}

/** @param {TopicRegroupSnapshot} snapshot @param {Extract<TopicRegroupProposal, {mode: 'full'}>['islands']} groups */
function matchIslands(snapshot, groups) {
  const eligible = new Set(regroupCandidates(snapshot, 'full').map(({ id }) => id));
  const existing = new Map(snapshot.islands.map(island => [island.id, island]));
  const members = groups.map(group => new Set(group.topicIds));
  const matches = snapshot.islands.flatMap(island => {
    const prior = island.topicIds.filter(id => eligible.has(id));
    return groups.flatMap((group, index) => {
      const preferred = group.keepId === island.id;
      const protectedCount = preferred ? island.topicIds.length - prior.length : 0;
      const overlap = prior.filter(id => members[index].has(id)).length;
      const continued = overlap + protectedCount;
      const exact = overlap === prior.length && overlap === members[index].size;
      return continued * 2 > prior.length + protectedCount && continued * 2 > members[index].size + protectedCount
        ? [{ id: island.id, index, exact, overlap, preferred }] : [];
    });
  }).sort((a, b) => Number(b.exact) - Number(a.exact) || b.overlap - a.overlap ||
    Number(b.preferred) - Number(a.preferred) || byId(a, b));
  const used = new Set();
  /** @type {Map<number, string>} */
  const stable = new Map();
  for (const { id, index } of matches) {
    if (used.has(id) || stable.has(index)) continue;
    used.add(id);
    stable.set(index, id);
  }
  return groups.map((group, index) => {
    const stableId = stable.get(index);
    const id = stableId ?? (group.keepId !== null && !used.has(group.keepId) ? group.keepId : null);
    if (id !== null) used.add(id);
    const previous = id === null ? undefined : existing.get(id);
    return { ...group, previous, title: (stableId ? previous?.title : null) ?? group.title };
  });
}

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal} callerProposal @param {() => string} newId */
export function planTopicRegroup(snapshot, callerProposal, newId) {
  const input = detach(callerProposal, 'invalid_input');
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  const { mode, ...output } = input;
  const proposal = validateRegroupProposal(snapshot, mode, output);
  const visible = new Map(snapshot.topics.map(topic => [topic.id, topic]));
  const allocated = new Set([...visible.keys(), ...snapshot.islands.map(({ id }) => id)]);
  /** @type {Map<string, string[]>} */
  const parents = new Map();
  /** @type {Array<{id: string; title: string; sources: TopicTitleSource[]; create: boolean}>} */
  const titles = [];
  if (proposal.mode === 'join') {
    for (const { topicId, islandIds } of proposal.assignments) parents.set(topicId, islandIds);
  } else {
    const kept = matchIslands(snapshot, proposal.islands);
    for (const { previous, title, topicIds, nameFrom } of kept) {
      const id = previous?.id ?? newId();
      if (!previous && (!id || typeof id !== 'string' || allocated.has(id))) throw new CoreError('internal_error');
      allocated.add(id);
      for (const topicId of topicIds) {
        const assigned = parents.get(topicId) ?? [];
        assigned.push(id);
        parents.set(topicId, assigned);
      }
      if (previous?.title !== title) {
        const sources = new Map(nameFrom.flatMap(topicId => visible.get(topicId)?.titleSources ?? [])
          .map(source => [source.memoryId, source]));
        titles.push({ id, title, sources: [...sources.values()], create: !previous });
      }
    }
  }

  const protectedIds = protectedParents(snapshot, new Set(parents.keys()));
  const occupied = new Set([...protectedIds, ...[...parents.values()].flat()]);
  if (proposal.mode === 'full' && occupied.size > Math.max(MAX_ISLANDS, protectedIds.size)) invalid();
  const deleted = snapshot.islands.filter(({ id }) => !occupied.has(id)).map(({ id }) => id);
  const titleChanges = new Set(titles.map(({ id }) => id));
  if (proposal.mode === 'full' && parents.size > 0 && protectedIds.size <= MAX_ISLANDS) {
    // One pass must make progress on masked names when possible. There may be
    // more protected islands to rename than the visible topics can parent.
    const masked = snapshot.islands.filter(({ title }) => title === null);
    if (masked.length && !masked.some(({ id }) => !occupied.has(id) || titleChanges.has(id))) invalid();
  }
  const keptNames = snapshot.islands.filter(({ id }) => occupied.has(id) && !titleChanges.has(id));
  const names = [...titles.map(({ title }) => title), ...keptNames.flatMap(({ title }) => title === null ? [] : [title])];
  if (new Set(names.map(titleKey)).size !== names.length) throw new CoreError('moc_title_conflict');

  const assignments = [...parents].flatMap(([id, selected]) => {
    const before = visible.get(id)?.parentIds ?? [];
    return before.length === selected.length && selected.every(parent => before.includes(parent))
      ? [] : [{ id, parentIds: selected.sort(compareUtf8) }];
  });
  return { titles, assignments, deleted, counts: {
    topicsChanged: assignments.length,
    islandsCreated: titles.filter(({ create }) => create).length,
    islandsRenamed: titles.filter(({ create }) => !create).length,
    islandsDeleted: deleted.length,
  } };
}
