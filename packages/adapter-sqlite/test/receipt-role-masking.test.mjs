import assert from "node:assert/strict";
import { test } from "node:test";
import { hostedV1Digest } from "../../core/src/privacy/fingerprint.mjs";
import { maskedComparisonTexts, KEYLESS_MASK_WORK_UNITS } from "../../core/src/privacy/text.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch, seedFact, sha256 } from "./storage-fixtures.mjs";

const scope = { owner: "owner", namespace: null };
const selection = { owner: scope.owner, namespaces: [null] };
const unavailable = "Kiln order update. " + Array.from({ length: 95 }, (_, i) => `Order ${4100 + i} is $24.50.`).join(" ");
const masked = "The kiln contact is fixture@example.net.";
const clear = "The kiln schedule is on the noticeboard.";

for (const addressOnly of [false, true]) {
  for (const [verdict, content] of [["masked", masked], ["unavailable", unavailable]]) {
    test(`SQLite receipt roles withhold ${verdict} ${addressOnly ? "address-only" : "excerpted"} evidence`, async t => {
      const file = scratch();
      let adapter;
      t.after(async () => {
        try { await adapter?.close(); }
        finally { file.remove(); }
      });
      if (verdict === "unavailable") assert.equal(maskedComparisonTexts(content, undefined, KEYLESS_MASK_WORK_UNITS), null);
      adapter = createSqliteAdapter(await openStorage(file.path), { capabilities: { contextRead: true, contextRawRead: true } });
      const read = run => adapter.uow.run(scope.owner, { readOnly: true }, run);
      const write = run => adapter.uow.run(scope.owner, { pauseLock: true }, run);
      const key = { scope, client: "fixture", sessionId: "session", eventId: "capture", payloadDigest: sha256(content) };
      const messages = [{ id: "turn", role: "user", occurredAtMs: 1, content }];
      const receipt = { client: key.client, sessionId: key.sessionId, messageId: "turn", role: "user", occurredAtMs: 1,
        ...(addressOnly ? {} : { excerpt: verdict === "masked" ? masked : "Kiln order update." }) };
      const text = "Kiln maintenance takes place on Mondays.";
      const entry = { content: text, kind: "fact", confidence: 1, embedding: null, textHash: "sha256:" + sha256(text.toLowerCase()) };
      assert.equal((await write(tx => adapter.capture.admit(tx, key, messages))).status, "admitted");
      const claim = await write(tx => adapter.capture.claim(tx, key, messages, { leaseMs: 10_000 }));
      assert.equal(claim.status, "claimed");
      await write(tx => adapter.capture.beginDispatch(tx, claim.token));
      const { memories: [{ id, revision }] } = await write(async tx => {
        await adapter.capture.assertEligible(tx, key, [0]);
        const finished = await adapter.capture.finish(tx, claim.token, [{ ...entry, receipts: [receipt] }]);
        await adapter.raw.archive(tx, key, messages);
        return finished;
      });
      await write(tx => adapter.memories.touchDuplicate(tx, scope, id,
        [{ ...receipt, sessionId: "separate", role: "assistant", excerpt: clear }], { confidence: 1 }, 2));
      const ref = { type: "memory", id, namespace: null };
      const roles = async () => (await read(tx => adapter.receiptRoles.roles(tx, selection, [ref]))).get(0)?.sort();
      const deliveryRoles = async () => (await read(tx => adapter.contextRead.evidence(tx, { ...selection, accessGenerations: [1] },
        [{ type: "memory", scope, id, revision }], "current")))[0].receipts.map(({ role }) => role).sort();
      assert.deepEqual(await deliveryRoles(), ["assistant", "user"]);
      assert.deepEqual(await roles(), ["assistant", "user"]);
      await seedFact(adapter, { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
        text: { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
      const slots = await read(tx => adapter.contextRead.evidence(tx, { ...selection, accessGenerations: [1] },
        [{ type: "memory", scope, id, revision }], "current"));
      assert.deepEqual(slots, [null]);
      for (const marker of [id, text, clear, content]) assert.ok(!JSON.stringify(slots).includes(marker));
      assert.deepEqual(await roles(), ["assistant"], "A withheld SQLite receipt must not contribute its role");
    });
  }
}
