import type {
  BoundTopicRegroupProposal, Topic, TopicRegroupCounts, TopicRegroupProposal, TopicRegroupSnapshot, TopicTitleSource, TopicTitleCardSource,
} from '../ports/topics.d.ts';

export function uniqueTitleCardSources(sources: readonly TopicTitleCardSource[]): TopicTitleCardSource[];
export function parseTitleCardSources(value: unknown): TopicTitleCardSource[] | null;
export const MAX_ISLANDS: 8;
export const MAX_PARENTS: 3;
export const MAX_NAME_TOPICS: 5;
export function protectedParents(snapshot: TopicRegroupSnapshot, covered: ReadonlySet<string>): Set<string>;
export function protectedTargets(snapshot: TopicRegroupSnapshot, protectedIds: ReadonlySet<string>): TopicRegroupSnapshot['islands'];
export function regroupTargets(snapshot: TopicRegroupSnapshot): TopicRegroupSnapshot['islands'];
export function repairableIslandNames(snapshot: TopicRegroupSnapshot): TopicRegroupSnapshot['islands'];
export function topicRegroupSnapshot(indexRevision: number, catalog: Topic[], counts: ReadonlyMap<string, number>,
  sources: ReadonlyMap<string, TopicTitleSource[]>,
  cardsOrBasis?: ReadonlyMap<string, TopicTitleCardSource[]> | TopicRegroupSnapshot['modeBasis'],
  modeBasis?: TopicRegroupSnapshot['modeBasis']): TopicRegroupSnapshot;
export function regroupCandidates(snapshot: TopicRegroupSnapshot, mode: TopicRegroupProposal['mode']): TopicRegroupSnapshot['topics'];
export function fullRegroupCandidates(snapshot: TopicRegroupSnapshot): TopicRegroupSnapshot['topics'];
export function regroupMode(snapshot: TopicRegroupSnapshot, newTopicIds?: ReadonlySet<string>): 'idle' | 'join' | 'full';
export function validateRegroupProposal(snapshot: TopicRegroupSnapshot, mode: TopicRegroupProposal['mode'], output: unknown,
  decodeId?: (id: string) => string | undefined, coverage?: unknown, shownIslands?: unknown): TopicRegroupProposal;
export function bindTopicRegroupProposal(snapshot: TopicRegroupSnapshot, proposal: TopicRegroupProposal): BoundTopicRegroupProposal;
export function planTopicRegroup(snapshot: TopicRegroupSnapshot, proposal: BoundTopicRegroupProposal, newId: () => string): {
  titles: Array<{ id: string; title: string; sources: TopicTitleSource[]; cardSources: TopicTitleCardSource[]; create: boolean }>;
  assignments: Array<{ id: string; parentIds: string[] }>;
  deleted: string[];
  counts: TopicRegroupCounts;
};
