import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { ALIAS_ONE_HOP_CASES } from "@cairn-ink/conformance/alias-one-hop";
import { capabilities } from "@cairn-ink/core";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("explicit save alias scope", { ...migrationDbTest, timeout: 180_000 }, async t => {
  const { pool, source } = await migrationDatabase(t);
  const key = randomBytes(32);
  const hashSessionKey = (client, sessionId) => createHmac("sha256", key).update(JSON.stringify([client, sessionId])).digest("hex");
  const config = { hashSessionKey, lineageSecret: randomUUID(), fingerprintKeys: async () => [] };
  const keys = { userKey: async () => null };
  const cardOpts = { ...config, sessionKey: hashSessionKey, fingerprintKey: keys.userKey };
  const documentCards = pg.createPostgresDocumentCardStore(cardOpts);
  const { purgeCards } = documentCards;
  const { raw, sessionLineage } = pg.createPostgresRawPorts({ ...config, purgeCards });
  const storage = {
    name: "postgres", uow: pg.createPostgresUnitOfWork(source), keys, sessionLineage,
    capabilities: capabilities({ embeddingRequiredOnInsert: true, nearDuplicate: true, rawArchive: true,
      rawWindowHide: true, rawSpans: true, contextRead: true, documentCards: true, documentCardSearch: true,
      semanticRetrieval: true, sessionLineage: true }),
    memories: pg.createPostgresMemoryStore({ hashSessionKey, purgeCards, nearDuplicate: true }),
    pause: pg.createPostgresPauseStore(), capture: pg.createPostgresCapturePorts({ ...config, nearDuplicate: true }),
    suppressions: pg.createPostgresSuppressionStore({ ...config, sessionRefs: "plain" }),
    ...pg.createPostgresMemoryReads(config), ...pg.createPostgresMemoryCandidates({ hashSessionKey }),
    raw: { ...raw, ...pg.createPostgresRawReads(config) }, documentCards,
    documentCardCandidates: pg.createPostgresDocumentCardCandidates(cardOpts),
    contextRead: pg.createPostgresContextReadStore({ ...config, storeId: randomUUID(), cursorKey: randomBytes(32) }),
  };
  /** A quantity row bound to one source address, counted directly. */
  const quantity = async (owner, memoryId, { client, sessionId, messageId }) => {
    await pool.query(`INSERT INTO core_quantity_ledger (user_id, core_namespace, memory_id, receipt_id, source_client,
      source_session_id, source_message_id, ledger_key, text_hash, date_ms, ordinal, kind, measure, category, value, unit,
      quantity_group, period, comparator) VALUES ($1, NULL, $2, $3, $4, $5, $6, 'k', 'h', 0, 0, 'count', 'lanterns',
      'items', 2, 'item', 'g', 'day', 'eq')`, [owner, memoryId, randomUUID(), client, sessionId, messageId]);
    return async () => (await pool.query(`SELECT 1 FROM core_quantity_ledger WHERE user_id = $1 AND source_client = $2
      AND source_session_id = $3 AND source_message_id = $4`, [owner, client, sessionId, messageId])).rowCount ?? 0;
  };
  for (const candidate of ALIAS_ONE_HOP_CASES) {
    const todo = candidate.title.startsWith("Ordinary") ? false : "no entry point can write this data";
    await t.test(candidate.title, { todo }, async () => {
      const owner = randomUUID();
      await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
      await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
      await candidate.run(storage, owner, { quantity });
    });
  }
});
