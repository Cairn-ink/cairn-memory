import type { Scope } from "./common.d.ts";
import type { Tx } from "./unit-of-work.d.ts";

interface RawCorrectionSession {
  client: string;
  sessionId: string;
}

export interface RawCorrectionAddress extends RawCorrectionSession {
  messageId: string;
}

export type RawAppliedRef = string | RawCorrectionAddress;
export type RawCorrectionState = RawCorrectionStep["state"];

export interface RawCorrectionView {
  id: string;
  start: number;
  end: number;
  original: string;
  after: string;
  atMs: number;
  history: { after: string; atMs: number; state: RawCorrectionState }[];
}

export type RawAppliedResult = { status: "not_found" } |
  RawCorrectionAddress & {
    status: "visible";
    ref: string;
    role: "user" | "assistant";
    occurredAtMs: number | null;
    text: string;
    correctable: boolean;
    version: number;
    corrections: RawCorrectionView[];
  };

export interface RawCorrectionExportView {
  raw: RawCorrectionAddress;
  start: number;
  end: number;
  original: string;
  after: string;
  atMs: number;
  state: RawCorrectionState;
}

export interface RawCorrectionMember {
  address: RawCorrectionAddress;
  rawId: string;
  rawDigest: string;
  messageMac: string | null;
  contentMac: string | null;
}

export interface RawCorrectionStep {
  correctionId: string;
  start: number;
  end: number;
  after: string;
  createdAtMs: number;
  amends: string | null;
  state: "active" | "amended" | "withdrawn";
}

export interface VersionedRawCorrectionStep extends RawCorrectionStep {
  /** The per-message version produced by this write. */
  version: number;
}

export interface RawCorrectionApplied {
  text: string;
  hash: string;
}

interface RawCorrectionVersion {
  rawId: string;
  version: number;
  applied: RawCorrectionApplied | null;
}

interface RawCorrectionAddressEntry extends RawCorrectionVersion {
  address: RawCorrectionAddress;
  rawDigest: string;
  steps: (VersionedRawCorrectionStep & { groupId: string })[];
}

export interface RawCorrectionWriteMember extends RawCorrectionMember {
  expectedVersion: number;
  step: RawCorrectionStep;
}

export interface RawCorrectionExportItem extends VersionedRawCorrectionStep {
  groupId: string;
  address: RawCorrectionAddress;
  rawId: string;
}

export interface RawCorrectionStore {
  component(tx: Tx, scope: Scope, address: RawCorrectionAddress):
    Promise<{ root: RawCorrectionMember; members: RawCorrectionMember[] } | null>;
  forAddresses(tx: Tx, scope: Scope, addresses: readonly RawCorrectionAddress[]):
    Promise<(RawCorrectionAddressEntry | null)[]>;
  applied(tx: Tx, scope: Scope, rawIds: readonly string[]):
    Promise<Map<string, RawCorrectionApplied & { version: number }>>;
  write(tx: Tx, scope: Scope, group: { groupId: string; members: readonly RawCorrectionWriteMember[] }):
    Promise<{ status: "stale"; index: number } | { status: "written"; members: RawCorrectionVersion[] }>;
  recordReceipt(tx: Tx, scope: Scope, input: { correctionId: string; saveId: string; receipt: Record<string, unknown> }):
    Promise<void>;
  bySaveId(tx: Tx, scope: Scope, saveId: string): Promise<Record<string, unknown> | null>;
  deleteFor(tx: Tx, scope: Scope, rawIds: readonly string[]): Promise<{ corrections: number; applied: number }>;
  countBySessions(tx: Tx, scope: Scope, sessions: readonly RawCorrectionSession[]): Promise<number[]>;
  exportPage(tx: Tx, scope: Scope, cursor: string | null, limit: number):
    Promise<{ items: RawCorrectionExportItem[]; cursor: string | null }>;
}
