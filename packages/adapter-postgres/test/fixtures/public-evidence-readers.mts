import type { Tx } from "@cairn-ink/core";
import { createRawVisibility, readVisibility, selectMemory, type Connection } from "@cairn-ink/adapter-postgres";

declare const query: Connection["query"];
declare const tx: Tx;
declare const cache: Map<string, never>;
const owner = "owner";
const readRaw = createRawVisibility({
  lineageSecret: "fixture-secret",
  hashSessionKey: (client, sessionId) => `${client}/${sessionId}`,
  onLineageOverflow: count => count.toFixed(),
  fingerprintKeys: async () => [],
});
const raw = await readRaw(query, owner, null);
await raw.visibleBatch([]);
const visibility = await readVisibility(query, owner);
const entry = await selectMemory(query, owner, null, "id");
// @ts-expect-error An exact lookup can miss.
entry.memory;
if (entry) {
  await visibility.check([entry], true);
  entry.memory.text.toUpperCase();
  // @ts-expect-error The memory text is a string.
  entry.memory.text.toFixed();
}

// @ts-expect-error A signing secret is required.
createRawVisibility({});
// @ts-expect-error A key provider returns fingerprint keys.
createRawVisibility({ lineageSecret: "fixture-secret", fingerprintKeys: () => ["invalid"] });
// @ts-expect-error Raw reads require a query function.
await readRaw(tx, owner, null);
// @ts-expect-error Suppression reads require a query function.
await readVisibility(tx, owner);
// @ts-expect-error Memory reads require a query function.
await selectMemory(tx, owner, null, "id");
// @ts-expect-error The public memory reader accepts personal scope only.
await selectMemory(query, owner, "named scope", "id");
// @ts-expect-error The public suppression reader loads fresh facts.
await readVisibility(query, owner, undefined, cache);
