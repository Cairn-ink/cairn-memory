import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { allDigests } from "../../core/src/index.mjs";
import { buildDocumentCard } from "../../core/src/routing/index.mjs";
import { CARD_COLUMNS } from "../src/document-card-rows.mjs";
import { createPostgresDocumentCardStore, createPostgresSuppressionStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { runOperation } from "../src/uow.mjs";
import { createPostgresDocumentCardStore as createOracleStore } from "./fixtures/card-proof-oracle/document-cards.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "owner";
const scope = { owner, namespace: null };
const hash = text => createHash("sha256").update(text).digest("hex");
const hashSessionKey = (client, sessionId) => hash(JSON.stringify([client, sessionId]));
const options = { lineageSecret: "fixture", hashSessionKey, sessionKey: hashSessionKey };
const usualVector = [1, 0, ...Array(1534).fill(0)];
const forgottenVector = [0, 1, ...Array(1534).fill(0)];

async function cardFixture(t) {
  const { pool, source } = await migrationDatabase(t);
  await pool.query("INSERT INTO users (id) VALUES ('owner'), ('other')");
  const { run } = createPostgresUnitOfWork(source);
  const suppressions = createPostgresSuppressionStore({ hashSessionKey });
  const store = createPostgresDocumentCardStore(options);
  const { readFileableCards: readPerCard } = createOracleStore(options);
  const query = (sql, args) => pool.query(sql, args);
  const ids = [];
  const visible = new Map();
  const links = new Map();

  const compare = async (requestedIds = ids, { orderBatchRows = false } = {}) => {
    const requested = new Set(requestedIds);
    const comparison = await run(owner, { readOnly: true }, tx => runOperation(tx, async read => {
      const expectedLinks = new Map();
      const expected = await readPerCard(read, owner, requestedIds, expectedLinks);

      // The card query has no ORDER BY. Pin only the returned row order so denied cards
      // straddle the actual chunk split regardless of the Postgres query plan.
      let ordered = false;
      const readBatch = orderBatchRows ? async (sql, args) => {
        const result = await read(sql, args);
        if (sql.startsWith(`SELECT ${CARD_COLUMNS} FROM document_cards c`)) {
          const rowsById = new Map(result.rows.map(row => [row.id, row]));
          assert.equal(result.rows.length, requested.size);
          assert.deepEqual(new Set(rowsById.keys()), requested);
          result.rows = [...requested].map(id => rowsById.get(id));
          ordered = true;
        }
        return result;
      } : read;
      const actualLinks = new Map();
      const actual = await store.readFileableCards(readBatch, owner, requestedIds, actualLinks);
      return { expected, expectedLinks, actual, actualLinks, ordered };
    }));

    const { expected, expectedLinks, actual, actualLinks, ordered } = comparison;
    assert.deepEqual(expected, new Map([...visible].filter(([id]) => requested.has(id))), "oracle verdicts and hashes");
    assert.deepEqual(expectedLinks, new Map([...links].filter(([id]) => requested.has(id))), "oracle placement links");
    if (orderBatchRows) assert.ok(ordered, "the boundary cards went through the full matcher");
    assert.deepEqual(actual, expected, "batched verdicts and hashes");
    assert.deepEqual(actualLinks, expectedLinks, "batched placement links");
  };

  async function seed(name, expected, config = {}) {
    const { cardOwner = owner, memoryOwner = owner, client = "fixture", sessionId = name,
      physical = client, archive = true, authored = false, revision = 1, vector = usualVector } = config;
    const messageId = name;
    const content = `The specimen for ${name} is ready.`;
    const memoryId = `memory-${name}`;
    const contentHash = hash(`Stored body version for ${name}`);
    const { card } = await buildDocumentCard({ id: messageId, role: "user", content }, {
      scope: { owner: cardOwner, namespace: null }, client, canonicalSessionKey: hashSessionKey(client, sessionId),
    });
    assert.ok(card);
    const sourceMemories = [{ id: memoryId, revision }];
    const address = [client, sessionId, messageId];
    await query(`INSERT INTO memories (id, user_id, text, kind, text_hash, embedding, embedding_model,
      source_kind, source_client, source_session_id)
      VALUES ($1, $2, $3, 'fact', $4, $5, 'fixture', $6, $7, $8)`,
    [memoryId, memoryOwner, content, hash(content), JSON.stringify(vector), physical === client ? "plugin" : "mcp", client, sessionId]);
    if (archive) await query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
      VALUES ($1, $2, $3, $4, $5, 'user', $6)`, [card.id, cardOwner, physical, sessionId, messageId, content]);
    await query(`INSERT INTO document_cards (user_id, scope_id, id, content_hash, title, body, origin,
      source_client, source_session_id, source_message_id, source_memories, sentences, stale)
      VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, '[]')`, [cardOwner, card.id,
      contentHash, card.title, card.body, authored ? "manual" : "router", ...(authored ? [null, null, null] : address),
      JSON.stringify(sourceMemories), JSON.stringify(authored ? [] : card.sentences.map(({ start, end }) =>
        ({ start, end, source: { client, sessionId, messageId } })))]);
    ids.push(card.id);
    if (expected) {
      visible.set(card.id, contentHash);
      links.set(card.id, sourceMemories);
    }
    return { id: card.id, memoryId, address, client, sessionId, messageId, content };
  }

  const deny = (address, target = owner, namespace = null) => query(`INSERT INTO core_forgotten_sources
    (user_id, client, session_id, message_id, core_namespace) VALUES ($1, $2, $3, $4, $5)`,
  [target, ...address, namespace]);
  const receipt = (id, address, forgotten = false) => query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, $2, $3, $4, $5, 'user', CASE WHEN $6 THEN now() END)`, [owner, id, ...address, forgotten]);
  const fact = (name, value) => run(owner, {}, tx => suppressions.writeFact(tx,
    { ...scope, ...value, origin: "forget", actionId: name }, hash(name)));
  const forgetSpan = card => fact(card.messageId, { kind: "rawSpan", sessionKeyHash: hashSessionKey(card.client, card.sessionId),
    messageKey: card.messageId, startUtf16: 0, endUtf16: 4, contentDigest: hash(card.content) });

  return { query, ids, compare, seed, deny, receipt, fact, forgetSpan };
}

test("Postgres batched card proofs preserve per-card verdicts, hashes, and placement sources", migrationDbTest, async t => {
  const { query, ids, compare, seed, deny, receipt, fact, forgetSpan } = await cardFixture(t);

  const live = await seed("live", true, { sessionId: "reused" });
  await seed("same-session", true, { sessionId: "reused" });
  await seed("non-ascii-address", true, { client: "編輯器", sessionId: "工作記錄/🌿" });
  await seed("authored", true, { authored: true, archive: false });
  const missingRaw = await seed("missing-raw", true, { archive: false });
  await query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    VALUES ('other-raw', 'other', $1, $2, $3, 'assistant', $4)`, [...missingRaw.address, missingRaw.content]);
  await seed("other-card", false, { cardOwner: "other" });
  await seed("other-linked-memory", false, { memoryOwner: "other" });
  const assistant = await seed("assistant-raw", false);
  await query("UPDATE raw_messages SET role = 'assistant' WHERE id = $1", [assistant.id]);
  const wrongId = await seed("wrong-id", false);
  await query("UPDATE document_cards SET id = 'wrong-id' WHERE user_id = $1 AND id = $2", [owner, wrongId.id]);
  ids.push("wrong-id");
  await seed("wrong-revision", false, { revision: 2 });
  const duplicateLink = await seed("duplicate-link", true);
  await query("UPDATE document_cards SET source_memories = $3 WHERE user_id = $1 AND id = $2", [owner, duplicateLink.id,
    JSON.stringify([0, 1].map(revision => ({ id: duplicateLink.memoryId, revision })))]);
  await compare();
  await deny(live.address, "other");
  await deny(live.address, owner, "project");
  for (const [name, update] of [
    ["hidden", "UPDATE document_cards SET hidden_reason = 'hidden'"],
    ["deleted", "DELETE FROM document_cards"],
    ["purged", "UPDATE document_cards SET tombstoned = true, title = '', body = '', sentences = '[]'"],
    ["stale", `UPDATE document_cards SET stale = '[{"memoryId":"old","replacementMemoryId":"new"}]'`],
  ]) {
    const card = await seed(name, false);
    await query(`${update} WHERE user_id = $1 AND id = $2`, [owner, card.id]);
  }
  const forgottenRaw = await seed("forgotten-raw", false);
  await receipt("forgotten-source", forgottenRaw.address, true);
  const deniedRaw = await seed("denied-raw", false);
  await deny(deniedRaw.address);
  const deniedSentence = await seed("denied-sentence", false);
  const [sentenceClient, sentenceSessionId, sentenceMessageId] = deniedRaw.address;
  await query("UPDATE document_cards SET sentences = $3 WHERE user_id = $1 AND id = $2", [owner, deniedSentence.id,
    JSON.stringify([{ start: 0, end: 4, source: { client: sentenceClient, sessionId: sentenceSessionId, messageId: sentenceMessageId } }])]);
  const deniedAlias = await seed("denied-alias", false, { client: "desktop", sessionId: "mcp-save:alias", physical: "mcp" });
  await deny(["mcp", deniedAlias.sessionId, deniedAlias.messageId]);
  const deniedPhysical = await seed("denied-physical", false, { client: "desktop", sessionId: "mcp-save:physical", physical: "mcp" });
  await deny(["old-client", deniedPhysical.sessionId, deniedPhysical.messageId]);
  await seed("visible-alias", true, { client: "desktop", sessionId: "mcp-save:live", physical: "mcp" });
  await compare();
  const forgottenText = await seed("forgotten-text", false);
  await fact("text", { kind: "text", mode: "exact", text: { digests: await allDigests(forgottenText.content) } });
  await seed("forgotten-vector", false, { vector: forgottenVector });
  await fact("vector", { kind: "text", mode: "full", text: {
    digests: await allDigests("An independent suppressed passage."), embedding: forgottenVector,
  } });
  for (const archive of [true, false]) {
    const card = await seed(`span-${archive}`, false, { archive });
    await forgetSpan(card);
  }
  const tombstonedMemory = await seed("tombstoned-memory", false);
  await query("INSERT INTO memory_forget_log (user_id, memory_id) VALUES ($1, $2)", [owner, tombstonedMemory.memoryId]);
  await query("DELETE FROM memories WHERE id = $1", [tombstonedMemory.memoryId]);
  const forgottenMemory = await seed("forgotten-memory", false);
  await fact("identity", { kind: "identity", memoryId: forgottenMemory.memoryId, throughRevision: 1 });
  const deniedMemory = await seed("denied-memory", false);
  const memoryAddress = ["separate", "different-session", "different-message"];
  await receipt(deniedMemory.memoryId, memoryAddress);
  await deny(memoryAddress);
  const session = await seed("withheld-session", false);
  await fact("session", { kind: "session", session: { client: session.client, sessionId: session.sessionId } });
  const fenced = await seed("raw-fence", false);
  await query("INSERT INTO capture_raw_fences (user_id, client, session_id) VALUES ($1, $2, $3)",
    [owner, fenced.client, fenced.sessionId]);
  const withheld = await seed("withheld-client", false, { client: "overflow" });
  await query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
    SELECT $1, $2, 'session-' || i, $3, $3 FROM generate_series(1, 1001) AS g(i)`, [owner, withheld.client, hash("lineage")]);
  await fact("overflow", { kind: "session", session: { client: withheld.client, sessionKeyHash: hashSessionKey(withheld.client, "missing") } });

  ids.push(live.id, "missing-id");
  await compare();
});

test("Postgres batched card proofs preserve results at the 128-card boundary", migrationDbTest, async t => {
  const { ids, compare, seed, deny } = await cardFixture(t);
  for (let position = 1; position <= 257; position++) {
    const denied = position === 128 || position === 129;
    const card = await seed(`boundary-${position}`, !denied);
    if (denied) await deny(card.address);
  }

  for (const count of [127, 128, 129, 257]) {
    await t.test(`${count} cards`, () => compare(ids.slice(0, count), { orderBatchRows: true }));
  }
  await t.test("duplicate card ID across the boundary", () => {
    const requested = [...ids.slice(0, 129), ids[126], ...ids.slice(129)];
    return compare(requested, { orderBatchRows: true });
  });
});

test("Postgres batched card proofs deny only the message with a forgotten span in a shared session", migrationDbTest, async t => {
  const { compare, seed, forgetSpan } = await cardFixture(t);
  const forgotten = await seed("shared-forgotten-span", false, { sessionId: "shared-span-session" });
  await seed("shared-visible-message", true, { sessionId: "shared-span-session" });
  await forgetSpan(forgotten);
  await compare();
});
