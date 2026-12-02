import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { migrationDatabase } from "../../packages/adapter-postgres/test/migration-database.mjs";

// Point --base-root at a separate source tree. The test suite needs no Git history.
const { values } = parseArgs({ options: { "base-root": { type: "string" } } });
assert.ok(values["base-root"] && process.env.CORE_PG_TEST_URL, "Provide --base-root and a local CORE_PG_TEST_URL.");
const source = { kind: "mcp", client: null, sessionId: null };
const model = "synthetic";
const content = "The compass sits under the table.";
const other = "A ceramic bench stands by the garden.";
const cutoff = "2025-01-01 00:00:00.000400+00";
const vector = [1, 0, ...Array(1534).fill(0)];
const far = [0, 1, ...Array(1534).fill(0)];
const sha = value => createHash("sha256").update(value).digest("hex");
const unused = () => assert.fail("Unexpected dependency call");

async function verdicts(root) {
  const { capabilities, coreDigest, coreFingerprintLabels, factIncarnationBody, hostedV1Digest, SUPPRESSION_DISTANCE,
    SUPPRESSION_DISTANCE_TOLERANCE, userFingerprintKey } = await import(new URL("packages/core/src/index.mjs", root));
  const { createMemoryService } = await import(new URL("packages/core/src/service/index.mjs", root));
  const { createPostgresConflictEdgeStore, createPostgresMemoryReads, createPostgresMemoryStore, createPostgresPauseStore,
    createPostgresSuppressionStore,
    createPostgresUnitOfWork } = await import(new URL("packages/adapter-postgres/src/index.mjs", root));
  const cleanup = [];
  try {
    const { pool, source: connectionSource } = await migrationDatabase({ after: fn => cleanup.push(fn) });
    const statements = [];
    const uow = createPostgresUnitOfWork({
      async connect() {
        const connection = await connectionSource.connect();
        return { ...connection, query(sql, params) {
          statements.push(sql);
          return connection.query(sql, params);
        } };
      },
    });
    const reads = createPostgresMemoryReads();
    const suppressions = createPostgresSuppressionStore();
    const memories = createPostgresMemoryStore();
    const keys = new Map();
    const service = createMemoryService({
      storage: { name: "postgres", uow, ...reads, suppressions, memories, pause: createPostgresPauseStore(),
        conflicts: createPostgresConflictEdgeStore(),
        keys: { userKey: async owner => keys.get(owner) ?? null },
        capabilities: capabilities({ embeddingRequiredOnInsert: true, vectorSuppression: true, conflictEdges: true }) },
      config: {}, model: null,
      embedder: { model, dimensions: vector.length, async embed(texts) {
        return texts.map(() => new Float32Array(vector));
      } },
      clock: { nowMs: () => 1_750_000_000_000, monotonicMs: unused, sha256Hex: sha, hmacHex: unused },
      gate: { async assertOpen() {} }, tokens: { countTokens: unused },
    });

    async function writeCore(scope, digests, actionId) {
      const fact = { ...scope, actionId, origin: "edit", mode: "exact", kind: "text", text: { digests } };
      return uow.run(scope.owner, {}, tx => suppressions.writeFact(tx, fact, sha(factIncarnationBody(fact))));
    }
    async function owner(name, ready = true) {
      const scope = { owner: name, namespace: null };
      await pool.query("INSERT INTO users (id) VALUES ($1)", [name]);
      await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, $2)", [name, ready]);
      await writeCore(scope, [await coreDigest("A wool scarf hangs by the door.")], "control");
      return scope;
    }
    async function legacy(scope, text, { vector = far, origin = "edit", hash } = {}) {
      await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding, created_at)
        VALUES ($1, $1, 'text', $2, $3, $4, $5)`,
      [scope.owner, origin, hash ?? (await hostedV1Digest(text)).value, JSON.stringify(vector), cutoff]);
    }
    async function memory(scope, id, text, { vector = far, createdAt = cutoff, sourceKind = "mcp", hash, digests = [] } = {}) {
      await pool.query(`INSERT INTO memories (id, user_id, kind, source_kind, text, text_hash, embedding, embedding_model,
        created_at, updated_at, core_digests) VALUES ($1, $2, 'fact', $3, $4, $5, $6, $7, $8, $8, $9)`,
      [id, scope.owner, sourceKind, text, hash ?? (await hostedV1Digest(text)).value, JSON.stringify(vector), model,
        createdAt, JSON.stringify(digests)]);
    }
    async function result(body) {
      try { return await body(); }
      catch (error) { return "error:" + (error.code ?? error.name); }
    }
    const save = (scope, text = content, options) =>
      result(async () => (await service.save(scope, text, source, "fact", options)).status);
    const fence = (scope, id) => result(async () => {
      const visible = await uow.run(scope.owner, { readOnly: true }, tx =>
        reads.fence.assertVisible(tx, { owner: scope.owner, namespaces: [null] }, [{ type: "memory", id, namespace: null }]));
      return visible.length === 1 ? "visible" : "hidden";
    });
    const policy = scope => result(async () => {
      const digest = await coreDigest(content);
      const verdict = await uow.run(scope.owner, {}, tx => memories.readWritePolicy(tx, scope,
        [{ textHash: "sha256:" + digest.value, digests: [digest], embedding: vector }], source, "hash"));
      return verdict.blockedPositions.length ? "blocked" : "allowed";
    });
    const rows = [];
    async function record(scenario, fn, expected) {
      const verdict = await fn();
      assert.equal(verdict, expected, scenario);
      rows.push({ scenario, verdict });
    }

    const clean = await owner("clean");
    await legacy(clean, other);
    await record("mixed clean insert", () => save(clean), "saved");
    await record("mixed clean duplicate", () => save(clean), "duplicate");

    const relation = await owner("relation");
    await legacy(relation, other);
    await memory(relation, "target", "The planter contains a small cactus.");
    const hints = { relations: { contradicts: [{ id: "target", expectedRevision: 1 }] } };
    await record("mixed insert with a conflict hint", () => save(relation, content, hints), "saved");
    await record("mixed duplicate with an existing conflict", () => save(relation, content, hints), "duplicate");

    const pending = await owner("pending", false);
    await legacy(pending, other);
    await record("pending legacy admission", () => save(pending), "error:ineligible");
    await record("pending legacy policy", () => policy(pending), "error:ineligible");
    const invalid = await owner("invalid");
    await legacy(invalid, other, { hash: "invalid" });
    await record("invalid legacy admission", () => save(invalid), "error:ineligible");
    await record("invalid legacy policy", () => policy(invalid), "error:invalid_input");
    const capped = await owner("capped");
    await pool.query(`INSERT INTO suppressions (id, user_id, kind, origin, text_hash, embedding)
      SELECT 'capped-' || i, $1, 'text', 'edit', lpad(to_hex(i), 64, '0'), $2
      FROM generate_series(1, 4097) AS g(i)`, [capped.owner, JSON.stringify(far)]);
    await record("legacy admission above the fact cap", () => save(capped), "error:ineligible");
    await record("legacy policy above the admission cap", () => policy(capped), "allowed");

    const exact = await owner("exact");
    await legacy(exact, other);
    await writeCore(exact, [await coreDigest(content)], "exact-hit");
    await record("Core exact admission", () => save(exact), "suppressed");
    await record("Core exact policy", () => policy(exact), "blocked");

    const historical = await owner("historical");
    await legacy(historical, content, { origin: "forget" });
    await record("historical raw-text SHA within a larger save",
      () => save(historical, "Before the walk. " + content + " After the walk."), "suppressed");
    await record("historical raw-text SHA unrelated save", () => save(historical, other), "saved");

    const physical = await owner("physical-cutoff");
    await legacy(physical, other, { origin: "forget", vector });
    await memory(physical, "at", content, { vector });
    await memory(physical, "past", "A bridge crosses the river.", { vector, createdAt: "2025-01-01 00:00:00.000401+00" });
    await record("vector match at the physical cutoff", () => fence(physical, "at"), "hidden");
    await record("vector match one microsecond after the physical cutoff", () => fence(physical, "past"), "visible");
    await record("legacy vector incoming match", () => policy(physical), "blocked");

    const distance = await owner("distance-cutoff");
    await legacy(distance, other, { origin: "forget", vector });
    for (const [id, text, offset, expected] of [
      ["at-distance", content, 0, "hidden"],
      ["past-distance", "The moon is bright.", 2 * SUPPRESSION_DISTANCE_TOLERANCE, "visible"],
    ]) {
      const x = 1 - (SUPPRESSION_DISTANCE + offset);
      const embedding = [x, Math.sqrt(1 - x * x), ...Array(1534).fill(0)];
      await memory(distance, id, text, { vector: embedding, sourceKind: "plugin" });
      await record("vector " + id, () => fence(distance, id), expected);
    }

    const edit = await owner("edit");
    await legacy(edit, content);
    await memory(edit, "physical-hit", content);
    await memory(edit, "alias-only", other, { digests: [await hostedV1Digest(content)] });
    await record("legacy edit exact admission", () => save(edit), "suppressed");
    await record("legacy edit physical match", () => fence(edit, "physical-hit"), "hidden");
    await record("legacy edit alias-only row", () => fence(edit, "alias-only"), "visible");

    const rotated = await owner("rotation");
    await legacy(rotated, other);
    const oldKey = await userFingerprintKey("synthetic-first", rotated.owner, coreFingerprintLabels);
    keys.set(rotated.owner, oldKey);
    await writeCore(rotated, [await coreDigest(content, oldKey), await coreDigest(other)], "keyed");
    await record("exact admission under the first key", () => save(rotated), "suppressed");
    keys.set(rotated.owner, await userFingerprintKey("synthetic-second", rotated.owner, coreFingerprintLabels));
    await record("exact admission after rotation with a comparable SHA miss", () => save(rotated), "saved");
    return { rows, statements };
  } finally {
    for (const close of cleanup.reverse()) await close();
  }
}

const base = await verdicts(pathToFileURL(resolve(values["base-root"]) + "/"));
const current = await verdicts(new URL("../../", import.meta.url));
assert.deepEqual(current.rows, base.rows);
assert.deepEqual(current.statements, base.statements, "Executed statements must be byte-identical");
console.log(JSON.stringify({ rows: base.rows.map(({ scenario, verdict }, i) => ({
  scenario, base: verdict, current: current.rows[i].verdict,
})), sqlStatements: current.statements.length, sqlSha256: sha(JSON.stringify(current.statements)) }, null, 2));
