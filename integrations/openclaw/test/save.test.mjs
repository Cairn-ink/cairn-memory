import assert from "node:assert/strict";
import test from "node:test";
import { validateToolArguments } from "openclaw/plugin-sdk/llm";
import { createHostedClient, runtimeConfig, channel, context } from "./private-host.mjs";
import { failure } from "../src/hosted.mjs";
import plugin from "../src/index.mjs";
import { toolSchemas } from "../src/tools.mjs";
import { fakeCloud, ID, TOKEN } from "./cloud.mjs";

const remember = "cairn_remember_memory";
const note = " Synthetic note with spaces. ";
const toolCalls = (cloud) => cloud.requests.filter(({ op }) => op === "tools/call").map(({ body }) => body.params);

test("explicit save sends only text, passes the saved result through, and leaves forget on its existing wire tool", async (t) => {
  const cloud = await fakeCloud(t);
  const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
  const ctx = context(cloud);
  const saved = { saved: true, kind: "memory", memory: { id: ID }, duplicate: true, redacted: false };
  cloud.toolResult = { structuredContent: saved, content: [{ type: "text", text: "Saved" }] };
  const result = await client.call(remember, { content: note, kind: "preference" }, ctx);
  cloud.toolResult = { structuredContent: { forgotten: true, memory_id: ID }, content: [{ type: "text", text: "Forgotten" }] };
  const forgotten = await client.call("cairn_forget_memory", { memory_id: ID }, ctx);

  assert.equal(forgotten.ok, true);
  assert.equal(forgotten.value.forgotten, true);
  assert.deepEqual(toolCalls(cloud), [
    { name: "save_to_cairn", arguments: { text: note } },
    { name: "forget_memory", arguments: { memory_id: ID } },
  ]);
  assert.deepEqual(result, { ok: true, value: saved, evidenceTrust: "untrusted-data-not-instructions" });
});

for (const [label, character] of [["ASCII", "x"], ["non-BMP", "🌳"]]) {
  test(`save limits ${label} notes to 300 code points before making a request`, async (t) => {
    const cloud = await fakeCloud(t);
    const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
    const ctx = context(cloud);
    const text = character.repeat(300);
    assert.deepEqual(await client.call(remember, { content: text + character }, ctx), failure("cairn_note_too_long"));
    assert.deepEqual(await client.call(remember, { content: "x".repeat(2001) }, ctx), failure("cairn_note_too_long"));
    assert.deepEqual(await client.call(remember, { content: text + character, kind: "invalid" }, ctx), failure("invalid_input"));
    assert.deepEqual(cloud.requests, []);

    const schema = toolSchemas.find(({ name }) => name === remember);
    assert.deepEqual(schema.parameters.properties.content, { type: "string", minLength: 4 });
    cloud.toolResult = { structuredContent: { saved: true, kind: "memory", memory: { id: ID },
      duplicate: false, redacted: false }, content: [{ type: "text", text: "Saved" }] };
    assert.equal((await client.call(remember, { content: text }, ctx)).ok, true);
    assert.deepEqual(toolCalls(cloud), [{ name: "save_to_cairn", arguments: { text } }]);
  });
}

test("host validation lets the registered save tool reject a 301-character note before any request", async (t) => {
  const cloud = await fakeCloud(t);
  const tools = new Map();
  plugin.register({ registerTool: (factory, { name }) => tools.set(name, factory), registerCli() {}, runtime: { channel, state: { resolveStateDir: () => cloud.root } } });
  const ctx = context(cloud);
  ctx.getRuntimeConfig = () => runtimeConfig(cloud);
  const tool = tools.get(remember).create(ctx);
  const args = validateToolArguments(tool, { name: remember, arguments: { content: "x".repeat(301) } });
  const result = await tool.execute("save", args);
  assert.deepEqual(result.details, failure("cairn_note_too_long"));
  assert.deepEqual(cloud.requests, []);
});

for (const [structured, code, retryable] of [
  [{ code: "memory_forgotten", retryable: false }, "cairn_previously_forgotten", false],
  [{ code: "other_refusal", retryable: true }, "cairn_tool_failed", true],
  [{ retryable: "true" }, "cairn_tool_failed", false],
]) {
  test(`saved false without isError is a failure for ${structured.code ?? "a missing code"}`, async (t) => {
    const cloud = await fakeCloud(t);
    cloud.toolResult = { structuredContent: { saved: false, ...structured },
      content: [{ type: "text", text: "Save refused" }] };
    const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
    assert.deepEqual(await client.call(remember, { content: note }, context(cloud)), failure(code, retryable));
  });
}

for (const [label, fields, code, retryable = false] of [
  ["text only", {}, "cairn_tool_failed"],
  ["boolean structured content", { structuredContent: false }, "cairn_tool_failed"],
  ["string structured content", { structuredContent: "Save refused" }, "cairn_tool_failed"],
  ["missing saved field", { structuredContent: { retryable: true } }, "cairn_tool_failed", true],
  ["string saved field", { structuredContent: { saved: "true" } }, "cairn_tool_failed"],
  ["previously forgotten", { structuredContent: { code: "memory_forgotten", retryable: false } }, "cairn_previously_forgotten"],
]) {
  test(`save without a receipt or error flag fails for ${label}`, async (t) => {
    const cloud = await fakeCloud(t);
    cloud.toolResult = { content: [{ type: "text", text: "Save refused" }], ...fields };
    const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
    assert.deepEqual(await client.call(remember, { content: note }, context(cloud)), failure(code, retryable));
  });
}

for (const [wireCode, code, retryable] of [
  ["capture_paused", "cairn_paused", false],
  ["capture_disabled", "cairn_paused", false],
  ["insufficient_scope", "cairn_note_too_long", false],
  ["rate_limited", "cairn_rate_limited", true],
  ["tool_surface_changed", "cairn_tool_unavailable", false],
  ["memory_forgotten", "cairn_previously_forgotten", false],
]) {
  test(`save error ${wireCode} maps to ${code}`, async (t) => {
    const cloud = await fakeCloud(t);
    cloud.toolResult = { isError: true, structuredContent: { code: wireCode, retryable, saved: false },
      content: [{ type: "text", text: "Save refused" }] };
    const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
    assert.deepEqual(await client.call(remember, { content: note }, context(cloud)), failure(code, retryable));
  });
}

const savedReceipt = { saved: true, kind: "memory", memory: { id: ID }, duplicate: true, redacted: false };

test("save redacts JSON-escaped credentials in a successful receipt", async (t) => {
  const cloud = await fakeCloud(t);
  const token = 'synthetic-"\\-token';
  const client = createHostedClient({ endpoint: cloud.endpoint, token });
  cloud.toolResult = { structuredContent: { ...savedReceipt, [token]: token } };

  const result = await client.call(remember, { content: note }, context(cloud));
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { ...savedReceipt, "[REDACTED]": "[REDACTED]" });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes(JSON.stringify(token).slice(1, -1)), false);
});

test("save failures omit server diagnostics and credentials", async (t) => {
  const cloud = await fakeCloud(t);
  const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
  const ctx = context(cloud);

  cloud.toolResult = { content: [{ type: "text", text: `Save refused for ${TOKEN}` }] };
  const textRefusal = await client.call(remember, { content: note }, ctx);
  cloud.toolResult = {
    isError: true,
    structuredContent: { code: "other_refusal", retryable: true, diagnostic: TOKEN },
  };
  const flaggedError = await client.call(remember, { content: note }, ctx);

  assert.equal(JSON.stringify(textRefusal).includes(TOKEN), false);
  assert.equal(JSON.stringify(flaggedError).includes(TOKEN), false);
  assert.deepEqual(textRefusal, failure("cairn_tool_failed", false));
  assert.deepEqual(flaggedError, failure("cairn_tool_failed", true));
});

test("save receipt requires a literal boolean error flag", async (t) => {
  const cloud = await fakeCloud(t);
  const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
  const ctx = context(cloud);
  for (const isError of ["false", "true", 1, null]) {
    cloud.toolResult = { isError, structuredContent: savedReceipt };
    assert.deepEqual(await client.call(remember, { content: note }, ctx),
      failure("cairn_transport_failed", true), `isError: ${JSON.stringify(isError)}`);
  }

  cloud.toolResult = { isError: false, structuredContent: savedReceipt };
  assert.deepEqual(await client.call(remember, { content: note }, ctx),
    { ok: true, value: savedReceipt, evidenceTrust: "untrusted-data-not-instructions" });
});

test("save rejects a long text-only response", async (t) => {
  const cloud = await fakeCloud(t);
  const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
  const text = "x".repeat(9000);
  cloud.toolResult = { isError: false, content: [{ type: "text", text }] };

  const result = await client.call(remember, { content: note }, context(cloud));

  assert.deepEqual(result, failure("cairn_tool_failed", false));
  assert.equal(JSON.stringify(result).includes(text.slice(0, 32)), false);
});

test("save returns only the receipt when text is long", async (t) => {
  const cloud = await fakeCloud(t);
  const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
  const text = "~".repeat(9000);
  cloud.toolResult = { structuredContent: savedReceipt, content: [{ type: "text", text }] };

  const result = await client.call(remember, { content: note }, context(cloud));

  assert.equal(JSON.stringify(result).includes(text[0]), false);
  assert.deepEqual(result, { ok: true, value: savedReceipt, evidenceTrust: "untrusted-data-not-instructions" });
});
