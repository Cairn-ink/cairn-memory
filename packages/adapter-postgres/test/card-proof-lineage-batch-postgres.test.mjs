import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { buildDocumentCard } from "../../core/src/routing/index.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import { createPostgresDocumentCardStore, createPostgresUnitOfWork } from "../src/index.mjs";
import { runOperation } from "../src/uow.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const digest = text => createHash("sha256").update(text).digest("hex");
const sessionKey = (client, sessionId) => digest(JSON.stringify([client, sessionId]));

test("Postgres batches card lineage and linked-session denials without mixing turns", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const scope = { owner: "fixture", namespace: null };
  const options = { lineageSecret: "fixture", hashSessionKey: sessionKey, sessionKey };
  const captureProofs = createCaptureProofs(options.lineageSecret);
  const store = createPostgresDocumentCardStore(options);
  const { run } = createPostgresUnitOfWork(source);
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);

  async function seed(messageId, client, linked) {
    const sessionId = "fork";
    const root = `mcp-save:${messageId}`;
    const message = { id: messageId, role: "user", content: `The ${messageId} specimen is ready.`, occurredAtMs: 1000 };
    await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
      VALUES ($1, $2, $3, $4, $1, 'user', $5, to_timestamp(1))`,
    [messageId, scope.owner, client, sessionId, message.content]);
    if (linked) {
      const [{ message_mac, content_mac }] = await captureProofs({ scope, client }, [message]);
      await pool.query(`INSERT INTO capture_raw_lineage (user_id, client, session_id, message_mac, content_mac)
        VALUES ($1, $2, $3, $4, $5)`, [scope.owner, client, root, message_mac, content_mac]);
    }
    const { card } = await buildDocumentCard(message, { scope, client, canonicalSessionKey: sessionKey(client, sessionId) });
    assert.ok(card);
    const sourceMessage = { client, sessionId, messageId };
    const record = { id: card.id, scope, origin: "router", title: card.title, body: card.body, date: card.date,
      contentHash: digest(card.body), sourceMessage, sourceMemories: [],
      sentences: card.sentences.map(({ start, end }) => ({ start, end, source: sourceMessage })), stale: [] };
    assert.equal((await run(scope.owner, {}, tx => store.put(tx, scope, record))).status, "inserted");
    return { id: card.id, root, messageId };
  }

  async function readCards(ids) {
    const lookups = [];
    const visible = await run(scope.owner, { readOnly: true }, tx => runOperation(tx, query =>
      store.readFileableCards((sql, values) => {
        // The other privacy reads check fences or receipts at the card's own address.
        if (!/\b(?:capture_raw_fences|core_memory_receipts)\b/.test(sql)) {
          const lineage = /\bcapture_raw_lineage\b/.test(sql);
          const denials = /\bcore_forgotten_sources\b/.test(sql);
          if (lineage || denials) lookups.push({ lineage, denials });
        }
        return query(sql, values);
      }, scope.owner, ids)));
    return { visible: new Set(visible.keys()), lookups };
  }

  const aliased = await seed("aliased", "mcp", true);
  const unrelated = await seed("unrelated", "cli", true);
  const unlinked = await seed("unlinked", "mcp", false);
  const ids = [aliased.id, unrelated.id, unlinked.id];
  assert.deepEqual((await readCards(ids)).visible, new Set(ids));

  // Desktop aliases MCP on explicit saves. Desktop and CLI are unrelated even on those saves.
  for (const { root, messageId } of [aliased, unrelated, unlinked]) {
    await pool.query(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
      VALUES ($1, 'desktop', $2, $3)`, [scope.owner, root, messageId]);
  }

  const batch = await readCards(ids);
  assert.deepEqual(batch.visible, new Set([unrelated.id, unlinked.id]), "only the aliased lineage turn is denied");
  assert.deepEqual(batch.lookups, [{ lineage: true, denials: false }, { lineage: false, denials: true }]);

  const withoutLinks = await readCards([unlinked.id]);
  assert.deepEqual(withoutLinks.visible, new Set([unlinked.id]));
  assert.deepEqual(withoutLinks.lookups, [{ lineage: true, denials: false }]);
});
