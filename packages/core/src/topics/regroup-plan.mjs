import { detach, identifier, validateDenseArray, validateObject } from '../capture/validate.mjs';
import { CoreError } from '../errors.mjs';
import { compareUtf8 } from '../utf8.mjs';
import { titleKey } from './plan.mjs';
import { placementTitle, uniqueIds } from './proposal.mjs';

/** @import { BoundTopicRegroupProposal, Topic, TopicRegroupProposal, TopicRegroupSnapshot, TopicTitleSource, TopicTitleCardSource } from '../ports/topics.d.ts' */

/** @param {readonly TopicTitleCardSource[]} sources */
export function uniqueTitleCardSources(sources) {
  return [...new Map(sources.map(source => [JSON.stringify([source.cardId, source.contentHash]), source])).values()]
    .sort((a, b) => compareUtf8(a.cardId, b.cardId) || compareUtf8(a.contentHash, b.contentHash));
}

/** @param {unknown} value @returns {TopicTitleCardSource[] | null} */
export function parseTitleCardSources(value) {
  if (!Array.isArray(value)) return null;
  const sources = [];
  for (const source of value) {
    if (!source || typeof source !== 'object' || Object.keys(source).length !== 2 ||
        typeof source.cardId !== 'string' || !source.cardId ||
        typeof source.contentHash !== 'string' || !source.contentHash) return null;
    sources.push({ cardId: source.cardId, contentHash: source.contentHash });
  }
  return uniqueTitleCardSources(sources);
}

export const MAX_ISLANDS = 8;
export const MAX_PARENTS = 3;
export const MAX_NAME_TOPICS = 5;

/** @param {number} indexRevision @param {Topic[]} catalog @param {ReadonlyMap<string, number>} counts
 * @param {ReadonlyMap<string, TopicTitleSource[]>} sources
 * @param {ReadonlyMap<string, TopicTitleCardSource[]> | TopicRegroupSnapshot['modeBasis']} [cardsOrBasis]
 * @param {TopicRegroupSnapshot['modeBasis']} [modeBasis] @returns {TopicRegroupSnapshot} */
export function topicRegroupSnapshot(indexRevision, catalog, counts, sources, cardsOrBasis, modeBasis) {
  const cards = cardsOrBasis && 'get' in cardsOrBasis ? cardsOrBasis : undefined;
  const basis = cardsOrBasis && 'islands' in cardsOrBasis ? cardsOrBasis : modeBasis;
  /** @param {string} id @param {string | null} title */
  const titleSources = (id, title) => title === null ? [] :
    [...(sources.get(id) ?? [])].sort((a, b) => compareUtf8(a.memoryId, b.memoryId));
  /** @param {string} id @param {string | null} title */
  const cardEvidence = (id, title) => cards && { cardSources: title === null ? [] : cards.get(id) ?? [] };
  const islands = new Map(catalog.filter(({ level }) => level === 'L2')
    .map(({ id, title }) => [id, { id, title, titleSources: titleSources(id, title), ...cardEvidence(id, title), topicIds: /** @type {string[]} */ ([]) }]));
  const topics = catalog.filter(({ level }) => level === 'L1').sort(byId).map(({ id, title, parentIds }) => {
    const parents = parentIds.filter(parent => islands.has(parent)).sort(compareUtf8);
    for (const parent of parents) islands.get(parent)?.topicIds.push(id);
    return { id, title, parentIds: parents, members: counts.get(id) ?? 0,
      titleSources: titleSources(id, title), ...cardEvidence(id, title) };
  });
  return { indexRevision, topics, islands: [...islands.values()].sort(byId), ...(basis !== undefined && { modeBasis: basis }) };
}

/** @param {{id: string}} a @param {{id: string}} b */
const byId = (a, b) => compareUtf8(a.id, b.id);

/** @param {TopicRegroupSnapshot} snapshot @param {ReadonlySet<string>} covered */
export function protectedParents(snapshot, covered) {
  return new Set(snapshot.topics.filter(({ id }) => !covered.has(id)).flatMap(({ parentIds }) => parentIds));
}

/** @param {TopicRegroupSnapshot} snapshot @param {ReadonlySet<string>} protectedIds */
export function protectedTargets(snapshot, protectedIds) {
  const withheld = new Set(snapshot.topics.filter(({ title }) => title === null).flatMap(({ parentIds }) => parentIds));
  return snapshot.islands.filter(({ id }) => protectedIds.has(id)).sort((a, b) =>
    Number(withheld.has(b.id)) - Number(withheld.has(a.id)) || byId(a, b)).slice(0, MAX_ISLANDS);
}

/** @param {TopicRegroupSnapshot} snapshot */
export function regroupTargets(snapshot) {
  const visible = new Set(snapshot.topics.filter(({ title }) => title !== null).map(({ id }) => id));
  const protectedIds = protectedParents(snapshot, visible);
  return protectedIds.size < MAX_ISLANDS ? snapshot.islands :
    protectedTargets(snapshot, protectedIds);
}

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal['mode']} mode */
export function regroupCandidates(snapshot, mode) {
  return snapshot.topics.filter(({ title, parentIds }) => title !== null &&
    (mode === 'full' || parentIds.length === 0))
    .sort((a, b) => b.members - a.members || byId(a, b));
}

/** @param {TopicRegroupSnapshot} snapshot */
export function repairableIslandNames(snapshot) {
  const visible = regroupCandidates(snapshot, 'full');
  const protectedIds = protectedParents(snapshot, new Set(visible.map(({ id }) => id)));
  const targets = new Set(regroupTargets(snapshot).map(({ id }) => id));
  const hasEvidence = visible.some(({ members }) => members > 0);
  return snapshot.islands.filter(({ id, title }) => title === null &&
    (!protectedIds.has(id) || (targets.has(id) && hasEvidence)));
}

/** @param {TopicRegroupSnapshot} snapshot */
export function fullRegroupCandidates(snapshot) {
  const visible = regroupCandidates(snapshot, 'full');
  const masked = new Set(repairableIslandNames(snapshot).map(({ id }) => id));
  const overflow = new Set();
  if (snapshot.islands.length > MAX_ISLANDS) {
    const protectedIds = protectedParents(snapshot, new Set(visible.map(({ id }) => id)));
    const byProtection = [...snapshot.islands].sort((a, b) =>
      Number(protectedIds.has(b.id)) - Number(protectedIds.has(a.id)) || byId(a, b));
    for (const { id } of byProtection.slice(MAX_ISLANDS)) overflow.add(id);
  }
  /** @param {TopicRegroupSnapshot['topics'][number]} topic */
  const priority = ({ parentIds }) => parentIds.some(id => overflow.has(id)) ? 0 :
    parentIds.some(id => masked.has(id)) ? 1 : 2;
  return visible.sort((a, b) => priority(a) - priority(b));
}

/** @param {TopicRegroupSnapshot} snapshot @param {ReadonlySet<string>} [newTopicIds] @returns {'idle' | 'join' | 'full'} */
function laneMode(snapshot, newTopicIds) {
  const visible = regroupCandidates(snapshot, 'full');
  const { islands } = snapshot;
  if (!islands.length) {
    return visible.filter(({ members }) => members > 0).length >= 2 ? 'full' : 'idle';
  }
  if (repairableIslandNames(snapshot).length) return 'full';
  if (islands.length > MAX_ISLANDS) {
    const targets = new Set(regroupTargets(snapshot).map(({ id }) => id));
    const protectedIds = protectedParents(snapshot, new Set(visible.map(({ id }) => id)));
    // Invisible children keep their edges even when those edges alone exceed the cap.
    if (islands.length > protectedIds.size || visible.some(({ parentIds }) => parentIds.some(id => !targets.has(id)))) {
      return 'full';
    }
  }
  return newTopicIds?.size && visible.some(({ id, parentIds }) => newTopicIds.has(id) && !parentIds.length) ? 'join' : 'idle';
}

/** @param {TopicRegroupSnapshot} snapshot @param {ReadonlySet<string>} [newTopicIds] */
export function regroupMode(snapshot, newTopicIds) {
  const masked = laneMode(snapshot, newTopicIds);
  const { modeBasis, indexRevision } = snapshot;
  if (!modeBasis) return masked;
  const original = laneMode({
    indexRevision,
    islands: modeBasis.islands.map(({ id, named }) => ({ id, title: named ? 'named' : null, topicIds: [], titleSources: [] })),
    topics: modeBasis.topics.map(({ id, named, parentIds, members }) =>
      ({ id, title: named ? 'named' : null, parentIds, members, titleSources: [] })),
  }, newTopicIds);
  return masked === 'idle' || original === 'idle' ? 'idle' : masked === 'join' || original === 'join' ? 'join' : 'full';
}

/** @returns {never} */
const invalid = () => { throw new CoreError('invalid_input'); };

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal['mode']} mode @param {unknown} output
 * @param {(id: string) => string | undefined} [decodeId] @param {unknown} [coverage] @param {unknown} [shownIslands]
 * @returns {TopicRegroupProposal} */
export function validateRegroupProposal(snapshot, mode, output, decodeId = id => id, coverage, shownIslands) {
  if (mode !== 'join' && mode !== 'full') return invalid();
  const candidates = new Set(regroupCandidates(snapshot, mode).map(({ id }) => id));
  const coveredTopicIds = coverage === undefined ? undefined : uniqueIds(coverage, candidates.size);
  if (coveredTopicIds?.some(id => !candidates.has(id))) invalid();
  const topics = coveredTopicIds ? new Set(coveredTopicIds) : candidates;
  const eligibleIslands = mode === 'join' ? regroupTargets(snapshot) : snapshot.islands;
  const eligibleIds = new Set(eligibleIslands.map(({ id }) => id));
  const shownIslandIds = shownIslands === undefined ? undefined : uniqueIds(shownIslands, eligibleIds.size);
  if (shownIslandIds?.some(id => !eligibleIds.has(id))) invalid();
  const islands = shownIslandIds ? new Set(shownIslandIds) : eligibleIds;
  /** @param {unknown} raw @param {ReadonlySet<string>} known */
  const id = (raw, known) => {
    const decoded = decodeId(identifier(raw));
    if (decoded === undefined || !known.has(decoded)) return invalid();
    return decoded;
  };
  /** @param {unknown} title @param {unknown} topicIds @param {unknown} nameFrom */
  const namedGroup = (title, topicIds, nameFrom) => {
    const members = uniqueIds(topicIds, topics.size, 1).map(member => id(member, topics));
    const evidence = uniqueIds(nameFrom, MAX_NAME_TOPICS, 1).map(source => id(source, topics));
    if (evidence.some(source => !members.includes(source))) invalid();
    return { title: placementTitle(title), topicIds: members, nameFrom: evidence };
  };
  const batch = { ...(coveredTopicIds !== undefined && { coveredTopicIds }), ...(shownIslandIds !== undefined && { shownIslandIds }) };
  if (mode === 'join') {
    const { assignments, newIsland } = validateObject(output, ['assignments', 'newIsland']);
    const assigned = validateDenseArray(assignments, 0, topics.size).map(row => {
      const { topicId, islandIds } = validateObject(row, ['topicId', 'islandIds']);
      return { topicId: id(topicId, topics),
        islandIds: uniqueIds(islandIds, MAX_PARENTS).map(parent => id(parent, islands)) };
    });
    uniqueIds(assigned.map(row => row.topicId), topics.size);
    if (newIsland === undefined) return { mode, ...batch, assignments: assigned };
    const stored = Math.max(snapshot.islands.length, snapshot.modeBasis?.islands.length ?? 0);
    if (stored >= MAX_ISLANDS) return invalid();
    const { title, topicIds, nameFrom } = validateObject(newIsland, ['title', 'topicIds', 'nameFrom']);
    const group = namedGroup(title, topicIds, nameFrom);
    const existingAssignments = new Set(assigned.filter(({ islandIds }) => islandIds.length).map(({ topicId }) => topicId));
    if (group.topicIds.some(member => existingAssignments.has(member))) return invalid();
    return { mode, ...batch, assignments: assigned, newIsland: group };
  }
  const { islands: proposedIslands } = validateObject(output, ['islands']);
  const groups = validateDenseArray(proposedIslands, 0, Array.isArray(proposedIslands) ? proposedIslands.length : 0).map(row => {
    const { keepId, title, topicIds, nameFrom } = validateObject(row, ['keepId', 'title', 'topicIds', 'nameFrom']);
    const group = namedGroup(title, topicIds, nameFrom);
    return { keepId: keepId === null ? null : id(keepId, islands), ...group };
  });
  uniqueIds(groups.flatMap(({ keepId }) => keepId === null ? [] : [keepId]), islands.size);
  return { mode, ...batch, islands: groups };
}

/** @param {TopicRegroupSnapshot} snapshot @param {Extract<TopicRegroupProposal, {mode: 'full'}>['islands']} groups
 * @param {ReadonlySet<string>} covered @param {ReadonlySet<string>} shown */
function matchIslands(snapshot, groups, covered, shown) {
  const existing = new Map(snapshot.islands.filter(({ id }) => shown.has(id)).map(island => [island.id, island]));
  const members = groups.map(group => new Set(group.topicIds));
  const matches = [...existing.values()].flatMap(island => {
    const prior = island.topicIds.filter(id => covered.has(id));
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

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal} proposal */
function regroupTitleEvidence(snapshot, { mode, coveredTopicIds, shownIslandIds }) {
  const covered = Array.isArray(coveredTopicIds) ? new Set(coveredTopicIds) : null;
  const shown = Array.isArray(shownIslandIds) ? new Set(shownIslandIds) : null;
  const topics = covered
    ? snapshot.topics.filter(({ id }) => covered.has(id))
    : regroupCandidates(snapshot, mode);
  const islands = shown
    ? snapshot.islands.filter(({ id }) => shown.has(id))
    : mode === 'join' ? regroupTargets(snapshot) : snapshot.islands;
  return JSON.stringify([topics, islands].map(rows => [...rows].sort(byId).map(
    ({ id, title, titleSources, cardSources }) => [id, title,
      titleSources?.map(({ memoryId, revision }) => [memoryId, revision]),
      cardSources?.map(({ cardId, contentHash }) => [cardId, contentHash])],
  )));
}

/** @param {TopicRegroupSnapshot} snapshot @param {TopicRegroupProposal} proposal @returns {BoundTopicRegroupProposal} */
export function bindTopicRegroupProposal(snapshot, proposal) {
  return { ...proposal, titleEvidence: regroupTitleEvidence(snapshot, proposal) };
}

/** @param {TopicRegroupSnapshot} snapshot @param {BoundTopicRegroupProposal} callerProposal @param {() => string} newId */
export function planTopicRegroup(snapshot, callerProposal, newId) {
  const input = detach(callerProposal, 'invalid_input');
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
  const { mode, coveredTopicIds, shownIslandIds, titleEvidence, ...output } = input;
  // The transaction's start revision can still match after a write masks a shown title.
  if (titleEvidence !== regroupTitleEvidence(snapshot, input)) throw new CoreError('topic_index_moved');
  const proposal = validateRegroupProposal(snapshot, mode, output, undefined, coveredTopicIds, shownIslandIds);
  const topics = new Map(snapshot.topics.map(topic => [topic.id, topic]));
  const covered = new Set(proposal.coveredTopicIds ?? regroupCandidates(snapshot, mode).map(({ id }) => id));
  const shown = new Set(proposal.shownIslandIds ??
    (mode === 'join' ? regroupTargets(snapshot) : snapshot.islands).map(({ id }) => id));
  const protectedIds = protectedParents(snapshot, covered);
  const allocated = new Set([...topics.keys(), ...snapshot.islands.map(({ id }) => id)]);
  /** @type {Map<string, string[]>} */
  const parents = new Map();
  /** @type {Map<string, {title: string; create: boolean; proposedMembers: string[]}>} */
  const proposedNames = new Map();
  if (proposal.mode === 'join') {
    for (const { topicId, islandIds } of proposal.assignments) {
      if (islandIds.length) parents.set(topicId, islandIds);
    }
    if (proposal.newIsland) {
      const { title, topicIds } = proposal.newIsland;
      const id = newId();
      if (!id || typeof id !== 'string' || allocated.has(id)) throw new CoreError('internal_error');
      proposedNames.set(id, { title, create: true, proposedMembers: topicIds });
      for (const topicId of topicIds) parents.set(topicId, [id]);
    }
  } else {
    const targets = new Set(protectedTargets(snapshot, protectedIds).map(({ id }) => id));
    const stored = Math.max(snapshot.islands.length, snapshot.modeBasis?.islands.length ?? 0);
    const hidden = stored - snapshot.islands.length;
    let free = Math.max(0, MAX_ISLANDS - protectedIds.size - hidden);
    const destinations = free ? shown : new Set([...targets].filter(id => shown.has(id)));
    const groups = matchIslands(snapshot, proposal.islands, covered, destinations);
    const grouped = new Set(proposal.islands.flatMap(({ topicIds }) => topicIds));
    const retained = new Set(targets);
    for (const { previous, title, topicIds } of groups) {
      const children = topicIds.filter(id => (parents.get(id)?.length ?? 0) < MAX_PARENTS);
      if (!children.length) continue;
      if (!previous || !protectedIds.has(previous.id)) {
        if (!free) continue;
        free--;
      } else if (!targets.has(previous.id)) continue;

      const id = previous?.id ?? newId();
      if (!previous && (!id || typeof id !== 'string' || allocated.has(id))) throw new CoreError('internal_error');
      allocated.add(id);
      retained.add(id);
      if (previous?.title !== title) proposedNames.set(id, { title, create: !previous, proposedMembers: topicIds });
      for (const topicId of children) {
        const assigned = parents.get(topicId) ?? [];
        assigned.push(id);
        parents.set(topicId, assigned);
      }
    }
    for (const id of covered) {
      if (parents.has(id)) continue;
      if (!grouped.has(id)) {
        parents.set(id, []);
        continue;
      }
      const fallback = topics.get(id)?.parentIds.find(parent => retained.has(parent)) ?? proposedNames.keys().next().value ?? retained.values().next().value;
      if (fallback === undefined) return invalid();
      parents.set(id, [fallback]);
    }
  }

  /** @type {Map<string, TopicRegroupSnapshot['topics']>} */
  const members = new Map();
  // Out-of-batch edges keep their original parents, including islands outside the destination cap.
  for (const topic of snapshot.topics) {
    for (const parent of parents.get(topic.id) ?? topic.parentIds) {
      const children = members.get(parent) ?? [];
      children.push(topic);
      members.set(parent, children);
    }
  }
  const shownTitles = [
    ...snapshot.topics.filter(({ id, title }) => covered.has(id) && title !== null),
    ...snapshot.islands.filter(({ id, title }) => shown.has(id) && title !== null),
  ];
  const requestSources = shownTitles.flatMap(({ titleSources }) => titleSources ?? []);
  const requestCards = shownTitles.flatMap(({ cardSources }) => cardSources ?? []);
  const modelSources = [...new Map(requestSources.map(source => [source.memoryId, source])).values()];
  /** @type {Map<string, {id: string; title: string; create: boolean; sources: TopicTitleSource[]; cardSources: TopicTitleCardSource[]}>} */
  const namesToWrite = new Map();
  const names = new Set(snapshot.islands.flatMap(({ id, title }) =>
    title !== null && (proposal.mode === 'join' || members.has(id)) && !proposedNames.has(id) ? [titleKey(title)] : []));
  /** @param {string} id @param {string} title @param {boolean} create @param {TopicTitleSource[]} sources @param {TopicTitleCardSource[]} [copiedCards] */
  const writeName = (id, title, create, sources, copiedCards = []) => {
    const key = titleKey(title);
    if (names.has(key)) throw new CoreError('moc_title_conflict');
    names.add(key);
    namesToWrite.set(id, { id, title, create,
      sources: [...new Map([...modelSources, ...sources].map(source => [source.memoryId, source])).values()],
      cardSources: uniqueTitleCardSources([...requestCards, ...copiedCards]) });
  };
  /** @param {string} title */
  const memberName = title => {
    let name = title;
    for (let suffix = 2; names.has(titleKey(name)); suffix++) {
      const label = ' ' + suffix;
      name = [...title].slice(0, 120 - label.length).join('') + label;
    }
    return name;
  };
  for (const [id, { title, create, proposedMembers }] of proposedNames) {
    const actual = new Set(members.get(id)?.map(({ id }) => id));
    if (proposedMembers.every(member => actual.has(member))) writeName(id, title, create, []);
  }
  for (const [id, { create }] of proposedNames) {
    if (namesToWrite.has(id)) continue;
    // The model may have used members whose excess edges were removed.
    const source = members.get(id)?.find(({ title }) => title !== null);
    if (source?.title) writeName(id, memberName(source.title), create, source.titleSources, source.cardSources);
  }
  if (proposal.mode === 'full') {
    const masked = repairableIslandNames(snapshot);
    let madeProgress = masked.some(({ id }) => !members.has(id) || namesToWrite.has(id));
    for (const { id } of masked) {
      const children = members.get(id);
      if (!children || namesToWrite.has(id)) continue;
      let source = children.find(({ title }) => title !== null);
      if (!source) {
        const coveredTopics = snapshot.topics.filter(({ id, members }) => members > 0 && (parents.get(id)?.length ?? 0) > 0);
        source = coveredTopics.find(({ id }) => (parents.get(id)?.length ?? MAX_PARENTS) < MAX_PARENTS);
        if (!source && !madeProgress) {
          // Reserve a parent when every proposed assignment was already at the cap.
          source = coveredTopics[0];
          const selected = source && parents.get(source.id);
          const removed = selected?.pop();
          if (removed !== undefined) {
            const remaining = members.get(removed)?.filter(({ id }) => id !== source?.id) ?? [];
            if (remaining.length) members.set(removed, remaining);
            else members.delete(removed);
            // A changed group needs a name derived from a remaining visible member.
            const prior = namesToWrite.get(removed);
            if (prior) {
              namesToWrite.delete(removed);
              names.delete(titleKey(prior.title));
              const evidence = remaining.find(({ title }) => title !== null);
              if (evidence?.title) writeName(removed, memberName(evidence.title), prior.create, evidence.titleSources, evidence.cardSources);
            }
          }
        }
        if (source) {
          parents.get(source.id)?.push(id);
          children.push(source);
        }
      }
      if (!source?.title) continue;
      writeName(id, memberName(source.title), false, source.titleSources, source.cardSources);
      madeProgress = true;
    }
  }
  const deleted = proposal.mode === 'full' ? snapshot.islands.filter(({ id }) => !members.has(id)).map(({ id }) => id) : [];
  const titles = [...namesToWrite.values()];

  const assignments = [...parents].flatMap(([id, selected]) => {
    const before = topics.get(id)?.parentIds ?? [];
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
