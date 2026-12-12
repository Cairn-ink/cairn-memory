import type { ErrorCode } from '../errors.mjs';
import type { Tx, UnitOfWorkOptions } from '../ports/unit-of-work.d.ts';
import type { TopicRegroupCounts } from '../ports/topics.d.ts';
import type { PlacePendingOptions } from './batch.mjs';

/** A storage adapter's private preparation for the read-only and writer checks. */
export interface RegroupMaskPreparation {
  /** Adapter options for certifying the prepared read snapshot. */
  readonly readOptions?: UnitOfWorkOptions & { readOnly: true };
  run<T>(tx: Tx, work: () => Promise<T>): Promise<T>;
  isMiss(error: unknown): boolean;
  clear(): void;
  close(): void;
}

export type RegroupOptions = Omit<PlacePendingOptions, 'catalogLimit' | 'memories'> & {
  memories: Pick<PlacePendingOptions['memories'], 'get'>;
  /** IDs from this run's placement createdTopics. Only visible, unparented L1s may join. */
  newTopicIds?: readonly string[];
};

export type RegroupResult =
  | { status: 'idle'; mode: 'idle' }
  | ({ status: 'applied'; mode: 'join' | 'full' } & TopicRegroupCounts)
  | { status: 'failed'; mode: 'join' | 'full'; error: { code: ErrorCode; retryable: boolean } };

export function regroupTopics(options: RegroupOptions): Promise<RegroupResult>;
export function regroupNameLanguage(texts: Iterable<string>): string;
