import { scrypt, scryptSync } from "node:crypto";
import { promisify } from "node:util";

const derivation = (endpoint, token) =>
  [JSON.stringify([endpoint, token]), "cairn-context-read-account-v1", 32, { N: 4096, r: 8, p: 1 }];

/**
 * Tells two saved tokens or endpoints apart without keeping either. The value
 * is derived from the token, so it goes through a KDF and is stored only in
 * this plugin's own private state.
 */
export async function accountFingerprint(endpoint, token) {
  return (await promisify(scrypt)(...derivation(endpoint, token))).toString("hex");
}

/** The same value at once, without waiting for a free thread-pool worker. */
export const accountFingerprintNow = (endpoint, token) => scryptSync(...derivation(endpoint, token)).toString("hex");
