import type { CaptureClaim, CaptureFinish, CaptureKey, CaptureMessage, SourceFilter } from "../../core/src/ports/capture.d.ts";
import type { Connection } from "./driver.mjs";

export interface CaptureOptions {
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
