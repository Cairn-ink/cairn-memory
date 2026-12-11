import { createHash, randomBytes } from "node:crypto";
import { capabilities, factIncarnationBody, userFingerprintKey } from "../../core/src/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import * as pg from "../src/index.mjs";
import { hostedContextReadDeps } from "./hosted-context-read-fixture.mjs";
import { migrationDatabase } from "./migration-database.mjs";

export const owner = "ranking-reader";
export const other = "ranking-neighbour";
export const scope = { owner, namespace: null };
export const readSet = { owner, namespaces: [null], accessGenerations: [1] };
export const sourceRef = { kind: "mcp", client: null, sessionId: null };
export const selection = { types: ["memory"], intent: "current" };
export const vector = axis => Array.from({ length: 1536 }, (_, i) => Number(i === axis));
const hash = value => createHash("sha256").update(value).digest("hex");

export function hostedConformanceAdapterClock(caseId) {
  // Leave 1005 ms per statement with the kit's fixed 10 ms deadline.
  return caseId === "T-CONTEXT-ASSEMBLY-3" ? () => -1000 : undefined;
}

export async function openRanking(t, { intercept, fingerprintKey, monotonicMs } = {}) {
  const { pool, source } = await migrationDatabase(t);
  const statements = [];
  const uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(sql, values) {
      statements.push({ sql, values });
      const execute = (text = sql, params = values) => connection.query(text, params);
      return intercept ? intercept(sql, values, execute) : execute();
    } };
  } });
  const keys = fingerprintKey ? pg.createPostgresFingerprintKeyProvider("fixture-secret", { uow }) :
    { async userKey() { return null; } };
  const contextRead = pg.createPostgresContextReadStore({
    storeId: "hosted-ranking", cursorKey: randomBytes(32), monotonicMs,
  });
  const storage = {
    name: "postgres", contextRead, uow, ...pg.createPostgresMemoryReads(),
    ...pg.createPostgresMemoryCandidates(), memories: pg.createPostgresMemoryStore({ allowNonNullNamespace: true }),
    pause: pg.createPostgresPauseStore(), suppressions: pg.createPostgresSuppressionStore(), keys,
    capabilities: capabilities({ contextRead: true, embeddingRequiredOnInsert: true, semanticRetrieval: true,
      vectorSuppression: true, fingerprintKey: Boolean(fingerprintKey) }),
  };
  async function seedOwners(first = owner, second = other) {
    await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [first, second]);
    if (fingerprintKey) for (const user of [first, second]) {
      const key = await userFingerprintKey("fixture-secret", user, pg.HOSTED_FINGERPRINT_LABELS);
      await keys.publish(user, key.id);
    }
  }
  const seedFact = (owner, fact) => uow.run(owner, {}, tx =>
    storage.suppressions.writeFact(tx, fact, hash(factIncarnationBody(fact))));
  return {
    pool, storage, statements, seedOwners, seedFact,
    service(embedQuery) { return createMemoryService({ ...hostedContextReadDeps(storage), embedQuery }); },
    async hideHigherMatches(ref, count) {
      const hiddenIds = Array.from({ length: count }, (_, index) => `a-${String(index).padStart(3, "0")}`);
      await pool.query("UPDATE memories SET id = 'z-visible' WHERE user_id = $1 AND id = $2", [owner, ref.id]);
      await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind)
        SELECT hidden.id, m.user_id, m.text, hidden.id, m.kind, m.embedding, m.embedding_model, m.source_kind
        FROM memories m CROSS JOIN unnest($2::text[]) AS hidden(id)
        WHERE m.user_id = $1 AND m.id = 'z-visible'`, [owner, hiddenIds]);
      await pool.query(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
        VALUES ($1, 'archive', 'session', 'withdrawn')`, [owner]);
      await pool.query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role)
        SELECT $1, id, 'archive', 'session', 'withdrawn', 'user' FROM unnest($2::text[]) AS hidden(id)`, [owner, hiddenIds]);
      return { ...ref, id: "z-visible" };
    },
    async insert(text, { target = scope, axis = 0, receipts = [] } = {}) {
      const { id, revision } = await uow.run(target.owner, {}, tx => storage.memories.insert(tx, target, {
        text, kind: "fact", origin: "explicit", textHash: "sha256:" + hash(text), confidence: 1, source: sourceRef,
        embedding: { model: "fixture", vector: vector(axis) },
      }, receipts, 1));
      return { type: "memory", id, revision, scope: target };
    },
  };
}
