import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  legacyExactMac, passageShingles, userFingerprintKey,
} from "../../packages/core/src/index.mjs";
import { normalizeForHash } from "../../packages/core/src/privacy/text.mjs";
import { cardInput, classes, legacyLabels, scope, syntheticBody } from "./fixtures/document-card-fingerprint-cache.mjs";

assert.equal(typeof globalThis.gc, "function", "Run with node --expose-gc");
const cards = 300;
const warmPasses = 3;
const sampleSize = 12;
const maxBytes = 16 * 1024 * 1024;
const maxEntries = 192;
const maxEntryBytes = maxBytes / 4;
const forms = ["hex", "shared-hex"];
const visibility = new URL("../../packages/core/src/routing/visibility.mjs", import.meta.url);
const exactPoint = "\u0000";

// Use the engine's variant generation and charge for a fast deterministic scan trace.
// Replace only MAC generation in the trace. The heap and timing runs use real WebCrypto.
const traceSymbol = Symbol.for("synthetic document-card shingle qualification");
globalThis[traceSymbol] = (text, key) => {
  const normalized = normalizeForHash(text);
  const points = Array.from(normalized);
  const grams = new Set();
  for (let i = 0; i + 4 <= points.length; i++) grams.add(points.slice(i, i + 4).join(""));
  return {
    text_hmac: hash("sha256", normalized),
    shingles: Array.from(grams, gram => gram.padEnd(64, exactPoint)),
    key_id: key.id,
  };
};

function replaceOnce(source, original, replacement) {
  assert.equal(source.split(original).length, 2, "Update the qualification hook for the changed cache source");
  return source.replace(original, replacement);
}

async function loadForms() {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (!url.startsWith(visibility.href + "?")) return result;
      const { searchParams } = new URL(url);
      let source = result.source.toString();
      if (searchParams.get("form") === "hex") {
        source = replaceOnce(source, "const shingleStrings = passages.length > 1 ? new Map() : null;",
          "const shingleStrings = null;");
      }
      if (searchParams.has("trace")) {
        source = replaceOnce(source, "fingerprintLegacyCapture(input, key, labels)",
          'globalThis[Symbol.for("synthetic document-card shingle qualification")](input, key)');
        source += "\nexport { legacyCardPassages as tracePassages };\n";
      }
      return { ...result, source };
    },
  });
  try {
    const equivalentForms = new Map();
    for (const form of forms) {
      const real = await import(visibility.href + (form === "hex" ? "?form=hex" : ""));
      const trace = await import(visibility.href + "?trace&form=" + form);
      equivalentForms.set(form, { real, trace });
    }
    return equivalentForms;
  } finally {
    hooks.deregister();
  }
}

function replay(weights, lru) {
  const kept = new Map();
  let bytes = 0;
  const hits = [];
  for (let pass = 0; pass <= warmPasses; pass++) {
    let count = 0;
    for (const [index, weight] of weights.entries()) {
      if (kept.has(index)) {
        count++;
        if (lru) {
          kept.delete(index);
          kept.set(index, weight);
        }
        continue;
      }
      if (weight > maxEntryBytes) continue;
      if (lru) {
        while (kept.size === maxEntries || bytes + weight > maxBytes) {
          const index = kept.keys().next().value;
          bytes -= kept.get(index);
          kept.delete(index);
        }
      }
      if (kept.size === maxEntries || bytes + weight > maxBytes) continue;
      kept.set(index, weight);
      bytes += weight;
    }
    hits.push(count);
  }
  return { hits, indices: [...kept.keys()], bytes };
}

async function heapUsed() {
  const samples = [];
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setImmediate(resolve));
    globalThis.gc();
    samples.push(process.memoryUsage().heapUsed);
  }
  return Math.min(...samples);
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

async function profileClass(contentClass) {
  const key = await userFingerprintKey("synthetic benchmark material", scope.owner, legacyLabels);
  const legacy = { key, labels: legacyLabels };
  const reference = "Unrelated inventory request covering shelves, boxes, and shipping.";
  const digests = [{ alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id,
    value: await legacyExactMac(reference, key, legacyLabels) }];
  const textFacts = [{ ...scope, actionId: "forget", kind: "text", origin: "forget", mode: "full",
    text: { digests, keyId: key.id, shingles: await passageShingles(reference, key, legacyLabels) } }];
  const request = { requestedScope: scope, textFacts, legacyFingerprint: legacy };
  const inputs = Array.from({ length: cards }, (_, index) => cardInput(syntheticBody(contentClass, index)));
  const identity = JSON.stringify(["legacy", key.id, 1, legacyLabels.keyIdDomain, legacyLabels.legacyExactPrefix,
    legacyLabels.shingleKeyPrefix, [1, 2, 3], "a".repeat(64)]);
  const probeMac = "b".repeat(64);
  const visible = { visible: true, reason: null };

  for (const [form, { real, trace }] of await loadForms()) {
    const { createDocumentCardFingerprintCache: makeCache, inspectDocumentCardFingerprintCache: inspect,
      prepareDocumentCardVisibility } = real;
    const weights = [];
    const spellingCounts = new Set();
    for (const { card } of inputs) {
      const passages = await trace.tracePassages(card.body, legacy);
      spellingCounts.add(passages.length);
      weights.push(trace.estimateDocumentCardFingerprintEntryBytes(identity, probeMac, passages));
    }

    const prepared = prepareDocumentCardVisibility(request);
    async function check(input, fingerprints) {
      assert.deepEqual(await prepared.visible(input, { fingerprints }), visible);
    }

    async function fill(indices, cache) {
      for (const index of indices) await check(inputs[index], cache);
    }

    async function measureHeap(indices, options, expectedBytes) {
      const cache = makeCache(options);
      if (indices.length === 0) {
        const usage = inspect(cache);
        assert.deepEqual(usage, { entries: 0, estimatedBytes: 0 });
        return { ...usage, retainedBytes: 0 };
      }
      const baseline = await heapUsed();
      await fill(indices, cache);
      const retainedBytes = (await heapUsed()) - baseline;
      const usage = inspect(cache);
      assert.deepEqual(usage, { entries: indices.length, estimatedBytes: expectedBytes });
      assert(0 < retainedBytes && retainedBytes <= expectedBytes, JSON.stringify({ contentClass, form, retainedBytes, expectedBytes }));
      return { ...usage, retainedBytes };
    }

    const timing = makeCache({ maxBytes: 64 * 1024 * 1024 });
    await check(inputs[0], timing); // Warm the functions and verify a live entry charge against the trace.
    assert.deepEqual(inspect(timing), { entries: 1, estimatedBytes: weights[0] });
    for (let i = 0; i < 5; i++) await check(inputs[0], timing);
    const warmTimes = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      await check(inputs[0], timing);
      warmTimes.push(performance.now() - start);
    }
    const ordinaryTimes = [];
    const admitTimes = [];
    for (let i = 0; i < 5; i++) {
      let start = performance.now();
      await check(inputs[i]);
      ordinaryTimes.push(performance.now() - start);
      start = performance.now();
      await check(inputs[i], makeCache({ maxBytes: 64 * 1024 * 1024 }));
      admitTimes.push(performance.now() - start);
    }
    assert(median(warmTimes) < median(ordinaryTimes));

    const sampleIndices = Array.from({ length: sampleSize }, (_, index) => index);
    const sample = await measureHeap(sampleIndices, { maxBytes: 512 * 1024 * 1024 },
      weights.slice(0, sampleSize).reduce((sum, weight) => sum + weight, 0));
    const policies = {};
    for (const [label, lru] of [["keep", false], ["lru", true]]) {
      const { hits, indices, bytes } = replay(weights, lru);
      // Collect the live graph of the entries surviving each three-pass trace.
      const heap = await measureHeap(indices, { maxEntries }, bytes);
      assert(heap.retainedBytes <= maxBytes);
      policies[label] = { ...heap, hits };
    }
    console.log(JSON.stringify({ contentClass, form, cards, warmPasses, maxBytes, maxEntryBytes, maxEntries,
      spellingCounts: [...spellingCounts], sample, policies,
      medianMs: { hit: median(warmTimes), ordinary: median(ordinaryTimes), admit: median(admitTimes) } }));
  }
}

if (process.argv.length === 2) {
  for (const contentClass of classes) {
    const child = spawnSync(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url), contentClass],
      { stdio: "inherit" });
    if (child.error) throw child.error;
    if (child.status !== 0) process.exit(child.status ?? 1);
  }
} else {
  const contentClass = process.argv[2];
  assert(classes.includes(contentClass));
  await profileClass(contentClass);
}
