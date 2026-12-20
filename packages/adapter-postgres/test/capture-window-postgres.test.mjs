import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { checkWindow, windowCases } from "@cairn-ink/conformance/capture-window";
import { capabilities, userFingerprintKey } from "../../core/src/index.mjs";
import { documentCardVisible } from "../../core/src/routing/index.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const sessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");

test("postgres capture window", { ...migrationDbTest, timeout: 120_000 }, async t => {
  const { source, pool } = await migrationDatabase(t);
  let count = 0;
  const uow = pg.createPostgresUnitOfWork({ async connect() {
    const connection = await source.connect();
    return { ...connection, query(sql, values) { count++; return connection.query(sql, values); } };
  } });
  // Exercise the engine schema first, then the hosted schema in the same disposable database.
  for (const name of ["e5", ...windowCases.filter(id => id !== "e5")]) await t.test("postgres " + name, async () => {
    const owner = randomUUID();
    await pool.query("INSERT INTO users(id) VALUES ($1)", [owner]);
    await pool.query(`INSERT INTO core_owner_state(user_id, legacy_facts_ready, legacy_writes_reconciled)
      VALUES ($1, true, true)`, [owner]);
    const secret = name === "a11" ? randomUUID() : null;
    const keys = pg.createPostgresFingerprintKeyProvider(secret, { uow });
    const key = secret && await userFingerprintKey(secret, owner, pg.HOSTED_FINGERPRINT_LABELS);
    if (key) await keys.publish(owner, key.id);
    const options = { lineageSecret: randomUUID(), nearDuplicate: false,
      fingerprintKeys: () => key ? [key] : [], hashSessionKey: sessionKey };
    const archiveOptions = { ...options, fingerprintKeys: () => key ? [{ key, pipeline: "core" }] : [] };
    const { raw, sessionLineage } = pg.createPostgresRawPorts(archiveOptions);
    const documentCards = pg.createPostgresDocumentCardStore({ ...options, sessionKey });
    const identity = { storeId: randomUUID(), cursorKey: randomBytes(32) };
    const reads = pg.createPostgresMemoryReads(options);
    // Compose the Memory and Card fences as in the document-card conformance driver.
    const fence = {
      ...reads.fence,
      async assertVisible(tx, selection, refs, intent) {
        const visible = await reads.fence.assertVisible(tx, selection, refs.filter(r => r.type !== "card"), intent);
        const cards = refs.filter(r => r.type === "card" && r.namespace === null);
        if (!cards.length || !selection.namespaces.includes(null)) return visible;
        const inputs = await documentCards.visibilityInputs(tx, { owner, namespace: null }, cards, { requireRaw: true });
        for (const [i, input] of inputs.entries()) {
          if (input && (await documentCardVisible(input)).visible) visible.push(cards[i]);
        }
        return visible;
      },
    };
    const storage = {
      name: "postgres", uow, keys, documentCards, sessionLineage, durableSourceDenials: true,
      capabilities: capabilities({ contextRead: true, documentCards: true, rawArchive: true, sessionLineage: true,
        embeddingRequiredOnInsert: true, semanticRetrieval: true, placement: true, inspect: true,
        fingerprintKey: !!key, shingleSuppression: !!key }),
      raw: { ...raw, ...pg.createPostgresRawReads(options) },
      capture: pg.createPostgresCapturePorts(archiveOptions),
      memories: pg.createPostgresMemoryStore(options),
      pause: pg.createPostgresPauseStore(),
      suppressions: pg.createPostgresSuppressionStore(options),
      contextRead: pg.createPostgresContextReadStore({ ...identity, ...options }),
      placement: pg.createPostgresTopicStore({ ...options, documentCards }),
      inspect: { async identity() { return identity; },
        async list() { throw Error("unexpected inspect"); }, async item() { throw Error("unexpected inspect"); } },
      ...reads, fence, ...pg.createPostgresMemoryCandidates(options),
    };
    await checkWindow(name, {
      owner, storage, sessionKey, sql: () => count,
      install: async () => {
        if (name === "e5") await pool.query("ALTER TABLE memory_pause ADD COLUMN explicit_only boolean NOT NULL DEFAULT false");
      },
      toggle: async on => {
        await pool.query(`INSERT INTO memory_pause(user_id, paused, generation, explicit_only)
          VALUES ($1, false, 0, $2) ON CONFLICT (user_id) DO UPDATE SET explicit_only = $2`, [owner, on]);
      },
      denied: async () => (await pool.query(`SELECT 1 FROM core_forgotten_sources WHERE user_id = $1
        AND core_namespace IS NULL AND client = 'capture' AND session_id = 'session' AND message_id = 'unlisted'`,
      [owner])).rowCount === 1,
    });
  });
});
