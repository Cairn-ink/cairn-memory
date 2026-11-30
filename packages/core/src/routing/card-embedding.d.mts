import type { ContextReadSet, DocumentCardStore, Scope } from "../ports/index.d.ts";

type Backlog = NonNullable<DocumentCardStore["embeddingBacklog"]>;
type BacklogCard = { id: string; bodyRevision: number; contentHash: string; title: string | null; body: string };

export function validateCardEmbeddingTarget(model: unknown, dimensions: number): void;
export function usableCardEmbedding(vector: ArrayLike<number> | undefined, dimensions: number): boolean;
export function collectCardEmbeddingBacklog<Card extends BacklogCard>(
  readSet: ContextReadSet,
  options: Parameters<Backlog>[2],
  page: (scope: Scope, after: string, count: number) => Promise<Card[]>,
  missingVisible: (scope: Scope, examined: Card[]) => Promise<Card[]>,
): ReturnType<Backlog>;
