import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { serveStdio } from "../../../packaging/core-local/host.mjs";
import { createMemoryAdapter } from "../../adapter-memory/src/index.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { snapshotReader } from "../src/privacy/withholds.mjs";

const owner = "fixture";
const scope = { owner, namespace: "personal\0" };
const source = { kind: "mcp", client: null, sessionId: null };
const privateFields = /maskedSpans|bracketGrams|exactAnchors/u;
const forgotten = "tel 0912345678";
const restated = "tel 0277779999";
const newPhone = "Call me at 0223456789 tomorrow.";
const newEmail = "Email the invoice to billing@example.org please.";

function fixture() {
  const storage = createMemoryAdapter({ capabilities: { fingerprintKey: true, inspect: true, rawArchive: true } });
  const sends = [];
  const embeddings = [];
  let now = 10_000;
  let sequence = 0;
  let candidate;
  const service = createMemoryService({
    storage, config: {},
    clock: { nowMs: () => now++, monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") },
    gate: { assertOpen() {} },
    tokens: { countTokens: () => 1 },
    model: { model: "test", contextWindow: 32_768, countTokens: () => 1,
      async call(stage, request) {
        sends.push({ stage, request });
        return { items: [{ content: candidate, sourceIndices: [0], kind: "fact", confidence: 0.9 }] };
      } },
    embedder: { model: "test", dimensions: 3, async embed(texts) {
      embeddings.push(...texts);
      return texts.map(text => text.includes("tomorrow") ? new Float32Array([0, 1, 0])
        : text.includes("invoice") ? new Float32Array([0, 0, 1]) : new Float32Array([1, 0, 0]));
    } },
  });
  async function capture(content) {
    candidate = content;
    const event = { client: "client", sessionId: "session-" + ++sequence, eventId: "event-" + sequence };
    assert.equal((await service.enqueueCapture(scope, { ...event, messages: [
      { id: "turn-" + sequence, content, role: "user", occurredAtMs: now++ },
    ] })).status, "accepted");
    const result = await service.runCapture(scope, event);
    assert.equal(result.status, "done", result.code);
    return result.result.memories;
  }
  const snapshot = () => storage.uow.run(owner, { readOnly: true }, tx => storage.suppressions.snapshot(tx, scope, {}));
  return { storage, service, sends, embeddings, capture, snapshot };
}

async function tool(service, name, args) {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.setEncoding("utf8");
  output.on("data", frame => frames.push(JSON.parse(frame)));
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: args } }) + "\n");
  await serveStdio(input, output, { owner, database: "unused" },
    { shared: { authorize() {}, runtime: Promise.resolve({ service }) } });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].result.isError, false, JSON.stringify(frames[0].result));
  assert.doesNotMatch(JSON.stringify(frames), privateFields);
  return JSON.parse(frames[0].result.content[0].text);
}

test("forget keeps private comparison evidence while capture sends and saves unrelated contacts", async () => {
  const f = fixture();
  const { item } = await f.service.save(scope, forgotten, source);
  const response = await tool(f.service, "forget_memory", { memoryId: item.id, expectedRevision: item.revision });
  assert.equal(response.value.forgotten, true);
  const { passages } = await f.snapshot();
  assert.equal(passages.length, 1);
  const { fact } = passages[0];
  assert.equal(fact.text.maskedSpans, 1);
  assert.ok(fact.text.bracketGrams > 0);
  assert.ok(fact.text.exactAnchors >= 0);
  const projected = snapshotReader().fact(fact);
  for (const field of ["maskedSpans", "bracketGrams", "exactAnchors"]) assert.equal(projected.text[field], fact.text[field]);

  const captured = [];
  for (const content of [newPhone, newEmail]) {
    const memories = await f.capture(content);
    assert.equal(memories.length, 1, content);
    captured.push(memories[0]);
  }
  assert.deepEqual(await f.capture(restated), []);
  assert.equal(f.sends.length, 2);
  assert.match(JSON.stringify(f.sends[0]), /0223456789/);
  assert.match(JSON.stringify(f.sends[1]), /billing@example\.org/);
  assert.doesNotMatch(JSON.stringify(f.sends), privateFields);
  assert.doesNotMatch(JSON.stringify(f.embeddings), privateFields);

  const exported = await f.service.exportMemories(scope, { cursor: null, limit: 10 });
  assert.equal(exported.items.length, 2);
  assert.doesNotMatch(JSON.stringify(exported, (_, value) => typeof value === "bigint" ? value.toString() : value), privateFields);
  const raw = await f.service.listRawMessages(scope, { cursor: null, limit: 10 });
  assert.equal(raw.items.length, 2);
  assert.doesNotMatch(JSON.stringify(raw), privateFields);
  const inspected = await f.service.inspect(scope, { memoryId: captured[0].id });
  assert.equal(inspected.memory.id, captured[0].id);
  assert.doesNotMatch(JSON.stringify(inspected), privateFields);
  const mcp = await tool(f.service, "inspect_memory", { memoryId: captured[0].id });
  assert.ok(mcp.ok);
});

test("paused saves and corrections decline overlong masked inputs before write hooks or embeds", async () => {
  const f = fixture();
  const { item } = await f.service.save(scope, "The kiln doors close at noon.", source);
  await f.service.setPause(owner, true);
  const before = await f.storage.harness.dump();
  const embeds = f.embeddings.slice();
  const oversized = "x".repeat(600) + " password=fixture-1234567890";
  assert.equal((await f.service.save(scope, oversized, source)).status, "paused");
  assert.equal((await f.service.correct(scope, item.id, item.revision, oversized, source)).status, "paused");
  assert.deepEqual(await f.storage.harness.dump(), before);
  assert.deepEqual(f.embeddings, embeds);
  assert.deepEqual(f.sends, []);
});
