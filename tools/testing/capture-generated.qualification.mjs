// Supply two source roots. Both runners share the current test adapters and identical synthetic inputs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadavg } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { clock, item, openCapture, turn, vector } from "../../packages/core/test/helpers/generated-capture.mjs";
import { predecessorFact } from "../../packages/core/src/service/writes.mjs";

const roots = process.argv.slice(2);
assert.equal(roots.length, 2);
const revisions = await Promise.all(roots.map(root =>
  import(pathToFileURL(resolve(root, "packages/core/src/service/index.mjs")))));
const percentile = (values, quantile) => values.toSorted((a, b) => a - b)[Math.ceil(quantile * values.length) - 1];
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const summarize = samples => ({
  p50: percentile(samples.map(x => x.ms), 0.5), p95: percentile(samples.map(x => x.ms), 0.95),
  user: mean(samples.map(x => x.user)), system: mean(samples.map(x => x.system)),
});
async function measure(storage, owner, revision, facts) {
  const scope = { owner, namespace: null };
  const key = await storage.keys.userKey(owner);
  const records = [];
  for (let i = 0; i < facts; i++) {
    const text = "The blue archive lists spare binders for cabinet " + i + ".";
    records.push(await predecessorFact(scope, { id: "archive-" + i, createdAtMs: 12345,
      text, textHash: "sha256:" + clock.sha256Hex(text.toLowerCase()) }, key, clock, "forget"));
  }
  if (records.length) await storage.uow.run(owner, { pauseLock: true }, async tx => {
    for (const { fact, incarnation } of records) await storage.suppressions.writeFact(tx, fact, incarnation);
  });
  const count = await storage.uow.run(owner, { readOnly: true }, async tx =>
    (await storage.suppressions.snapshot(tx, scope, {})).passages.length);
  assert.equal(count, facts);
  let sends = 0;
  const service = revision.createMemoryService({
    storage, clock, config: {}, tokens: { countTokens: () => 1 }, gate: { assertOpen() {} },
    model: { model: "fixture", contextWindow: 32768, countTokens: () => 1, async call(_, { input }) {
      return { items: [item(input.messages[0].content + " A notebook records the temperature.")] };
    } },
    embedder: { model: "fixture", dimensions: 1536, async embed(texts) {
      sends++;
      return texts.map(vector);
    } },
  });
  return async index => {
    const event = { client: "cost", eventId: "capture-" + index, sessionId: "session-" + index };
    const messages = [turn("Greenhouse log for row " + index + ".")];
    assert.equal((await service.enqueueCapture(scope, { ...event, messages })).status, "accepted");
    sends = 0;
    const start = performance.now();
    const cpu = process.cpuUsage();
    const result = await service.runCapture(scope, event);
    const { user, system } = process.cpuUsage(cpu);
    const ms = performance.now() - start;
    assert.equal(result.status, "done");
    assert.equal(sends, 1);
    assert.equal(result.result.memories.length, 1);
    return { ms, user: user / 1000, system: system / 1000 };
  };
}

for (const kind of ["keyed memory", "sqlite", "postgres"]) {
  const cleanup = [];
  try {
    const sizes = [0, 50, 500];
    const owners = Array.from({ length: sizes.length * 2 }, () => randomUUID());
    const { storage } = await openCapture({ after: fn => cleanup.push(fn) }, kind, owners);
    for (const facts of sizes) {
      while (loadavg()[0] >= 20) await sleep(10_000);
      console.error("preparing", kind, facts);
      const runners = [];
      for (const revision of revisions) runners.push(await measure(storage, owners.shift(), revision, facts));
      const samples = [[], []];
      for (let i = -2; i < 5; i++) {
        for (const index of i % 2 ? [1, 0] : [0, 1]) {
          const batch = await runners[index](i);
          if (i >= 0) samples[index].push(batch);
        }
      }
      const [base, head] = samples.map(summarize);
      const limit = p => base[p] + Math.max(0.1 * base[p], 20);
      const comparison = p => ({ limit: limit(p), pass: head[p] <= limit(p),
        delta: head[p] - base[p], percent: 100 * (head[p] / base[p] - 1) });
      console.log(JSON.stringify({ kind, facts, base, head, p50: comparison("p50"), p95: comparison("p95"),
        addedCpu: head.user + head.system - base.user - base.system, samples }));
    }
  } finally {
    for (const close of cleanup) await close();
  }
}
