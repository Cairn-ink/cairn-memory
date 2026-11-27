import type { BigIntStats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

export function contentSafetyInventory(db: DatabaseSync): string;
export function sameDirectory(actual: BigIntStats, expected: BigIntStats): boolean;
export function byteDigest(path: string, sync?: boolean): string;
export function syncDirectory(path: string): void;
export function assertPrivateDirectory(path: string): BigIntStats;
export function entry(path: string): BigIntStats | undefined;
export function privateFile(path: string): BigIntStats;
export function privateLocation(path: string): { path: string; parent: string; check(): void };
export function pinColdFile(path: string): { path: string; stat: BigIntStats; check(): void };
export class LegacyRefusal extends Error { readonly code: string }
