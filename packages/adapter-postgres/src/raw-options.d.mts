import type { OwnerId, Scope } from "../../core/src/ports/common.d.ts";
import type { FingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import type { CaptureOptions } from "./capture.mjs";
import type { Connection } from "./driver.mjs";
import type { Run } from "./uow.mjs";

type CardSourceAddress = { client: string; sessionId: string; messageId?: string };

export type CardPurge = (
  query: Connection["query"], run: Run, scope: Scope, sources: readonly CardSourceAddress[], memoryId?: string,
) => Promise<void>;

export interface RawOptions extends Pick<CaptureOptions, "lineageSecret" | "hashSessionKey" | "wholeDocuments"> {
  /** Use the card store's purge hook inside the current owner transaction. */
  purgeCards?: CardPurge;
  /** Set it here and on the suppression store. A forget then keeps the other memories that cite the forgotten
   * memory's own message, or a copy of it, when that message has more sentences than the forgotten text. Default: they are hidden. */
  keepSiblingMemories?: boolean;
  /** Set it when the database has the columns of migrations 0037 to 0039, together with the capability of the same
   * name. A message then keeps its text as it was written beside the converted text. */
  originalText?: boolean;
  /** With `wholeDocuments`: the sessions of the documents that a forget is also about. It looks for its words in them as in a
   * conversation, and deletes their text. The documents that the forgotten memory cites are erased in any case. All others stay.
   * Default: none. */
  forgottenDocuments?: readonly string[];
  /** With `wholeDocuments`: gets the sessions of the other documents that say what a forget is about, or something very much like it,
   * before the forget commits.
   * It is called once for each forget that has a text to look for, also with an empty list. A transaction that is tried again
   * calls it again. */
  onDocuments?(sessionIds: readonly string[]): void;
  /** Current and retained owner keys, identified by the pipeline that derived them. */
  fingerprintKeys?(owner: OwnerId): readonly {
    key: FingerprintKey;
    pipeline: "core" | "hosted-v1";
  }[] | Promise<readonly { key: FingerprintKey; pipeline: "core" | "hosted-v1" }[]>;
}
