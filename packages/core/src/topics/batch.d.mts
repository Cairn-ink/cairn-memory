import type { ErrorCode } from '../errors.mjs';
import type { MemoryStore, Scope, TopicMemoryGuard, TopicStore, UnitOfWork } from '../ports/index.d.ts';
import type { ClassificationCatalog, ClassificationSnapshot, ClassifyPlacementOptions } from './classify.mjs';
import type { PlacementProposal } from './proposal.mjs';

type BatchSnapshot = Pick<ClassificationSnapshot, 'memories'>;

export interface PlacePendingBatchOptions {
  uow: UnitOfWork;
  scope: Scope;
  placement: TopicStore;
  memories: Pick<MemoryStore, 'get' | 'readRevision'>;
  /** Catalog page size. Integer from 1 to 200, default 100. */
  catalogLimit?: number;
  classify(snapshot: BatchSnapshot, catalogView: ClassificationCatalog, options: {
    validateFresh(): Promise<void>;
  }): Promise<PlacementProposal>;
}

export type PlacePendingOptions = Omit<PlacePendingBatchOptions, 'classify'> &
  Pick<ClassifyPlacementOptions, 'model' | 'deadline' | 'signal' | 'onDiagnostic'> &
  Required<Pick<ClassifyPlacementOptions, 'gate'>>;

export type PlacePendingBatchResult =
  | { status: 'idle' }
  | ({ status: 'applied' } & Awaited<ReturnType<TopicStore['applyPlacement']>>)
  | { status: 'failed'; error: { code: ErrorCode; retryable: boolean } }
  | ({
    status: 'failed';
    error: { code: ErrorCode; retryable: boolean };
    phase: 'snapshot';
  } & (
    | { blame: 'batch'; memories: TopicMemoryGuard[]; receipt?: never }
    | { blame?: 'none'; memories?: never; receipt?: true }
  ));

export function placePendingBatch(options: PlacePendingBatchOptions): Promise<PlacePendingBatchResult>;
export function placePending(options: PlacePendingOptions): Promise<PlacePendingBatchResult>;
