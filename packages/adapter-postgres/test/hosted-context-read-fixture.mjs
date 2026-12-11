import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { capabilities, factIncarnationBody } from "../../core/src/index.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase } from "./migration-database.mjs";

const sha256Hex = value => createHash("sha256").update(value).digest("hex");

export function hostedContextReadFactory(t, identity = { storeId: randomUUID(), cursorKey: randomBytes(32) }) {
  return {
    name: "Postgres hosted memory context",
    async open({ capabilities: requested }) {
      const { pool, source } = await migrationDatabase(t);
      const uow = pg.createPostgresUnitOfWork(source);
      const suppressions = pg.createPostgresSuppressionStore();
      const contextRead = requested.contextRead === true ? pg.createPostgresContextReadStore(identity) : undefined;
      const adapter = {
        name: "postgres", uow, suppressions,
        capabilities: capabilities({ contextRead: contextRead !== undefined, embeddingRequiredOnInsert: true }),
        ...(contextRead && { contextRead }),
        ...pg.createPostgresMemoryReads(),
        lexical: pg.createPostgresMemoryCandidates().lexical,
        memories: pg.createPostgresMemoryStore(),
        pause: pg.createPostgresPauseStore(),
        keys: { async userKey() { return null; } },
      };
      return {
        adapter, sessionRefs: "plain", embeddingDimensions: 1536, nativeErrorMap: {}, busyNativeCodes: [],
        harness: {
          async seedOwners(owner, otherOwner) {
            await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [owner, otherOwner]);
          },
          seedFact: (owner, fact) => uow.run(owner, {}, tx => suppressions.writeFact(tx, fact, sha256Hex(factIncarnationBody(fact)))),
        },
        async close() {}, // The migration fixture closes the pool and drops the database.
      };
    },
  };
}

export function hostedContextReadDeps(storage) {
  const unused = () => { throw new Error("unexpected model call"); };
  return {
    storage, config: {},
    model: { model: "fixture", contextWindow: 2048, call: unused, countTokens: unused },
    embedder: { model: "fixture", dimensions: 1536, embed: unused },
    gate: { async assertOpen() {} },
    clock: { nowMs: Date.now, monotonicMs: () => performance.now(), sha256Hex,
      hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
    tokens: { countTokens: text => text.length },
    contextReadCounter: { count: text => text.length },
    contextReadFormat: ({ items }) => JSON.stringify(items),
  };
}
