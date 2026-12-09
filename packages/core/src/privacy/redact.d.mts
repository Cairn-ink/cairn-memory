export declare const PRIVACY_REDACTION_VERSIONS: Readonly<{ v1: 1; hostedCurrent: 2; core: 3 }>;
export declare const REDACT_CORE_POLICY: "union";

/** Frozen v1 rules for historical fingerprints. */
export declare function redactV1(text: string): string;
export declare function redactHostedCurrent(text: string): string;
/** Masks the union of v1 and hosted-current matches. */
export declare function redactCore(text: string): string;

/** One pass of the core policy, with UTF-16 offsets in the original text. */
export declare function coreRedactionMasks(text: string): [start: number, end: number][];
/** @internal Collects the secret values removed by either redaction policy. */
export declare function collectRedactedSecretValues(text: string, values: Set<string>): void;

export type Mask = [start: number, end: number];

export function mergeMasks(ranges: Mask[]): Mask[];
export function applyMasks(text: string, masks: Mask[]): string;
export function mayHaveHistoricalSecret(text: string): boolean;
/** Necessary syntax for any V1 memory secret rule, including URL credentials. */
export function mayHaveMemorySecretV1(text: string): boolean;
export const MEMORY_SECRET_TRIGGERS_V1: readonly RegExp[];
export function memorySecretMasks(text: string): Mask[];
export function urlCredentialMasks(text: string): Mask[];
export function maskSecrets(text: string): string;
