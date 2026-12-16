import { seedLinkedCard } from "../../conformance/test/linked-card-masking-cases.mjs";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { capabilities } from "@cairn-ink/core";
import * as assembly from "@cairn-ink/conformance/context-assembly";
import { fetchEvidenceMethod } from "../../core/src/service/context-read-fetch.mjs";
import { readCardMethod } from "../../core/src/service/find.mjs";
import { CAPTURE_NOW_MS, NAMESPACE_FILLER, runMaskSequences } from "@cairn-ink/conformance/mask-sequence";
import * as pg from "../src/index.mjs";
import { migrationDatabase } from "./migration-database.mjs";

const databaseUrl = process.env.CORE_PG_TEST_URL;
const embedding = { model: "fixture", vector: Array.from({ length: 1536 }, (_, i) => Number(i === 0)) };
/** The shared fixture writes memories without embeddings; Postgres requires one (src/memory-input.mjs:117-121). */
const withEmbedding = row => row.embedding ? row : { ...row, embedding };

test("masked cards stay withheld through later state changes (Postgres)",
  { skip: databaseUrl ? false : "CORE_PG_TEST_URL is not set", timeout: 3_600_000 }, async t => {
    const { pool, source } = await migrationDatabase(t);
    // The composition of card-masking-placement-postgres.test.mjs, with the card purge wired into Raw and memories
    // as in conformance-document-cards-postgres.test.mjs.
    const lineageSecret = randomUUID();
    const options = { lineageSecret, now: () => CAPTURE_NOW_MS, nearDuplicate: false, fingerprintKeys: () => [] };
    const documentCards = pg.createPostgresDocumentCardStore(options);
    const { purgeCards } = documentCards;
    const { raw, sessionLineage } = pg.createPostgresRawPorts({ lineageSecret, now: options.now, purgeCards });
    const memories = pg.createPostgresMemoryStore({ purgeCards });
    const capture = pg.createPostgresCapturePorts(options);
    const storage = {
      name: "postgres",
      uow: pg.createPostgresUnitOfWork(source),
      documentCards,
      raw: { ...raw, ...pg.createPostgresRawReads(options) },
      rawCorrections: pg.createPostgresRawCorrectionStore(options),
      sessionLineage,
      pause: pg.createPostgresPauseStore(),
      ...pg.createPostgresMemoryReads(options),
      lexical: pg.createPostgresMemoryCandidates(options).lexical,
      keys: { async userKey() { return null; } },
      capture: { ...capture, finish(tx, lease, items) {
        return capture.finish(tx, lease, items.map(item => ({ ...item, embedding })));
      } },
      suppressions: pg.createPostgresSuppressionStore({ ...options, allowNonNullNamespace: true }),
      memories: {
        ...memories,
        insert: (tx, scope, row, receipts, nowMs) => memories.insert(tx, scope, withEmbedding(row), receipts, nowMs),
        replaceContent: (tx, scope, id, revision, next, receipts, nowMs) =>
          memories.replaceContent(tx, scope, id, revision, withEmbedding(next), receipts, nowMs),
      },
      // Router card ids use the store's default canonical session key (src/document-card-visibility.mjs:185).
      hashSessionKey: (_scope, client, sessionId) => JSON.stringify([client, sessionId]),
      capabilities: capabilities({ documentCards: true, rawArchive: true, rawCorrections: true, sessionLineage: true, embeddingRequiredOnInsert: true }),
    };
    let owners = 0;
    const env = {
      seedLinkedCard, assembly, fetchEvidenceMethod, readCardMethod,
      name: "postgres",
      context: false,
      conflictMarker: false,
      fillers: [{ ...NAMESPACE_FILLER }],
      bounds: {
        cardSource: "none: card source evidence reads forgotten receipts and forgotten sources only " +
          "(src/document-card-visibility.mjs:372-380); active receipts are not enumerated, so the memory adapter's counts are used",
      },
      // No card Context Read: the store refuses the card type (src/context-read.mjs:26-31) and serves memory evidence
      // only (173-178, 203); this composition supplies no Context Read store, so core refuses first
      // (packages/core/src/service/context-read-fetch.mjs:245).
      unsupported: Object.fromEntries([
        ["explicit", "explicit card fetch is refused with capability_unavailable: no Context Read store " +
          "(packages/core/src/service/context-read-fetch.mjs:245); the Postgres store serves memory evidence only " +
          "(src/context-read.mjs:173-178, 203)"],
        ...["context", "snapshot", "refPage", "refContinuation"].map(path => [path, "no card Context Read on Postgres: " +
          "the store refuses the card type (src/context-read.mjs:26-31), so no session attachment, snapshot or ref is issued"]),
      ]),
      // The explicit path still runs; this is the refusal that marks it unsupported.
      unsupportedCodes: { explicit: ["capability_unavailable"] },
      // Postgres has no conflict marker: the archive ignores a duplicate address (src/raw.mjs:38-43, 317-327), so the
      // conflict case only repeats a rejected duplicate write.
      actionLabels: { conflict: "duplicate-write (no marker)" },
      notApplicable(spec) {
        if (spec.field === "ancestor") {
          return "Postgres Raw and document cards are personal-scope only (src/raw.mjs:117-120, src/memory-input.mjs:37-39, " +
            "src/document-card-rows.mjs:55), so the cross-namespace ancestor fixture cannot be built";
        }
        if (spec.action === "withdrawal") {
          return "Postgres has no card receipt withdrawal marker: replaceContent deletes receipts without one " +
            "(src/memory-store.mjs:162-165, src/memory-rows.mjs:302-304)";
        }
        return null;
      },
      async open() {
        const owner = `mask-seq-${++owners}-${randomUUID().slice(0, 8)}`;
        await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
        await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
        return {
          storage,
          scope: () => ({ owner, namespace: null }),
          async inspect(_scope, { client, sessionId, messageId }, { expected, cardId }) {
            const address = [owner, client, sessionId, messageId];
            const { rows: [row] } = await pool.query(`SELECT content FROM raw_messages
              WHERE user_id = $1 AND client = $2 AND session_id = $3 AND message_id = $4`, address);
            const { rows: [fence] } = await pool.query(`SELECT 1 AS fenced FROM capture_raw_fences
              WHERE user_id = $1 AND client = $2 AND session_id = $3`, address.slice(0, 3));
            const { rows: [counts] } = await pool.query(`SELECT count(*) FILTER (WHERE forgotten_at IS NULL)::int AS active,
              count(*) FILTER (WHERE forgotten_at IS NOT NULL)::int AS forgotten FROM core_memory_receipts
              WHERE user_id = $1 AND client = $2 AND session_id = $3 AND message_id = $4`, address);
            const { rows: [card] } = await pool.query(`SELECT hidden_reason, tombstoned FROM document_cards
              WHERE user_id = $1 AND id = $2`, [owner, cardId]);
            // A forget write records the Raw sources its text withholds (src/raw-purge.mjs:212-220, 277-285).
            const { rows: [forgotten] } = await pool.query(`SELECT 1 AS denied FROM core_forgotten_sources
              WHERE user_id = $1 AND core_namespace IS NULL AND client = $2 AND session_id = $3 AND message_id = $4`, address);
            const { rows: [size] } = await pool.query(`SELECT ((SELECT count(*) FROM memories WHERE user_id=$1) +
              (SELECT count(*) FROM core_memory_receipts WHERE user_id=$1 AND forgotten_at IS NULL))::int AS scan`, [owner]);
            return {
              scan: size.scan,
              raw: !row ? "absent" : row.content === expected ? "original" : row.content === "" ? "blank" : "other",
              fenced: Boolean(fence), markers: forgotten ? ["forgotten-source"] : [],
              receipts: counts.active, forgottenReceipts: counts.forgotten,
              cardState: card ? (card.tombstoned ? "tombstoned" : card.hidden_reason ?? "live") : "absent",
            };
          },
          async close() {},
        };
      },
    };

    await runMaskSequences(env);
  });
