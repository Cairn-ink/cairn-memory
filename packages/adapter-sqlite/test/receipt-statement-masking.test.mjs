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
    test(`SQLite receipt statements withhold ${verdict} ${addressOnly ? "address-only" : "excerpted"} evidence`, async t => {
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
      const messages = [{ id: "turn", role: "user", occurredAtMs: 30, content }];
      const receipt = { client: key.client, sessionId: key.sessionId, messageId: "turn", role: "user", occurredAtMs: 30,
        ...(addressOnly ? {} : { excerpt: verdict === "masked" ? masked : "Kiln order update." }) };
      const text = "Kiln maintenance takes place on Mondays.";
      const entry = { content: text, kind: "fact", confidence: 1, embedding: null, textHash: "sha256:" + sha256(text.toLowerCase()) };
      assert.equal((await write(tx => adapter.capture.admit(tx, key, messages))).status, "admitted");
      const claim = await write(tx => adapter.capture.claim(tx, key, messages, { leaseMs: 10_000 }));
      assert.equal(claim.status, "claimed");
      await write(tx => adapter.capture.beginDispatch(tx, claim.token));
      const { memories: [{ id }] } = await write(async tx => {
        await adapter.capture.assertEligible(tx, key, [0]);
        const finished = await adapter.capture.finish(tx, claim.token, [{ ...entry, receipts: [receipt] }]);
        await adapter.raw.archive(tx, key, messages);
        return finished;
      });
      const assistant = { ...receipt, sessionId: "separate", role: "assistant", occurredAtMs: 10, excerpt: clear };
      await write(tx => adapter.memories.touchDuplicate(tx, scope, id, [assistant], { confidence: 1 }, 2));
      const { receiptRoles } = adapter;
      const refs = [{ type: "memory", id, namespace: null }];
      const roles = async () => (await read(tx => receiptRoles.roles(tx, selection, refs))).get(0);
      const statement = async () => (await read(tx => receiptRoles.statements(tx, selection, refs))).get(0);
      async function check(expectedRoles, latestAtMs) {
        const visible = await roles();
        assert.deepEqual([...visible].sort(), expectedRoles);
        assert.deepEqual(await statement(), { roles: visible, latestAtMs });
      }
      await check(["assistant", "user"], 30);
      await seedFact(adapter, { ...scope, actionId: "mask", origin: "forget", kind: "text", mode: "exact",
        text: { digests: [await hostedV1Digest("The kiln contact is [REDACTED].")], maskedSpans: 1 } });
      await check(["assistant"], 10);

      // With both roles already visible, a later receipt still needs a mask verdict.
      const second = { ...assistant, sessionId: "second", role: "user", occurredAtMs: 15, excerpt: "The workshop opens early." };
      const last = { ...second, sessionId: "third", occurredAtMs: 40, excerpt: "The backup contact is office@example.org." };
      for (const extra of [second, last]) {
        await write(tx => adapter.memories.touchDuplicate(tx, scope, id, [extra], { confidence: 1 }, extra.occurredAtMs));
      }
      await check(["assistant", "user"], 40);
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      let failures = 0;
      t.mock.method(crypto.subtle, "digest", async (algorithm, bytes) => {
        if (new TextDecoder().decode(bytes).toLowerCase().includes("backup contact is [redacted]")) {
          failures++;
          throw new Error("Mask digest unavailable");
        }
        return digest(algorithm, bytes);
      });
      const projected = await statement();
      assert.ok(failures > 0);
      assert.equal(projected.latestAtMs, 15);
      failures = 0;
      assert.deepEqual(await roles(), projected.roles);
      assert.ok(failures > 0, "roles and statements must check the same receipts on digest failure");
    });
  }
}
