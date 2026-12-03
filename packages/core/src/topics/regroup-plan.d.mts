import type {
  Topic, TopicRegroupCounts, TopicRegroupProposal, TopicRegroupSnapshot, TopicTitleSource,
} from '../ports/topics.d.ts';

export const MAX_ISLANDS: 8;
export function topicRegroupSnapshot(indexRevision: number, catalog: Topic[], counts: ReadonlyMap<string, number>,
  sources: ReadonlyMap<string, TopicTitleSource[]>): TopicRegroupSnapshot;
export function regroupCandidates(snapshot: TopicRegroupSnapshot, mode: TopicRegroupProposal['mode']): TopicRegroupSnapshot['topics'];
export function regroupMode(snapshot: TopicRegroupSnapshot): 'idle' | 'join' | 'full';
export function validateRegroupProposal(snapshot: TopicRegroupSnapshot, mode: TopicRegroupProposal['mode'], output: unknown,
  decodeId?: (id: string) => string | undefined): TopicRegroupProposal;
export function planTopicRegroup(snapshot: TopicRegroupSnapshot, proposal: TopicRegroupProposal, newId: () => string): {
  titles: Array<{ id: string; title: string; sources: TopicTitleSource[]; create: boolean }>;
  assignments: Array<{ id: string; parentIds: string[] }>;
  deleted: string[];
  counts: TopicRegroupCounts;
};
