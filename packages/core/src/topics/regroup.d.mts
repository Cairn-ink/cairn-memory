import type { ErrorCode } from '../errors.mjs';
import type { TopicRegroupCounts } from '../ports/topics.d.ts';
import type { PlacePendingOptions } from './batch.mjs';

export type RegroupOptions = Omit<PlacePendingOptions, 'catalogLimit' | 'memories'> & {
  memories: Pick<PlacePendingOptions['memories'], 'get'>;
};

export type RegroupResult =
  | { status: 'idle'; mode: 'idle' }
  | ({ status: 'applied'; mode: 'join' | 'full' } & TopicRegroupCounts)
  | { status: 'failed'; mode: 'join' | 'full'; error: { code: ErrorCode; retryable: boolean } };

export function regroupTopics(options: RegroupOptions): Promise<RegroupResult>;
export function regroupNameLanguage(texts: Iterable<string>): string;
