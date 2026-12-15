import { createHmac, randomUUID } from "node:crypto";
import test from "node:test";
import { DOCUMENT_CARD_ALIAS_CASES, RAW_ALIAS_CASES } from "@cairn-ink/conformance/document-card-alias";
import { capabilities } from "@cairn-ink/core";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Explicit save card sources", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const lineageSecret = randomUUID();
  const hashSessionKey = (client, sessionId) =>
    createHmac("sha256", lineageSecret).update(JSON.stringify([client, sessionId])).digest("hex");
  const options = { hashSessionKey, lineageSecret, fingerprintKeys: async () => [] };
  const cardOptions = { ...options, sessionKey: hashSessionKey, fingerprintKey: async () => null };
  const documentCards = pg.createPostgresDocumentCardStore(cardOptions);
  const { purgeCards } = documentCards;
  const { raw } = pg.createPostgresRawPorts({ ...options, purgeCards });
  // Hosted Context Read accepts memory refs only. Exercise native card search alongside readCard.
  const storage = {
    name: "postgres",
    capabilities: capabilities({ documentCards: true, documentCardSearch: true, rawArchive: true,
      rawWindowHide: true, rawSpans: true, embeddingRequiredOnInsert: true }),
    uow: pg.createPostgresUnitOfWork(source),
    documentCards, documentCardCandidates: pg.createPostgresDocumentCardCandidates(cardOptions),
    raw: { ...raw, ...pg.createPostgresRawReads(options) },
    memories: pg.createPostgresMemoryStore({ hashSessionKey, purgeCards }),
    ...pg.createPostgresMemoryReads(options),
    lexical: pg.createPostgresMemoryCandidates(options).lexical,
    suppressions: pg.createPostgresSuppressionStore({ ...options, sessionRefs: "plain" }),
    pause: pg.createPostgresPauseStore(),
    keys: { async userKey() { return null; } },
  };
  for (const { title, run } of DOCUMENT_CARD_ALIAS_CASES) {
    await t.test(title, async () => {
      const owner = randomUUID();
      await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
      await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
      await run(storage, owner, hashSessionKey, undefined, async (_kind, client) => {
        // Hosted erasure retains its own source evidence and needs no client enumeration.
        await pool.query("DELETE FROM raw_messages WHERE user_id = $1 AND client = $2", [owner, client]);
        const { rowCount } = await pool.query("SELECT 1 FROM raw_messages WHERE user_id = $1 AND client = $2",
          [owner, client]);
        if (rowCount !== 0) throw new Error("Original Raw remains");
      });
    });
  }
  for (const { title, run } of RAW_ALIAS_CASES) {
    await t.test(title, async () => {
      const owners = [randomUUID(), randomUUID()];
      for (const owner of owners) {
        await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
        await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
      }
      // Hosted Raw is personal-only. A project denial on the control
      // account must leave its personal copies readable on all five paths.
      await pool.query(`INSERT INTO core_forgotten_sources
        (user_id, client, session_id, message_id, core_namespace)
        VALUES ($1, 'mcp', 'mcp-save:report', 'report', $2)`, [owners[1], JSON.stringify("project")]);
      await run(storage, ...owners);
    });
  }
});
