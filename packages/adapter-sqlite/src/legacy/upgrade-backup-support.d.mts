import type { BigIntStats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

export function contentSafetyInventory(db: DatabaseSync): string;
export function sameDirectory(actual: BigIntStats, expected: BigIntStats): boolean;
export function byteDigest(path: string, sync?: boolean): string;
export function assertPrivateDirectory(path: string): BigIntStats;
export function entry(path: string): BigIntStats | undefined;
interface PrivateLocation { path: string; parent: string; check(): void }
export function privateLocation(path: string): PrivateLocation;
export function pinColdFile(path: string): { path: string; stat: BigIntStats; check(): void };
export class LegacyRefusal extends Error { readonly code: string }
export function readBackupProof(directory: string, proofName: string, dbName: string):
  { status: "partial" } | { status: "invalid" } | { status: "ready"; text: string };
export function writeBackupProof(path: string, proof: object): void;
export function publishStagedBackup(destination: PrivateLocation, prefix: string,
  write: (stage: string) => Promise<void>): Promise<void>;
