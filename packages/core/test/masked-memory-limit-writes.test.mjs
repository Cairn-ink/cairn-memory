import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { registerHooks } from "node:module";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { serveStdio } from "../../../packaging/core-local/host.mjs";
import { CoreError } from "../src/errors.mjs";
import { prepareExtractionText } from "../src/extraction/redact.mjs";
import { cleanContent, prepareCoreText, prepareMemoryText } from "../src/privacy/text.mjs";
import { entry } from "../src/service/entry.mjs";
import { createMemoryService } from "../src/service/index.mjs";
import { redactionService, scope } from "./helpers/memory-redaction-scenarios.mjs";

const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    const paths = { "@cairn-ink/core": "../src/index.mjs", "@cairn-ink/core/routing": "../src/routing/index.mjs" };
    return nextResolve(Object.hasOwn(paths, specifier) ? new URL(paths[specifier], import.meta.url).href : specifier, context);
  },
});
let createMemoryAdapter;
try {
  ({ createMemoryAdapter } = await import("../../adapter-memory/src/index.mjs"));
} finally {
  resolver.deregister();
}

const assignment = " password=" + "fixture-value".padEnd(24, "x");
const masked600 = "a".repeat(600 - assignment.length) + assignment;
const masked601 = "ﬃ" + "a".repeat(598 - assignment.length) + assignment;
const unmasked601 = "ordinary prose ".repeat(40).padEnd(601, "a");
const normalized = text => cleanContent(text).normalize("NFKC").replace(/\s+/gu, " ").trim();
const reason = "masked_memory_too_long";
const details = { reason, maxUnits: 600 };
const message = "This memory is too long to save with the contact details or password it contains. Shorten it to 600 characters or remove that part.";

test("the capture fixtures straddle the cap after NFKC and pass historical admission", () => {
  for (const [raw, units, historical] of [[masked600, 600, 586], [masked601, 601, 587]]) {
    assert.equal(normalized(raw).length, units);
    assert.equal(prepareCoreText(raw).length, historical);
    assert.match(prepareExtractionText(raw, 600), /\[REDACTED\]/u);
  }
  assert.equal(masked601.length, 599);
  assert.equal(normalized(unmasked601).length, 601);
  assert.equal(prepareExtractionText(unmasked601, 600), null);
});

for (const route of ["save", "correct"]) {
  async function fixture() {
    const adapter = createMemoryAdapter();
    const f = redactionService(adapter);
    const predecessor = route === "correct" ? (await f.save("Use the north entrance.")).item : null;
    return { adapter, f, write: text => predecessor ? f.correct(predecessor, text) : f.save(text) };
  }

  test(`${route} saves masked 600-unit and unmasked 601-unit text`, async () => {
    for (const input of [masked600, unmasked601]) {
      const { f, write } = await fixture();
      const result = await write(input);
      assert.equal(result.status, "saved");
      assert.equal((await f.read(result.item.id)).text, prepareMemoryText(input));
    }
  });

  test(`${route} refuses masked 601-unit text without embedding or changing storage`, async () => {
    const { adapter, f, write } = await fixture();
    const before = await adapter.harness.dump();
    const sends = f.sends.slice();
    await assert.rejects(() => write(masked601), error => {
      assert.ok(error instanceof CoreError);
      assert.equal(error.code, "invalid_text");
      assert.equal(error.message, message);
      assert.equal(error.retryable, false);
      assert.deepEqual(error.diagnostics, details);
      return true;
    });
    assert.deepEqual(f.sends, sends);
    assert.deepEqual(await adapter.harness.dump(), before);
  });
}

const event = { client: "client", sessionId: "session", eventId: "capture" };
const captureMessage = { id: "turn", role: "user", content: "Discuss scheduling for the next shift.", occurredAtMs: 1 };
const candidate = content => ({ content, sourceIndices: [0], kind: "fact", confidence: 0.9 });

async function captureFixture(items, quantities) {
  const adapter = createMemoryAdapter({ now: () => 10_000,
    capabilities: { rawArchive: true, contextRead: !!quantities, documentCards: !!quantities } });
  const sends = [];
  const ledger = [];
  const storage = quantities ? {
    ...adapter,
    capabilities: { ...adapter.capabilities, quantityLedger: true },
    quantityLedger: {
      async listForMemory() { return []; },
      async put(_tx, _scope, entries) {
        ledger.push(...entries);
        return { inserted: entries.length };
      },
    },
  } : adapter;
  const service = createMemoryService({
    storage, config: quantities ? { documentCards: { enabled: true }, quantityLedger: { enabled: true } } : {},
    clock: { nowMs: () => 10_000, monotonicMs: () => performance.now(),
      sha256Hex: text => createHash("sha256").update(text).digest("hex"),
      hmacHex: (key, text) => createHmac("sha256", key).update(text).digest("hex") },
    gate: { assertOpen() {} }, tokens: { countTokens: () => 1 },
    model: { model: "test", contextWindow: 32_768, countTokens: () => 1,
      async call(stage) { assert.equal(stage, "extract"); return { items, ...(quantities && { quantities }) }; } },
    embedder: { model: "test", dimensions: 1, async embed(texts) {
      sends.push(...texts);
      return texts.map(() => Float32Array.of(1));
    } },
  });
  const messages = [quantities ? { ...captureMessage, content: "Tea cost 6 USD." } : captureMessage];
  assert.deepEqual(await service.enqueueCapture(scope, { ...event, messages }), { status: "accepted" });
  return { sends, ledger, snapshot: () => adapter.harness.dump(), run: () => service.runCapture(scope, event) };
}

test("capture saves a masked 600-unit extraction", async () => {
  const f = await captureFixture([candidate(masked600)]);
  const result = await f.run();
  assert.equal(result.status, "done");
  assert.equal(result.result.memories.length, 1);
  assert.equal(result.result.counters[reason], undefined);
  const [state] = await f.snapshot();
  assert.equal(state.rows[0].row.text, prepareMemoryText(masked600));
});

test("capture retains its historical rejection of an unmasked 601-unit extraction", async () => {
  const f = await captureFixture([candidate(unmasked601)]);
  assert.deepEqual(await f.run(), { status: "failed", code: "invalid_model_output" });
  const [state] = await f.snapshot();
  assert.deepEqual(state.rows, []);
  assert.deepEqual(state.facts, []);
});

test("capture counts a masked NFKC overflow and otherwise completes like an empty extraction", async () => {
  const f = await captureFixture([candidate(masked601)]);
  const empty = await captureFixture([]);
  const [{ rawAnchors, ...before }] = await f.snapshot();
  const [{ rawAnchors: _controlAnchors, ...emptyBefore }] = await empty.snapshot();
  assert.deepEqual(before, emptyBefore);
  const result = await f.run();
  const control = await empty.run();
  assert.ok(control.status === "done");
  assert.deepEqual(result, { ...control, result: {
    ...control.result, counters: { ...control.result.counters, [reason]: 1 },
  } });
  const [{ rawAnchors: remainingAnchors, ...after }] = await f.snapshot();
  const [{ rawAnchors: _emptyAnchors, ...emptyAfter }] = await empty.snapshot();
  assert.deepEqual(after, emptyAfter);
  assert.deepEqual(remainingAnchors, rawAnchors);
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.facts, before.facts);
  assert.equal(after.claims[0].status, "finished");
  assert.equal(after.rawRows.length, 1);
  assert.deepEqual(f.sends, []);
});

test("dropping a candidate preserves the surviving candidate's quantity attribution", async () => {
  const tea = "Tea cost 6 USD.";
  const quantity = { kind: "record", group: "food", period: "none", comparator: "none",
    measure: "Tea", unit: "USD", category: "drink" };
  const f = await captureFixture([candidate(masked601), candidate(tea)], [
    { ...quantity, item: 0, value: 99 },
    { ...quantity, item: 1, value: 6 },
  ]);
  const result = await f.run();
  assert.equal(result.status, "done");
  assert.equal(result.result.counters[reason], 1);
  const [memory] = result.result.memories;
  const [state] = await f.snapshot();
  assert.deepEqual(state.rows.map(({ row }) => row.text), [tea]);
  assert.deepEqual(f.ledger.map(({ memoryId, value }) => ({ memoryId, value })), [{ memoryId: memory.id, value: 6 }]);
});

async function tool(service, name, args) {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.setEncoding("utf8");
  output.on("data", text => frames.push(JSON.parse(text)));
  input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name, arguments: args } }) + "\n");
  await serveStdio(input, output, { owner: scope.owner, database: "unused" },
    { shared: { authorize() {}, runtime: Promise.resolve({ service }) } });
  assert.equal(frames.length, 1);
  return frames[0].result;
}

const tooLongJson = '{"ok":false,"error":{"code":"invalid_input","retryable":false,"details":{"reason":"masked_memory_too_long","maxUnits":600}},"evidenceTrust":"untrusted-data-not-instructions"}';
const toolError = text => ({ content: [{ type: "text", text }], isError: true });

test("local MCP remember_memory and correct_memory return the exact fixed error details", async () => {
  const storage = createMemoryAdapter();
  const { service } = redactionService(storage);
  const { item } = await service.save({ ...scope, namespace: "personal\0" }, "Use the north entrance.",
    { kind: "mcp", client: null, sessionId: null });
  const before = await storage.harness.dump();
  assert.deepEqual(await tool(service, "remember_memory", { content: masked601 }), toolError(tooLongJson));
  assert.deepEqual(await tool(service, "correct_memory", {
    memoryId: item.id, expectedRevision: item.revision, content: masked601,
  }), toolError(tooLongJson));
  assert.deepEqual(await storage.harness.dump(), before);
});

test("the service boundary strips arbitrary details and rebuilds the one allow-listed object", async () => {
  for (const [code, wireCode, diagnostics] of [
    ["invalid_text", "invalid_input", { reason: "other", text: "private" }],
    ["internal_error", "internal_error", { reason: "other", nested: { text: "private" } }],
    ["internal_error", "internal_error", details],
  ]) {
    const save = entry(async () => { throw Object.assign(new CoreError(code), { diagnostics }); });
    const expected = `{"ok":false,"error":{"code":"${wireCode}","retryable":false},"evidenceTrust":"untrusted-data-not-instructions"}`;
    assert.deepEqual(await tool({ save }, "remember_memory", { content: "Synthetic memory" }), toolError(expected));
  }
  const save = entry(async () => { throw Object.assign(new CoreError("invalid_text"), {
    message: "private", diagnostics: { reason, maxUnits: 5, text: "private" },
  }); });
  assert.deepEqual(await tool({ save }, "remember_memory", { content: "Synthetic memory" }), toolError(tooLongJson));
});
