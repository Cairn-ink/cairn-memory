import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { parseArgs } from "node:util";

// Run explicitly with CORE_PG_TEST_URL pointing to a local Postgres maintenance database.
// Use --counters for a separate run with call instrumentation and no CPU profiling.
const { values: args } = parseArgs({
  options: { memories: { type: "string", default: "5000" }, saves: { type: "string", default: "7" },
    counters: { type: "boolean" } },
});
const memoryCount = Number(args.memories);
const saveCount = Number(args.saves);
const nearCount = 32;
const dimensions = 1536;
const firstBackground = nearCount + saveCount + 3;
const backgroundSlots = Math.floor((dimensions - firstBackground) / 2);
assert.ok(process.env.CORE_PG_TEST_URL, "Provide CORE_PG_TEST_URL for a local Postgres server that allows disposable databases.");
assert.ok(Number.isSafeInteger(memoryCount) && memoryCount >= nearCount && Number.isSafeInteger(saveCount) && saveCount > 0);
assert.ok(backgroundSlots > 0, "Choose a save count that leaves room for distinct fixture vectors.");
const loads = [0, 500, 2000];
const scope = { owner: "synthetic-owner", namespace: null };
const sourceRef = { kind: "mcp", client: null, sessionId: null };
const model = "synthetic";
const sha = input => createHash("sha256").update(input).digest("hex");
const coreRoot = new URL("../../packages/core/src/", import.meta.url);
const postgresRoot = new URL("../../packages/adapter-postgres/src/", import.meta.url);

// Exact source anchors keep the counter run from silently reporting partial observations after refactors.
// The normal timing and profiling run does not install this hook.
function countLegacyCalls() {
  const identity = new WeakMap();
  let counts;
  let stage = "service";
  let active;
  function tally(event, id = active) {
    if (id === undefined || counts === undefined) return;
    const sample = counts.get(id) ?? {};
    counts.set(id, sample);
    const name = stage + "." + event;
    sample[name] = (sample[name] ?? 0) + 1;
  }
  function run(event, id, action) {
    tally(event, id);
    const previous = active;
    active = id;
    try { return action(); } finally { active = previous; }
  }
  const tracer = {
    tally, run,
    id: fact => identity.get(fact),
    remember(input, copy) {
      const id = identity.get(input);
      if (id !== undefined) identity.set(copy, id);
      return copy;
    },
    decode(id, action) {
      const fact = run("decode", id, action);
      identity.set(fact, id);
      return fact;
    },
    start: () => { counts = new Map(); },
    end: () => { const sample = counts; counts = undefined; return sample; },
    port(port, method, name) {
      return { ...port, async [method](...params) {
        const previous = stage;
        stage = name;
        try { return await port[method](...params); } finally { stage = previous; }
      } };
    },
  };
  globalThis.legacySaveQualificationTracer = tracer;
  const edits = new Map([
    [new URL("memory-visibility.mjs", postgresRoot).href, [
      ["fact: legacySuppressionToFact({ ...row.body, created_at_us: row.created_at_us }, owner)",
        "fact: trace.decode(row.fact_id, () => legacySuppressionToFact({ ...row.body, created_at_us: row.created_at_us }, owner))"],
      ["matches(stored, prepared[index])",
        'trace.run("rowMatch", trace.id(stored.fact), () => matches(stored, prepared[index]))'],
      ['factBlocksIncoming(stored, { scope, passages, sourceMemory }, mode === "hash" ? explicitSave : capture)',
        'trace.run("incomingMatch", trace.id(stored.fact), () => factBlocksIncoming(stored, { scope, passages, sourceMemory }, mode === "hash" ? explicitSave : capture))'],
    ]],
    [new URL("suppression-read.mjs", postgresRoot).href, [
      ["factBlocksIncoming(stored, { scope: scoped, passages }, capture)",
        'trace.run("incomingMatch", trace.id(stored.fact), () => factBlocksIncoming(stored, { scope: scoped, passages }, capture))'],
    ]],
    [new URL("suppression-fact.mjs", coreRoot).href, [
      ["export function validateSuppressionFact(fact) {",
        'export function validateSuppressionFact(fact) { trace.tally("validate");'],
    ]],
    [new URL("privacy/fact-match.mjs", coreRoot).href, [
      ["fact = validateSuppressionFact(matchReader().fact(storedFact));",
        'fact = trace.run("prepare", trace.id(storedFact.fact), () => validateSuppressionFact(matchReader().fact(storedFact)));'],
      ["function matchPassages(passages, fact, policy, explicit, edit, skipVector = false) {",
        'function matchPassages(passages, fact, policy, explicit, edit, skipVector = false) { trace.tally("matchPassages");'],
      ["const distance = cosineDistance(fact.text.embedding, passage.embedding);",
        'trace.tally("cosineDistance"); const distance = cosineDistance(fact.text.embedding, passage.embedding);'],
    ]],
    [new URL("privacy/withholds.mjs", coreRoot).href, [
      ["const stored = snapshot.list(facts, snapshot.fact);\n    const activeKeyId",
        "const stored = snapshot.list(facts, fact => trace.remember(fact, snapshot.fact(fact)));\n    const activeKeyId"],
      ["!stored.every(isValidFact) || !isValidThreshold(cutoff) ||",
        '!stored.every(fact => trace.run("withholdingValidate", trace.id(fact), () => isValidFact(fact))) || !isValidThreshold(cutoff) ||'],
      ["comparePassage(passage, fact, cutoff, checkContainment, containmentKeyUnavailable) !== false",
        'trace.run("withholdingMatch", trace.id(fact), () => comparePassage(passage, fact, cutoff, checkContainment, containmentKeyUnavailable)) !== false'],
    ]],
    [new URL("privacy/legacy-passages.mjs", coreRoot).href, [
      ["if (!isHostedSha(digest)) continue;\n      digests.add(digest.value);",
        'if (!isHostedSha(digest)) continue;\n      trace.tally("historicalShaIndexed", trace.id(fact));\n      digests.add(digest.value);'],
    ]],
  ]);
  const loaded = new Set();
  const hook = registerHooks({ load(url, context, next) {
    const result = next(url, context);
    if (!edits.has(url)) return result;
    let code = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
    for (const [before, after] of edits.get(url)) {
      assert.equal(code.split(before).length, 2, `Expected one counter anchor in ${new URL(url).pathname.split("/").at(-1)}: ${before}`);
      code = code.replace(before, after);
    }
    loaded.add(url);
    return { ...result, source: "const trace = globalThis.legacySaveQualificationTracer;\n" + code };
  } });
  return { tracer, finishLoading() { hook.deregister(); assert.equal(loaded.size, edits.size); } };
}

const instrumentation = args.counters && countLegacyCalls();
const { capabilities, coreDigest, factIncarnationBody, hostedV1Digest } = await import(new URL("index.mjs", coreRoot));
const { fingerprintUnkeyedMemoryPassages, shingleGrams } = await import(new URL("privacy/fingerprint.mjs", coreRoot));
const { createMemoryService } = await import(new URL("service/index.mjs", coreRoot));
const { createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
  createPostgresSuppressionStore, createPostgresUnitOfWork } = await import(new URL("index.mjs", postgresRoot));
const { migrationDatabase } = await import("../../packages/adapter-postgres/test/migration-database.mjs");
if (instrumentation) instrumentation.finishLoading();
const tracer = instrumentation?.tracer;

function vector(entries) {
  const output = new Float32Array(dimensions);
  for (const [position, component] of entries) output[position] = component;
  return output;
}
const vectorLiteral = output => JSON.stringify(Array.from(output));
const farVector = vectorLiteral(vector([[1, 1]]));
const nearVector = vector([[0, 1]]);
const duplicateText = "A spare compass is kept by the workbench";
const seededText = index => index === 0 ? duplicateText : `A spare compass hangs beside workstation ${index}`;
const freshText = index => `A ceramic kettle rests beside cabinet ${index}`;
const editRow = index => index % 5 === 0;

function memoryVector(index) {
  if (index < nearCount) return vector([[0, 1], [index + 2, 0.1]]);
  const first = firstBackground + (index % backgroundSlots);
  const second = firstBackground + backgroundSlots + (Math.floor(index / backgroundSlots) % backgroundSlots);
  return vector([[0, 0.5], [1, 1], [first, 1], [second, 1]]);
}

async function seedMemories(pool) {
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [scope.owner]);
  const { rows: [{ definition }] } = await pool.query("SELECT pg_get_indexdef('memories_embedding_idx'::regclass) AS definition");
  await pool.query("DROP INDEX memories_embedding_idx");
  for (let offset = 0; offset < memoryCount; offset += 250) {
    const batch = await Promise.all(Array.from({ length: Math.min(250, memoryCount - offset) }, async (_, i) => {
      const index = offset + i;
      const text = seededText(index);
      const embedding = vectorLiteral(memoryVector(index));
      return [String(index), text, (await hostedV1Digest(text)).value, embedding];
    }));
    await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, embedding, kind, embedding_model, source_kind)
      SELECT id, $1, text, text_hash, embedding::vector, 'fact', $2, 'mcp'
      FROM unnest($3::text[], $4::text[], $5::text[], $6::text[]) AS input(id, text, text_hash, embedding)`,
    [scope.owner, model, ...batch[0].map((_, column) => batch.map(row => row[column]))]);
    if ((offset + batch.length) % 5000 === 0) console.error(`Seeded ${offset + batch.length}/${memoryCount} memories`);
  }
  const client = await pool.connect();
  try {
    await client.query("SET maintenance_work_mem = '256MB'");
    console.error(`Building the vector index for ${memoryCount} memories`);
    await client.query(definition);
  } finally {
    client.release(true);
  }
  await pool.query("ANALYZE memories");
}

async function seedLegacy(pool, count) {
  await pool.query("DELETE FROM suppressions WHERE user_id = $1", [scope.owner]);
  const saveDigests = new Set();
  const saveGrams = new Set();
  for (const text of [duplicateText, ...Array.from({ length: saveCount + 1 }, (_, i) => freshText(i))]) {
    for (const passage of fingerprintUnkeyedMemoryPassages(text, text, sha)) {
      for (const digest of passage.digests) saveDigests.add(digest.value);
    }
    for (const gram of shingleGrams(text.toLowerCase())) saveGrams.add(gram);
  }
  for (let offset = 0; offset < count; offset += 250) {
    const batch = await Promise.all(Array.from({ length: Math.min(250, count - offset) }, async (_, i) => {
      const index = offset + i;
      const text = `Zigzag quartz glyphs flank an onyx sphinx ${sha(String(index)).slice(0, 20)}`;
      const { value, redactionVersion } = await hostedV1Digest(text);
      assert.ok(!saveDigests.has(value));
      const grams = [...shingleGrams(text.toLowerCase())].filter(gram => !saveGrams.has(gram));
      assert.ok(grams.length > 25);
      return { id: String(index), value, redactionVersion, origin: editRow(index) ? "edit" : "forget",
        shingles: editRow(index) ? grams.map(gram => sha(gram)) : null };
    }));
    // Edit rows carry historical shingle-shaped data under an opaque synthetic identifier.
    // The adapter deliberately decodes edits as exact. Full facts use the old SHA-only,
    // unkeyed format, so a keyless save can exercise the vector branch.
    await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, redaction_version, embedding, shingles, key_id)
      SELECT item.id, $1, 'text', item.origin, item.value, item."redactionVersion", $2::vector, item.shingles,
        CASE WHEN item.shingles IS NOT NULL THEN $3 END
      FROM jsonb_to_recordset($4::jsonb) AS item(id text, origin text, value text, "redactionVersion" int, shingles text[])`,
    [scope.owner, farVector, sha("synthetic shingle identifier").slice(0, 16), JSON.stringify(batch)]);
  }
  await pool.query("ANALYZE suppressions");
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}

function loadAverage() {
  const output = execFileSync("uptime", { encoding: "utf8" });
  const match = output.match(/load averages?:\s+([\d.]+),?\s+([\d.]+),?\s+([\d.]+)/u);
  assert.ok(match, "Cannot parse uptime load averages.");
  return match.slice(1).map(Number);
}

function summarizeCounts(counts, expectedFacts) {
  assert.equal(counts.size, expectedFacts);
  return Object.fromEntries(["full", "edit"].map(kind => {
    const samples = [...counts].filter(([id]) => editRow(Number(id)) === (kind === "edit")).map(([, sample]) => sample);
    const events = [...new Set(samples.flatMap(sample => Object.keys(sample)))].sort();
    return [kind, { facts: samples.length, eventsPerFact: Object.fromEntries(events.map(event => {
      const values = samples.map(sample => sample[event] ?? 0);
      return [event, [Math.min(...values), Math.max(...values)]];
    })) }];
  }));
}

function summarizeProfile(profile) {
  const byId = new Map(profile.nodes.map(node => [node.id, node]));
  const parents = new Map(profile.nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id])));
  const frames = new Map();
  for (const [index, id] of profile.samples.entries()) {
    let current = id;
    const seen = new Set();
    while (current !== undefined) {
      const { callFrame: { functionName, url, lineNumber } } = byId.get(current);
      const path = [coreRoot, postgresRoot].find(root => url.startsWith(root.href));
      if (path) {
        const file = url.slice(path.href.lastIndexOf("/packages/") + 1);
        const frame = `${functionName || "(anonymous)"} (${file}:${lineNumber + 1})`;
        if (!seen.has(frame)) {
          seen.add(frame);
          const entry = frames.get(frame) ?? { frame, totalMs: 0, selfMs: 0 };
          const ms = profile.timeDeltas[index] / 1000;
          entry.totalMs += ms;
          if (current === id) entry.selfMs += ms;
          frames.set(frame, entry);
        }
      }
      current = parents.get(current);
    }
  }
  return { durationMs: (profile.endTime - profile.startTime) / 1000, samples: profile.samples.length,
    frames: [...frames.values()].sort((a, b) => b.totalMs - a.totalMs).slice(0, 20) };
}

async function profileSaves(save) {
  const session = new Session();
  session.connect();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 1000 });
    await session.post("Profiler.start");
    for (let i = 0; i < saveCount; i++) await save(i);
    const { profile } = await session.post("Profiler.stop");
    return summarizeProfile(profile);
  } finally {
    session.disconnect();
  }
}

const cleanup = [];
const results = [];
try {
  const { pool, source } = await migrationDatabase({ after: fn => cleanup.push(fn) });
  await seedMemories(pool);
  const uow = createPostgresUnitOfWork(source);
  const reads = createPostgresMemoryReads();
  const suppressions = createPostgresSuppressionStore();
  const memories = createPostgresMemoryStore();
  const unused = () => assert.fail("Unexpected dependency call");
  const service = createMemoryService({
    storage: {
      name: "postgres", uow, ...reads, pause: createPostgresPauseStore(),
      suppressions: tracer?.port(suppressions, "snapshot", "snapshot") ?? suppressions,
      memories: tracer?.port(memories, "readWritePolicy", "policy") ?? memories,
      fence: tracer?.port(reads.fence, "assertVisible", "delivery") ?? reads.fence,
      capabilities: capabilities({ embeddingRequiredOnInsert: true, nearDuplicate: true, vectorSuppression: true }),
    },
    config: {}, model: null,
    embedder: { model, dimensions, async embed(texts) {
      return texts.map(text => text === duplicateText.toLowerCase()
        ? nearVector
        : vector([[nearCount + 2 + Number(text.split(" ").at(-1)), 1]]));
    } },
    gate: { async assertOpen() {} }, tokens: { countTokens: unused },
    clock: { nowMs: Date.now, monotonicMs: performance.now.bind(performance), sha256Hex: sha, hmacHex: unused },
  });
  const control = { ...scope, kind: "text", mode: "exact", origin: "edit", actionId: "synthetic-control",
    text: { digests: [await coreDigest("A velvet curtain covers the piano")] } };
  await uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, control, sha(factIncarnationBody(control))));

  const inserted = [];
  async function save(kind, index) {
    const result = await service.save(scope, kind === "duplicate" ? duplicateText : freshText(index), sourceRef);
    assert.equal(result.status, kind === "duplicate" ? "duplicate" : "saved", result.code);
    if (kind === "fresh") inserted.push(result.item.id);
  }
  async function resetFresh() {
    await pool.query("DELETE FROM memories WHERE user_id = $1 AND id = ANY($2::text[])", [scope.owner, inserted.splice(0)]);
  }
  for (const count of loads) {
    await seedLegacy(pool, count);
    for (const kind of ["fresh", "duplicate"]) {
      await save(kind, saveCount);
      if (kind === "fresh") await resetFresh();
      const samples = [];
      console.error(`Running ${saveCount} ${kind} saves with ${count} legacy facts${tracer ? " (counters)" : ""}`);
      for (let i = 0; i < saveCount; i++) {
        const load = loadAverage();
        tracer?.start();
        const cpu = process.cpuUsage();
        const start = performance.now();
        await save(kind, i);
        const wallMs = performance.now() - start;
        const used = process.cpuUsage(cpu);
        samples.push(tracer ? summarizeCounts(tracer.end(), count) : { load, wallMs, cpuMs: (used.user + used.system) / 1000 });
      }
      if (kind === "fresh") await resetFresh();
      const result = { legacyFacts: count, kind };
      if (tracer) {
        const groups = new Map();
        for (const sample of samples) {
          const key = JSON.stringify(sample);
          const group = groups.get(key) ?? { saves: 0, ...sample };
          group.saves++;
          groups.set(key, group);
        }
        result.counterGroups = [...groups.values()];
      } else {
        result.samples = samples;
        result.medianWallMs = median(samples.map(sample => sample.wallMs));
        result.medianCpuMs = median(samples.map(sample => sample.cpuMs));
        if (count === loads.at(-1)) {
          console.error(`Profiling ${saveCount} ${kind} saves with ${count} legacy facts`);
          result.profile = await profileSaves(i => save(kind, i));
          if (kind === "fresh") await resetFresh();
        }
      }
      results.push(result);
    }
  }
} finally {
  for (const close of cleanup.reverse()) await close();
}
console.log(JSON.stringify({ memoryCount, saveCount, counters: !!tracer, results }, null, 2));
