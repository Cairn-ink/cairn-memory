import assert from "node:assert/strict";
import { test } from "node:test";
import { syntheticHooks } from "@cairn-ink/conformance/host-write-hooks";
import { clock, absent } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

test("a keyed save replay rechecks the receipt after forget", async () => {
  const storage = createMemoryAdapter({ hostWriteHooks: true, capabilities: { rawArchive: true } });
  const scope = { owner: "writer", namespace: null };
  const author = { kind: "mcp", client: null, sessionId: null };
  const hostRequest = { key: "notebook", fingerprint: "same" };
  const batches = [];
  let replay, retries = 0;
  const service = createMemoryService({
    storage, clock, config: { explicitWindowFence: { enabled: false } }, gate: { assertOpen() {} },
    tokens: { countTokens: () => 1 },
    model: { model: "fixture", contextWindow: 8192, countTokens: () => 1, call: assert.fail },
    embedder: { model: "fixture", dimensions: 1, async embed(...args) {
      batches.push(JSON.stringify(args));
      return args[0].map(() => Float32Array.of(1));
    } },
    hostWriteHooks: syntheticHooks({
      async beforeSave(tx, { request }) {
        if (!request || !replay) return { status: "proceed" };
        assert.deepEqual(request, hostRequest);
        retries++;
        return { status: "replay", result: replay };
      },
      async onSave(tx, { request, memory, status }) {
        if (request) replay = { status, memory, indexRevision: 1 };
      },
    }),
  });
  const session = { client: "desk", sessionId: "garden" };
  const content = "Mail the compass to azurite@example.org.";
  const text = "Celestial charts depict the solstice.";
  const receipt = { ...session, messageId: "address", role: "user", occurredAtMs: 1 };
  await service.importRawMessages(scope, [{ ...session, messages: [{ id: "address", role: "user", occurredAtMs: 1, content }] }]);
  const save = () => service.save(scope, text, author, "fact", { receipt, hostRequest });
  const { item } = await save();
  assert.equal((await save()).item.id, item.id);
  const saved = await service.save(scope, content, author, "fact");
  assert.equal((await service.forget(scope, saved.item.id, author)).status, "forgotten");
  batches.length = 0;
  const response = await save();
  assert.equal(retries, 2);
  assert.equal(response.status, "suppressed");
  absent([response, batches], [item.id, text, text.toLowerCase(), content, "revision", "relations"], "keyed replay");
  assert.deepEqual(batches, []);
});
