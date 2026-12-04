import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import contextResponseSchema from "../../../schemas/context-read-response.schema.json" with { type: "json" };
import { CoreError } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { createHostedContextRead, formatHostedCompactContext } from "../src/index.mjs";
import { hostedContextReadDeps } from "./hosted-context-read-fixture.mjs";
import { openRanking, other, owner, readSet, scope, selection, vector } from "./hosted-ranking-fixture.mjs";
import { migrationDbTest } from "./migration-database.mjs";

const require = createRequire(import.meta.url);
const pluginTest = readFileSync(new URL("../../../plugins/cairn-memory/test/context-read.test.mjs", import.meta.url), "utf8");
const schemaChecker = /^function checkReplySchema\(schema, value\) \{[\s\S]*?^\}/mu.exec(pluginTest);
assert.ok(schemaChecker, "the plugin tests define a checker for the public response schema");
const checkReplySchema = runInNewContext(`(${schemaChecker[0]})`, { contextResponseSchema });
const request = { query: "petrel", maxItems: 24, maxTokens: 1500 };

function wire({ internal, ...response }) {
  assert.deepEqual(Object.keys(internal), ["coverage"]);
  assert.ok(checkReplySchema(contextResponseSchema, response));
  // The public schema assigns the shared empty array to the full branch.
  if (response.memories.length) assert.ok(checkReplySchema(contextResponseSchema.oneOf[1], response));
  return response;
}

function openService(t, { storage }, embedQuery) {
  const encoding = require("../../../packaging/core-local/vendor/tiktoken/tiktoken.cjs").get_encoding("o200k_base");
  t.after(() => encoding.free());
  const count = text => encoding.encode(text, [], []).length;
  const service = createMemoryService({ ...hostedContextReadDeps(storage), embedQuery,
    contextReadCounter: { count }, contextReadFormat: formatHostedCompactContext });
  const contextRead = createHostedContextRead(service);
  return { contextRead, service, count };
}

test("hosted budgets and query shape are validated before dispatch", async () => {
  let calls = 0;
  const contextRead = createHostedContextRead({ readContext() { calls++; assert.fail("unexpected read"); } });
  for (const bad of [
    { query: "" }, { query: "😀".repeat(4001) }, { query: 5 }, { query: "bad\0query" },
    { maxItems: 0 }, { maxItems: 25 }, { maxItems: 1.5 },
    { maxTokens: 499 }, { maxTokens: 6001 }, { maxTokens: 999.5 }, { raw: false },
  ]) await assert.rejects(contextRead(owner, { ...request, ...bad }), { code: "invalid_input" });
  await assert.rejects(contextRead(owner, request, { signal: AbortSignal.abort() }), { code: "index_unavailable" });
  assert.equal(calls, 0);
});

test("hosted wire mapping, personal scope, item limits and the real token budget", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  const { contextRead, service, count } = openService(t, f, {
    async embedQuery() { throw new Error("embedding unavailable"); },
  });
  const empty = await contextRead(owner, request);
  assert.deepEqual(wire(empty), { memories: [], mode: "lexical", degraded: "semantic_unavailable" });
  assert.equal(empty.internal.coverage, "complete");
  assert.deepEqual(wire(await contextRead(owner, { ...request, query: "😀".repeat(3999) + " " })).memories, []);
  assert.deepEqual(wire(await contextRead(owner, { ...request, query: " " })).memories, []);

  const text = "petrel 🐦\n\n臺北 cafe\u0301";
  const { id } = await f.insert(text, { receipts: [
    { client: "archive", sessionId: "observation", messageId: "record", role: "user",
      occurredAtMs: Date.parse("2032-03-01T00:17:00+02:00") },
  ] });
  await f.insert("petrel other owner", { target: { ...scope, owner: other } });
  await f.insert("petrel project memory", { target: { ...scope, namespace: "project\0observation" } });
  const one = await contextRead(owner, { ...request, query: "  petrel  ", maxItems: 1 });
  // Hosted evidence withholds receipt details, including their dates.
  assert.deepEqual(wire(one), { memories: [{ id, scope: "personal", date: null, text }],
    mode: "lexical", degraded: "semantic_unavailable" });
  assert.deepEqual(Buffer.from(one.memories[0].text), Buffer.from(text));
  const withHints = await contextRead(owner, { ...request, query: "  petrel  ", maxItems: 1,
    projectId: "observation-project", sessionIdHash: "a".repeat(64) });
  wire(withHints);
  assert.deepEqual(withHints, one);

  await f.pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
    SELECT 'budget-' || i, m.user_id, 'petrel ' || i || ' ' || repeat('navigation ', 80) || 'end',
      'budget-' || i, m.kind, m.embedding, m.embedding_model, m.source_kind
    FROM memories m CROSS JOIN generate_series(1, 26) AS i WHERE m.user_id = $1 AND m.id = $2`, [owner, id]);
  const compact = { ...selection, query: request.query, raw: false, representation: "memory-compact-v1" };
  const unclamped = await service.readContext(readSet, { ...compact, budget: { maxItems: 24, maxTokens: 6000 } });
  assert.equal(unclamped.assembly.items.length, 24);
  assert.ok(unclamped.diagnostics.budget.used > 1500);
  const response = await contextRead(owner, request);
  assert.ok(wire(response).memories.length > 0 && response.memories.length < 24);
  const clamped = await contextRead(owner, { ...request, maxTokens: 6000 });
  wire(clamped);
  assert.deepEqual(clamped, response);
  const full = await service.readContext(readSet, { ...compact, budget: { maxItems: 24, maxTokens: 1500 } });
  assert.deepEqual(response.memories.map(({ text }) => Buffer.from(text)),
    full.assembly.items.map(({ body }) => Buffer.from(body)));
  assert.deepEqual(response.memories.map(({ id }) => id), full.diagnostics.items.map(({ ref }) => ref.id));

  const tight = await contextRead(owner, { ...request, maxTokens: 500 });
  assert.ok(wire(tight).memories.length > 0 && tight.memories.length < response.memories.length);
  const items = tight.memories.map(({ date, text }) => ({ date, body: text }));
  const refs = tight.memories.map(({ id }) => ({ id, scope }));
  assert.ok(count(formatHostedCompactContext({ items }, refs)) <= 500);
  const measured = await service.readContext(readSet, { ...compact, budget: { maxItems: 24, maxTokens: 500 } });
  assert.equal(measured.diagnostics.budget.used, count(formatHostedCompactContext({ items }, refs)));
});

test("hosted semantic mode, capped coverage, abort and timeout classification", migrationDbTest, async t => {
  const controller = new AbortController();
  let fault, nativeCode;
  const f = await openRanking(t, { async intercept(sql, params, execute) {
    if (!sql.includes("pgroonga_query_escape(") || !fault) return execute();
    if (fault === "abort") {
      controller.abort();
      return execute();
    }
    try {
      await execute("SET LOCAL statement_timeout = '25ms'", []);
      return await execute("SELECT pg_sleep(1)", []);
    } catch (error) {
      nativeCode = error.code;
      throw error;
    }
  } });
  await f.seedOwners();
  const lexical = await f.insert("petrel tracking", { axis: 1 });
  const semantic = await f.insert("albatross migration");
  const { contextRead } = openService(t, f, {
    async embedQuery() { return { model: "fixture", vector: new Float32Array(vector(0)) }; },
  });
  const hybrid = wire(await contextRead(owner, request));
  assert.equal(hybrid.mode, "semantic");
  assert.deepEqual(hybrid.memories.map(({ id }) => id).sort(), [lexical.id, semantic.id].sort());
  assert.equal(hybrid.degraded, undefined);

  fault = "abort";
  await assert.rejects(contextRead(owner, request, { signal: controller.signal }), { code: "index_unavailable" });
  assert.equal(controller.signal.aborted, true);
  fault = "native";
  await assert.rejects(contextRead(owner, request), { code: "index_unavailable" });
  assert.equal(nativeCode, "57014");
  fault = undefined;

  const { contextRead: lexicalRead } = openService(t, f);
  await f.hideHigherMatches(await f.insert("tern migration"), 512);
  const capped = await lexicalRead(owner, { ...request, query: "tern" });
  assert.deepEqual(wire(capped), { memories: [], mode: "lexical" });
  assert.equal(capped.internal.coverage, "partial");
});

test("hosted embedding timeouts deliver lexical memories", migrationDbTest, async t => {
  const f = await openRanking(t);
  await f.seedOwners();
  const text = "petrel tracking";
  const { id } = await f.insert(text, { axis: 1 });
  await f.insert("albatross migration");
  const expected = { memories: [{ id, text, date: null, scope: "personal" }],
    mode: "lexical", degraded: "semantic_unavailable" };

  await t.test("model_timeout", async t => {
    const { contextRead } = openService(t, f, {
      async embedQuery() { throw new CoreError("model_timeout"); },
    });
    assert.deepEqual(wire(await contextRead(owner, request)), expected);
  });

  await t.test("Core embedding timer expires first", async t => {
    let embeddingSignal;
    const { contextRead } = openService(t, f, {
      async embedQuery(_owner, _query, { signal, deadlineAtMs }) {
        embeddingSignal = signal;
        await delay(Math.max(1, Math.ceil(deadlineAtMs - performance.now()) + 50));
        return { model: "fixture", vector: new Float32Array(vector(0)) };
      },
    });
    const response = await contextRead(owner, request);
    assert.equal(embeddingSignal?.reason?.name, "TimeoutError");
    assert.deepEqual(wire(response), expected);
  });

  await t.test("provider TimeoutError arrives before the allowance", async t => {
    let beforeAllowance;
    const { contextRead } = openService(t, f, {
      async embedQuery(_owner, _query, { signal, deadlineAtMs }) {
        beforeAllowance = !signal.aborted && performance.now() < deadlineAtMs;
        throw new DOMException("Embedding timed out", "TimeoutError");
      },
    });
    const response = await contextRead(owner, request);
    assert.equal(beforeAllowance, true);
    assert.deepEqual(wire(response), expected);
  });
});
