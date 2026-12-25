import type { CaptureClaim, CaptureFinish, CaptureKey, CaptureMessage, SourceFilter } from "../../core/src/ports/capture.d.ts";
import type { OwnerId } from "../../core/src/ports/common.d.ts";
import type { FingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import type { Connection } from "./driver.mjs";

type CaptureKeys = readonly (FingerprintKey | { key: FingerprintKey; pipeline: "core" | "hosted-v1" })[];

export interface CaptureOptions {
  /** Same active and retained owner ring as Raw archive. */
  fingerprintKeys?(owner: OwnerId): CaptureKeys | Promise<CaptureKeys>;
  now?: () => number;
  /** Non-empty, stable signing secret for the hosted service's capture lineage MACs. */
  lineageSecret: string;
  /** Host-supplied synchronous hash of a plain session reference. Null means unavailable. */
  hashSessionKey?: (client: string, sessionId: string) => string | null;
  /** Judge a saved document as a whole: a text that somebody asked to save, in a session that starts with `mcp-save:`, with its original
   * stored. It is hidden only when all of it is forgotten, with or without its title and with any last mark. One that says something
   * forgotten among other things stays, without that memory. Set it on every store. Default: documents are judged like conversations. */
  wholeDocuments?: boolean;
  textMarks?: boolean;
  nearDuplicate?: boolean;
  allowNonNullNamespace?: boolean;
  /** See `RawOptions.originalText`. */
  originalText?: boolean;
  /** As for the memory store. */
  maxOwnRows?: number;
}

export function createPostgresCapturePorts(options: CaptureOptions): Required<CaptureClaim> & SourceFilter & Required<CaptureFinish>;

export function terminateDirectClaims(
  query: Connection["query"], owner: string, source: { client: string; sessionId: string },
): Promise<boolean>;

export function blankForgottenMessages(
  query: Connection["query"], run: import("./uow.mjs").Run, key: Pick<CaptureKey, "scope" | "client" | "sessionId">,
  batch: CaptureMessage[], signer: import("./capture-source.mjs").Signer,
): Promise<void>;

/** @internal Revalidate the dispatch batch against the archive writer's own snapshot. */
export function preparedArchive(token: object, key: CaptureKey, batch: CaptureMessage[],
  snapshot: { facts: readonly unknown[]; keys: readonly FingerprintKey[] }): Promise<Set<number> | undefined>;
