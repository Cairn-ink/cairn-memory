import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  coreDigest, legacyExactMac, passageShingles, userFingerprintKey,
} from "../../packages/core/src/index.mjs";
import { coreFingerprintLabels } from "../../packages/core/src/privacy/fingerprint.mjs";
import {
  buildDocumentCard, createDocumentCardFingerprintCache, prepareDocumentCardVisibility,
} from "../../packages/core/src/routing/index.mjs";

const baselineRoot = process.argv[2];
if (!baselineRoot || process.argv.length !== 3) {
  throw new Error("Usage: node tools/testing/measure-document-card-visibility.mjs <baseline-checkout>");
}
const { documentCardVisible: baseline } = await import(pathToFileURL(
  resolve(baselineRoot, "packages/core/src/routing/index.mjs"),
));

const runs = 5;
const scope = { owner: "sample-owner", namespace: null };
const labels = Object.freeze({
  keyIdDomain: "sample-legacy-key", legacyExactPrefix: "sample-legacy-exact:", shingleKeyPrefix: "sample-legacy-shingles:",
});
const secret = "synthetic benchmark key material";
const fingerprintKey = await userFingerprintKey(secret, scope.owner, coreFingerprintLabels);
const legacyKey = await userFingerprintKey(secret, scope.owner, labels);
const legacyFingerprint = { key: legacyKey, labels };
const memoryStates = new Map();
const textFor = index => `Inventory item ${index} tracks outdoor equipment by material and storage location. ` +
  "The checklist records quantities, suppliers, maintenance dates, and the condition of returned items.";
const authored = Array.from({ length: 300 }, (_, index) => ({
  id: `authored-${index}`, scope, origin: index % 2 ? "import" : "manual",
  title: index % 4 ? `Inventory group ${index % 30}` : null,
  body: textFor(index), sourceMessage: null, sourceMemories: [],
}));
const router = await Promise.all(Array.from({ length: 140 }, async (_, index) => {
  const sourceMessage = { client: "sample-client", sessionId: "sample-session", messageId: `message-${index}` };
  const canonicalSessionKey = "sample-lineage";
  const result = await buildDocumentCard({ id: sourceMessage.messageId, role: "user", content: textFor(index) },
    { scope, client: sourceMessage.client, canonicalSessionKey });
  return { ...result.card, scope, origin: "router", sourceMessage, canonicalSessionKey, sourceMemories: [] };
}));
const cards = [...authored, ...router];

const facts = [];
for (let index = 0; index < 500; index++) {
  const exact = index % 21 === 0;
  const text = exact ? textFor(index) :
    `Historical log ${index} describes ticket transfers, seating arrangements, travel reimbursements, and venue capacity. ` +
    "Staff recorded delivery addresses, opening hours, and daily attendance figures in the archive.";
  const legacy = index % 2 === 1;
  const key = legacy ? legacyKey : fingerprintKey;
  const domains = legacy ? labels : coreFingerprintLabels;
  const digest = legacy ? {
    alg: "hmac", pipeline: "hosted-v1", redactionVersion: 1, keyId: key.id, value: await legacyExactMac(text, key, labels),
  } : await coreDigest(text, key);
  facts.push({ ...scope, actionId: `forget-${index}`, kind: "text", origin: "forget", mode: exact ? "exact" : "full",
    text: exact ? { digests: [digest] } :
      { digests: [digest], keyId: key.id, shingles: await passageShingles(text, key, domains) } });
}

async function measure(request, fingerprints) {
  const start = process.cpuUsage();
  const prepared = fingerprints ? prepareDocumentCardVisibility(request) : null;
  const verdicts = [];
  for (const card of cards) {
    const input = { card, memoryStates, sourceWithheld: false };
    verdicts.push(prepared ? await prepared.visible(input, { fingerprints }) : await baseline({ ...request, ...input }));
  }
  const { user, system } = process.cpuUsage(start);
  return { cpuMs: (user + system) / 1000, verdicts };
}

async function measurePrepared(request) {
  const fingerprints = createDocumentCardFingerprintCache();
  const cold = await measure(request, fingerprints);
  const warm = await measure(request, fingerprints);
  return { cold, warm };
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
for (const count of [50, 500]) {
  const request = { requestedScope: scope, textFacts: facts.slice(0, count), fingerprintKey, legacyFingerprint };
  const ordinary = [], cold = [], warm = [];
  for (let run = 0; run < runs; run++) {
    const measureOrdinary = () => measure(request);
    // Alternate the order while keeping the two prepared listings together.
    const checks = [measureOrdinary, () => measurePrepared(request)];
    if (run % 2) checks.reverse();
    const first = await checks[0]();
    const second = await checks[1]();
    const [baselineRun, preparedRun] = run % 2 ? [second, first] : [first, second];
    assert.deepEqual(preparedRun.cold.verdicts, baselineRun.verdicts);
    assert.deepEqual(preparedRun.warm.verdicts, baselineRun.verdicts);
    assert.equal(baselineRun.verdicts.filter(({ visible }) => !visible).length, Math.ceil(Math.min(count, authored.length) / 21));
    ordinary.push(baselineRun.cpuMs);
    cold.push(preparedRun.cold.cpuMs);
    warm.push(preparedRun.warm.cpuMs);
    console.log(JSON.stringify({ facts: count, run: run + 1, ordinaryCpuMs: baselineRun.cpuMs,
      coldCpuMs: preparedRun.cold.cpuMs, warmCpuMs: preparedRun.warm.cpuMs }));
  }
  console.log(JSON.stringify({ facts: count, authored: authored.length, router: router.length, runs,
    ordinaryMedianCpuMs: median(ordinary), coldMedianCpuMs: median(cold), warmMedianCpuMs: median(warm) }));
}
