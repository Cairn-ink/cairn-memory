import assert from "node:assert/strict";
import { test } from "node:test";
import { engineLegacyDigest, hostedV1Digest, sha256Hex } from "../../core/src/privacy/fingerprint.mjs";
import { receiptExcerpt } from "../../core/src/privacy/text.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import { factSlot } from "../src/index.mjs";
import { retainedReceiptVisible } from "../src/receipt-source.mjs";

const scope = { owner: "fixture", namespace: null };
const id = "turn";
const client = "fixture";
const receipt = { client, sessionId: "capture", messageId: id, role: "user", occurredAtMs: 1 };
const contact = "The kiln contact is first@example.net.";
const full = "The kiln schedule is on the noticeboard. ".repeat(24) + contact;

async function fixture(content, text) {
  const fact = { ...scope, actionId: "forget", origin: "forget", kind: "text", mode: "exact", text };
  const factRow = { fact_id: "fact", action_id: fact.actionId, incarnation: await sha256Hex(factIncarnationBody(fact)),
    epoch: "1", created_at_us: "1000", kind: fact.kind, mode: fact.mode, origin: fact.origin, slot: factSlot(fact), body: fact };
  let active = false;
  let textReads = 0;
  const query = async (sql, params) => {
    if (sql.includes("WITH ORDINALITY AS input(address, position)")) {
      return { rows: [{ id, content, applied: null, steps: [], applied_version: null, original_digests: null }] };
    }
    if (sql.includes("floor(EXTRACT(EPOCH FROM occurred_at) * 1000)::text AS occurred_at_ms")) {
      return { rows: content === undefined ? [] : [{ id, client, role: receipt.role, content, occurred_at_ms: "1" }] };
    }
    if (sql.startsWith("WITH owner_state AS") && (params?.[1] === true || params?.[9] === true)) {
      if (params[1] === true) textReads++;
      return { rows: active ? [factRow] : [] };
    }
    return { rows: [] };
  };
  const visible = () => retainedReceiptVisible(query, scope, receipt, undefined, undefined);
  assert.equal(await visible(), true);
  active = true;
  return { visible: await visible(), textReads };
}

for (const lane of ["original", "masked"]) {
  test(`${lane}: an unarchived address qualifies only without a marked fact`, async () => {
    const text = lane === "original" ? { digests: [await engineLegacyDigest(contact)] } :
      { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 };
    const { visible, textReads } = await fixture(undefined, text);
    assert.equal(visible, lane === "original", "a marked fact requires archived text to qualify an address");
    if (lane === "masked") assert.ok(textReads > 0, "inspect scoped marked facts even without archived text");
  });

  if (lane === "masked") test("a marked full archived turn withholds a role beyond its clean excerpt", async () => {
    assert.equal(receiptExcerpt(full).length, 800);
    assert.ok(!receiptExcerpt(full).includes(contact));
    const text = lane === "original" ? { digests: [await engineLegacyDigest(full)] } :
      { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 };
    const { visible, textReads } = await fixture(full, text);
    assert.ok(textReads > 0);
    assert.equal(visible, false);
  });
}
