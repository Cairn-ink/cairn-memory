import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

// Run explicitly with CORE_PG_TEST_URL pointing to a local Postgres maintenance database.
// Use --counters for an instrumented run without CPU profiling.
// --engine-root can point at a separate source tree for a baseline comparison.
const { values: args } = parseArgs({
  options: { memories: { type: "string", default: "5000" }, saves: { type: "string", default: "7" },
    counters: { type: "boolean" }, "engine-root": { type: "string" }, "assert-memo": { type: "boolean" } },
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
const engine = args["engine-root"] ? pathToFileURL(resolve(args["engine-root"]) + "/") : new URL("../../", import.meta.url);
const coreRoot = new URL("packages/core/src/", engine);
const postgresRoot = new URL("packages/adapter-postgres/src/", engine);
assert.ok(!args["assert-memo"] || args.counters, "--assert-memo requires --counters");

// Instrument both implementations at the actual decoder and preparation boundaries.
function countFactCalls() {
  let sample;
  let stage;
  let transaction;
  const tracer = {
    add(event, id) {
      if (!sample || !transaction) return;
      const events = sample[transaction].facts.get(id) ?? { decode: 0, prepare: 0 };
      events[event]++;
      sample[transaction].facts.set(id, events);
    },
    start() {
      sample = { write: { facts: new Map(), selects: {} }, delivery: { facts: new Map(), selects: {} } };
    },
    end() {
      const finished = sample;
      sample = undefined;
      return finished;
    },
    port(port, method, name) {
      return { ...port, async [method](tx, ...params) {
        const previous = [stage, transaction];
        stage = name;
        transaction = tx.readOnly ? "delivery" : "write";
        try {
          return await port[method](tx, ...params);
        } finally {
          [stage, transaction] = previous;
        }
      } };
    },
    source(source) {
      return { async connect() {
        const connection = await source.connect();
        return {
          ...connection,
          query(sql, values) {
            if (sample && transaction && (sql.startsWith("WITH hits AS") ||
                (sql.startsWith("WITH owner_state AS") && sql.includes("FROM suppressions")))) {
              const selects = sample[transaction].selects;
              selects[stage] = (selects[stage] ?? 0) + 1;
            }
            return connection.query(sql, values);
          },
        };
      } };
    },
  };
  globalThis.saveQualificationTracer = tracer;
  const modules = {
    visibility: new URL("memory-visibility.mjs", postgresRoot).href,
    matching: new URL("privacy/fact-match.mjs", coreRoot).href,
  };
  const loaded = new Set();
  const hook = registerHooks({ load(url, context, next) {
    const result = next(url, context);
    if (url !== modules.visibility && url !== modules.matching) return result;
    let code = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
    const replace = (before, after) => {
      assert.equal(code.split(before).length, 2, `Expected one counter anchor: ${before}`);
      code = code.replace(before, after);
    };
    if (url === modules.visibility) {
      replace("export function decodeCoreFact(row, owner) {",
        'export function decodeCoreFact(row, owner) { trace.add("decode", row.fact_id);');
      replace("fact: legacySuppressionToFact({ ...row.body, created_at_us: row.created_at_us }, owner)",
        'fact: (trace.add("decode", row.fact_id), legacySuppressionToFact({ ...row.body, created_at_us: row.created_at_us }, owner))');
    } else {
      const name = code.includes("export function prepareTrustedRowMatchFact(")
        ? "prepareTrustedRowMatchFact" : "prepareRowMatchFact";
      const anchor = `export function ${name}(storedFact) {`;
      replace(anchor, anchor + ' trace.add("prepare", storedFact.factId);');
    }
    loaded.add(url);
    return { ...result, source: "const trace = globalThis.saveQualificationTracer;\n" + code };
  } });
  return { tracer, finishLoading() { hook.deregister(); assert.equal(loaded.size, 2); } };
}

const instrumentation = args.counters && countFactCalls();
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

function summarizeCounts(sample, legacyCount, kind) {
  const ids = new Set([...sample.write.facts.keys(), ...sample.delivery.facts.keys()]);
  const perSave = new Map();
  for (const id of ids) {
    const write = sample.write.facts.get(id) ?? { decode: 0, prepare: 0 };
    const delivery = sample.delivery.facts.get(id) ?? { decode: 0, prepare: 0 };
    perSave.set(id, { decode: write.decode + delivery.decode, prepare: write.prepare + delivery.prepare });
  }
  for (const phase of [sample.write, sample.delivery]) assert.equal(phase.facts.size, legacyCount + 2);
  assert.deepEqual(sample.write.selects, { admission: 2, policy: 1, ...(kind === "duplicate" && { fence: 1 }) });
  assert.deepEqual(sample.delivery.selects, { fence: 1 });
  if (args["assert-memo"]) {
    for (const { facts } of [sample.write, sample.delivery]) {
      for (const calls of facts.values()) assert.deepEqual(calls, { decode: 1, prepare: 1 });
    }
    for (const calls of perSave.values()) assert.deepEqual(calls, { decode: 2, prepare: 2 });
  }
  function summarize(counts) {
    return Object.fromEntries(["full", "edit", "core"].map(type => {
      const rows = [...counts].filter(([id]) => {
        const rowType = /^\d+$/u.test(id) ? (editRow(Number(id)) ? "edit" : "full") : "core";
        return type === rowType;
      }).map(([, calls]) => calls);
      return [type, { facts: rows.length, ...Object.fromEntries(["decode", "prepare"].map(event => {
        const values = rows.map(row => row[event]);
        return [event, values.length ? [Math.min(...values), Math.max(...values)] : [0, 0]];
      })) }];
    }));
  }
  return { write: { selects: sample.write.selects, facts: summarize(sample.write.facts) },
    delivery: { selects: sample.delivery.selects, facts: summarize(sample.delivery.facts) }, perSave: summarize(perSave) };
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
  const uow = createPostgresUnitOfWork(tracer?.source(source) ?? source);
  const reads = createPostgresMemoryReads();
  const suppressions = createPostgresSuppressionStore();
  const memories = createPostgresMemoryStore();
  const unused = () => assert.fail("Unexpected dependency call");
  const service = createMemoryService({
    storage: {
      name: "postgres", uow, ...reads, pause: createPostgresPauseStore(),
      suppressions: tracer?.port(suppressions, "snapshot", "admission") ?? suppressions,
      memories: tracer?.port(memories, "readWritePolicy", "policy") ?? memories,
      fence: tracer?.port(reads.fence, "assertVisible", "fence") ?? reads.fence,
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

  if (tracer) {
    // Include a full Core fact so admission and row visibility both read Core evidence.
    const full = { ...control, mode: "full", origin: "forget", actionId: "synthetic-full-control",
      text: { digests: [await coreDigest("A wool scarf hangs behind the door")], embedding: JSON.parse(farVector) } };
    await uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, full, sha(factIncarnationBody(full))));
  }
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
        samples.push(tracer ? summarizeCounts(tracer.end(), count, kind) : { load, wallMs, cpuMs: (used.user + used.system) / 1000 });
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
