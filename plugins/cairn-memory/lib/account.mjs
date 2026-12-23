import { scrypt } from "node:crypto";
import { promisify } from "node:util";

/**
 * Tells two saved tokens or endpoints apart without keeping either. The value
 * is derived from the token, so it goes through a KDF and is stored only in
 * this plugin's own private state.
 */
export async function accountFingerprint(endpoint, token) {
  const key = await promisify(scrypt)(JSON.stringify([endpoint, token]), "cairn-context-read-account-v1", 32,
    { N: 4096, r: 8, p: 1 });
  return key.toString("hex");
}
