import type { TopicMemoryGuard } from '../ports/topics.d.ts';
import type { ClassificationCatalogItem } from './catalog.mjs';

export interface NewPlacementTopic {
  title: string;
  parentL2Ids: string[];
  newL2Title?: string;
}

export interface PlacementItem {
  memoryId: string;
  parentIds: string[];
  newL1?: NewPlacementTopic;
}

export interface PlacementProposal {
  items: PlacementItem[];
}

export const REOFFERS: 1;
export function uniqueIds(input: unknown, max: number, min?: number): string[];
export function memoryGuards(input: unknown, ids: readonly string[]): TopicMemoryGuard[];
export function placementOfferState(value: unknown): number | null | undefined;
export function placementTitle(input: unknown): string;
export function placementTopic(input: unknown): NewPlacementTopic;
export function placementProposal(input: unknown, requestedIds?: readonly string[], limit?: number): PlacementProposal;
export function checkProposalAgainstCatalog(
  proposal: PlacementProposal, shownMap: readonly ClassificationCatalogItem[], mapExhausted: boolean,
): void;
