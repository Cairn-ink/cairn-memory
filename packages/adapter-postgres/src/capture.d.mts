import type { CaptureClaim, CaptureFinish, CaptureKey, CaptureMessage, SourceFilter } from "../../core/src/ports/capture.d.ts";
import type { OwnerId } from "../../core/src/ports/common.d.ts";
import type { DocumentCardSourceMessage } from "../../core/src/ports/document-card.d.ts";
import type { Tx } from "../../core/src/ports/unit-of-work.d.ts";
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
  textMarks?: boolean;
  nearDuplicate?: boolean;
  allowNonNullNamespace?: boolean;
}

export function createPostgresCapturePorts(options: CaptureOptions): Required<CaptureClaim> & SourceFilter & Required<CaptureFinish>;

export function terminateDirectClaims(
  query: Connection["query"], owner: string, source: { client: string; sessionId: string },
): Promise<boolean>;

export function blankForgottenMessages(
  query: Connection["query"], key: Pick<CaptureKey, "scope" | "client" | "sessionId">, batch: CaptureMessage[],
): Promise<void>;

/** @internal Revalidate the dispatch batch against the archive writer's own snapshot. */
export function preparedArchive(token: object, key: CaptureKey, batch: CaptureMessage[],
  snapshot: { facts: readonly unknown[]; keys: readonly FingerprintKey[] }): Promise<Set<number> | undefined>;

/** @internal True when an amendment from this capture must not be written: its source is not a non-empty
 * slot of the capture's stored outbox in the same session, or the address is denied, or the session is fenced. */
export function amendmentSourceDenied(
  query: Connection["query"], capture: CaptureKey, source: DocumentCardSourceMessage | null,
): Promise<boolean>;

/** @internal Raw from a capture finished in this transaction may only carry its lease's unchanged, non-empty messages. */
export function assertCaptureRaw(tx: Tx, key: CaptureKey, messages: readonly CaptureMessage[]): void;

/** @internal Card sources in a captured session may only cite unchanged, non-empty messages of a capture finished in this transaction. */
export function assertCaptureCardSources(tx: Tx, sources: readonly (DocumentCardSourceMessage | null | undefined)[]): void;
