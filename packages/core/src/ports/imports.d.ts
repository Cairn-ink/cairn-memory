import type { Scope } from "./common.d.ts";
import type { Tx } from "./unit-of-work.d.ts";

export interface UndoImportInput {
  client: string;
  importId: string;
}

export interface UndoImportCounts {
  sessions: number;
  rawDeleted: number;
  receiptsDeleted: number;
  memoriesDeleted: number;
  memoriesRepointed: number;
  cardsDeleted: number;
  amendmentsDeleted: number;
  eventsDeleted: number;
  eventMessagesBlanked: number;
}

export interface UndoImportResult extends UndoImportCounts {
  chunks: number;
}

export interface ImportStore {
  /** Process one page of sessions under the owner's pause lock. */
  undo(tx: Tx, scope: Scope, input: UndoImportInput, after: string | null): Promise<UndoImportCounts & {
    next: string | null;
    deletedMemoryIds: string[];
  }>;
}
