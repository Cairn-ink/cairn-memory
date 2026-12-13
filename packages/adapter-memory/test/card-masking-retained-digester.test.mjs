import assert from "node:assert/strict";
import { test } from "node:test";
import { coreDigest } from "@cairn-ink/core";
import { createMemoryAdapter } from "../src/index.mjs";

const scope = { owner: "owner", namespace: null };
const raw = "The kiln phone is 202-555-0143.";
const masked = "The kiln phone is [REDACTED].";

test("Memory hides a card when its retained signer fails on the masked spelling", async t => {
  const { documentCards, harness, keys, uow } = createMemoryAdapter({
    capabilities: { documentCards: true, fingerprintKey: true },
  });
  const retained = await keys.userKey(scope.owner);
  const alias = await coreDigest(masked, retained);
  await harness.setFingerprintSecret("rotated key");
  const active = await keys.userKey(scope.owner);
  assert.notEqual(active.id, retained.id);
  async function seedFact(actionId, digests) {
    await harness.seedFact(scope.owner, { ...scope, kind: "text", origin: "forget", mode: "exact", actionId,
      text: { digests, maskedSpans: 1 } });
  }
  await seedFact("retained-fact", [await coreDigest("An unrelated kiln spelling."), alias]);
  // Keep both signing domains live independently of the fact with the SHA alias.
  const unrelated = "The glaze room code is [REDACTED].";
  await seedFact("keyed-fact", [await coreDigest(unrelated, active), await coreDigest(unrelated, retained)]);

  const card = { id: "kiln-card", scope, origin: "manual", title: "Kiln", body: raw, contentHash: "kiln-body",
    date: null, sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
  const inserted = await uow.run(scope.owner, { pauseLock: true }, tx => documentCards.put(tx, scope, card));
  assert.equal(inserted.status, "inserted");
  const get = () => uow.run(scope.owner, { readOnly: true }, tx => documentCards.get(tx, scope, card.id));
  assert.equal(await get(), null, "a working retained signer hides the card");

  const sign = crypto.subtle.sign.bind(crypto.subtle);
  const decoder = new TextDecoder();
  let attempts = 0;
  t.mock.method(crypto.subtle, "sign", async (algorithm, key, data) => {
    const mac = await sign(algorithm, key, data);
    if (decoder.decode(data) === masked.toLowerCase() && Buffer.from(mac).toString("hex") === alias.value) {
      attempts++;
      throw new Error("Retained signer unavailable");
    }
    return mac;
  });
  const delivered = await get();
  assert.ok(attempts > 0, "the retained signer was asked to sign the masked spelling");
  assert.equal(delivered, null);
});
