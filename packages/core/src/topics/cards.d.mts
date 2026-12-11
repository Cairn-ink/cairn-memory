import type { ErrorCode } from '../errors.mjs';
import type {
  CardPlacementProposal, DocumentCardStore, Scope, StoredDocumentCardRecord, TopicCardGuard, TopicCardPlacementGuard,
  TopicStore, UnitOfWork, VisibilityFence,
} from '../ports/index.d.ts';
import type { ClassificationCatalog, ClassifyPlacementOptions } from './classify.mjs';

export interface PlacePendingCardsBatchOptions {
  uow: UnitOfWork;
  scope: Scope;
  placement: TopicStore;
  documentCards: Pick<DocumentCardStore<StoredDocumentCardRecord>, 'get' | 'visibilityInputs'>;
  fence: VisibilityFence;
  /** Catalog page size. Integer from 1 to 200, default 100. */
  catalogLimit?: number;
  classify(snapshot: { cards: Array<TopicCardGuard & { content: string; topicHints?: string[] }> }, catalog: ClassificationCatalog,
    options: { validateFresh(): Promise<void> }): Promise<CardPlacementProposal>;
}

export type PlacePendingCardsOptions = Omit<PlacePendingCardsBatchOptions, 'classify'> &
  Pick<ClassifyPlacementOptions, 'model' | 'deadline' | 'signal' | 'onDiagnostic'> &
  Required<Pick<ClassifyPlacementOptions, 'gate'>>;

export type PlacePendingCardsResult =
  | { status: 'idle' }
  | ({ status: 'applied' } & Awaited<ReturnType<TopicStore['applyCardPlacement']>>)
  | { status: 'failed'; error: { code: ErrorCode; retryable: boolean } }
  | ({
    status: 'failed';
    error: { code: ErrorCode; retryable: boolean };
    phase: 'snapshot' | 'pre_model';
  } & (
    | { blame: 'batch'; cards: TopicCardPlacementGuard[]; receipt?: never }
    | {
      blame?: 'none';
      cards?: never;
      /** `true` means core committed the single-item failure write for this card.
       * The store records the failure unless the card changed after the pick (new hash or offer state,
       * hidden or removed). In that case nothing is recorded and the changed card is offered again on
       * its own terms. The caller proceeds without splitting or backing off in either case. */
      receipt?: true;
    }
  ));

export function placePendingCardsBatch(options: PlacePendingCardsBatchOptions): Promise<PlacePendingCardsResult>;
export function placePendingCards(options: PlacePendingCardsOptions): Promise<PlacePendingCardsResult>;
