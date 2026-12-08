import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { capabilities } from "../../core/src/index.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { findMethod } from "../../core/src/service/find.mjs";
import { createCaptureProofs } from "../src/capture-source.mjs";
import {
  createPostgresDocumentCardCandidates, createPostgresDocumentCardStore, createPostgresMemoryReads,
  createPostgresRawPorts, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const term = "petrel";
const turn = { id: "turn", role: "user", content: "Petrel nesting\nThe petrel nests on the north cliff.", occurredAtMs: 1000 };
const sibling = { ...turn, id: "sibling", content: "Petrel feeding\nThe petrel feeds near the shore." };
const digest = text => createHash("sha256").update(text).digest("hex");
const sessionKey = (client, sessionId) => digest(JSON.stringify([client, sessionId]));
const embedding = { model: "fixture", vector: Float32Array.of(1, ...Array(1535).fill(0)) };

async function fixture({ pool, source }, { client = "fixture", explicitSave = false, legacyRoot = false, sameSession = false,
  rootCard = false, logicalCard = false, editedRoot = false, keepSibling = false, rootRawRemoved = false } = {}) {
  const scope = { owner: randomUUID(), namespace: null };
  const selection = { owner: scope.owner, namespaces: [null] };
  const root = { client, sessionId: (explicitSave ? "mcp-save:" : "") + randomUUID() };
  const copy = sameSession || rootCard ? root : { client, sessionId: randomUUID() };
  const logicalClient = "desktop";
  const options = { lineageSecret: randomUUID(), hashSessionKey: sessionKey, sessionKey };
  const uow = createPostgresUnitOfWork(source);
  const read = work => uow.run(scope.owner, { readOnly: true }, work);
  const write = work => uow.run(scope.owner, { pauseLock: true }, work);
  const { raw, sessionLineage } = createPostgresRawPorts(options);
  const documentCards = createPostgresDocumentCardStore(options);
  const documentCardCandidates = createPostgresDocumentCardCandidates(options);
  const { fence, snapshot } = createPostgresMemoryReads(options);
  const find = findMethod({ storage: { uow, fence, snapshot, documentCards, documentCardCandidates,
    capabilities: capabilities({ documentCards: true, documentCardSearch: true }) } });

  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  if (explicitSave) {
    const text = "A saved note";
    await pool.query(`INSERT INTO memories
      (id, user_id, text, text_hash, kind, source_kind, source_client, source_session_id, embedding, embedding_model)
      VALUES ($1, $2, $3, $4, 'fact', 'mcp', $5, $6, $7, $8)`,
    [randomUUID(), scope.owner, text, digest(text), logicalClient, root.sessionId,
      JSON.stringify(Array.from(embedding.vector)), embedding.model]);
  }

  const citedTurn = explicitSave ? { ...turn, id: root.sessionId } : turn;
  const messages = keepSibling ? [citedTurn, sibling] : [citedTurn];
  const rootTurn = {
    ...citedTurn,
    role: explicitSave && copy !== root ? "assistant" : citedTurn.role,
    content: editedRoot ? "Earlier wording for the same message ID." : citedTurn.content,
  };
  const rootMessages = keepSibling ? [rootTurn, sibling] : [rootTurn];
  const importMessages = async (session, batch) => {
    assert.deepEqual(await write(tx => raw.importArchive(tx, scope, session, batch)),
      { archived: batch.length, existing: 0, withheld: 0 });
  };
  if (legacyRoot) {
    // The legacy anchor records just an ID. Keep the archived turn as the content witness.
    const sign = createCaptureProofs(options.lineageSecret).sign;
    const anchors = await Promise.all(rootMessages.map(async message =>
      ({ messageMac: await sign(message.id), contentMac: null })));
    await write(tx => sessionLineage.recordAnchors(tx, scope, root, anchors));
    for (const message of rootMessages) {
      await pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content, occurred_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp(1))`,
      [randomUUID(), scope.owner, root.client, root.sessionId, message.id, message.role, message.content]);
    }
  } else {
    await importMessages(root, rootMessages);
  }
  if (copy !== root) await importMessages(copy, messages);
  if (rootRawRemoved) {
    const removed = await pool.query("DELETE FROM raw_messages WHERE user_id = $1 AND session_id = $2",
      [scope.owner, root.sessionId]);
    assert.equal(removed.rowCount, 1);
  }

  const refs = [];
  for (const message of messages) {
    const sourceMessage = { ...copy, client: logicalCard ? logicalClient : copy.client, messageId: message.id };
    const { card } = await buildDocumentCard(message, { scope, client: sourceMessage.client,
      canonicalSessionKey: sessionKey(sourceMessage.client, sourceMessage.sessionId) });
    assert.ok(card);
    const record = { id: card.id, scope, origin: "router", title: card.title, body: card.body, date: card.date,
      contentHash: digest(card.body), sourceMessage, sourceMemories: [],
      sentences: card.sentences.map(({ start, end }) => ({ start, end, source: sourceMessage })), stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, record, embedding))).status, "inserted");
    refs.push({ type: "card", id: card.id, namespace: null });
  }

  async function deny({ logicalDenial, unrelated }) {
    const address = [scope.owner, scope.namespace, logicalDenial ? logicalClient : root.client, root.sessionId,
      unrelated ? "other-turn" : citedTurn.id];
    await pool.query(`INSERT INTO core_forgotten_sources (user_id, core_namespace, client, session_id, message_id)
      VALUES ($1, $2, $3, $4, $5)`, address);
    assert.equal((await pool.query(`SELECT 1 FROM core_forgotten_sources WHERE user_id = $1
      AND core_namespace IS NOT DISTINCT FROM $2 AND client = $3 AND session_id = $4 AND message_id = $5`,
    address)).rowCount, 1, "the root address has a durable denial");
    for (const table of ["core_suppression_facts", "core_memory_receipts", "capture_raw_fences"]) {
      assert.equal((await pool.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [scope.owner])).rowCount, 0,
        `${table} has no independent reason to hide the card`);
    }
  }

  async function expectVisible(visible) {
    const expectedIds = (visible ? refs : refs.slice(1)).map(({ id }) => id).sort();
    const expectedVerdicts = refs.map(({ id }) => expectedIds.includes(id) ? "visible" : "source_withheld");
    const inputs = await read(tx => documentCards.visibilityInputs(tx, scope, refs));
    const verdicts = await Promise.all(inputs.map(async input => {
      const verdict = await documentCardVisible(input);
      return verdict.visible ? "visible" : verdict.reason;
    }));
    const found = (await find(scope, term, { kinds: ["card"] })).cards.map(({ id }) => id).sort();
    const lexical = await read(tx => documentCardCandidates.lexical(tx, selection, term, 10));
    const vector = await read(tx => documentCardCandidates.vector(tx, selection, embedding.vector, embedding.model, 10));
    assert.deepEqual({
      verdicts, find: found, lexical: lexical.rows.map(({ ref }) => ref.id).sort(),
      vector: vector.rows.map(({ ref }) => ref.id).sort(), coverage: vector.coverage,
    }, {
      verdicts: expectedVerdicts, find: expectedIds, lexical: expectedIds, vector: expectedIds,
      coverage: { eligible: refs.length, embedded: refs.length, complete: true },
    });
  }

  return { deny, expectVisible };
}

test("Postgres card proofs respect forgotten sources on hosted lineage roots", migrationDbTest, async t => {
  const db = await migrationDatabase(t);
  const explicit = { client: "mcp", explicitSave: true };
  const alias = { ...explicit, sameSession: true };
  const legacy = { legacyRoot: true };
  const cases = [
    ["a root denial hides the forked turn and preserves its sibling", { keepSibling: true }],
    ["another message denial on the root leaves the fork visible", { unrelated: true }],
    ["a proven root denial hides the fork after the root Raw has been removed", { rootRawRemoved: true }],
    ["a physical denial on an explicit-save root hides its fork", explicit],
    ["a logical client denial on an explicit-save root hides its fork", { ...explicit, logicalDenial: true }],
    ["another message denial through the logical client leaves the fork visible", { ...explicit, logicalDenial: true, unrelated: true }],
    ["a denial on an archived legacy root with an ID-only anchor hides its copy", legacy],
    ["a logical client denial hides a copy of an archived legacy explicit save", { ...legacy, ...explicit, logicalDenial: true }],
    ["another message denial on a legacy root leaves the copy visible", { ...legacy, unrelated: true }],
    ["a legacy root with different archived text under the same ID leaves the card visible", { ...legacy, editedRoot: true }],
    ["a physical denial hides a card citing the same save through its logical client", { ...alias, logicalCard: true }],
    ["a logical denial hides a card citing the same save through its physical client", { ...alias, logicalDenial: true }],
    ["another message denial leaves the same save visible through its alias", { ...alias, logicalCard: true, unrelated: true }],
    ["a card citing its root directly is hidden when that address is denied", { rootCard: true }],
  ];
  for (const [name, options] of cases) {
    await t.test(name, async () => {
      const { deny, expectVisible } = await fixture(db, options);
      await expectVisible(true);
      await deny(options);
      await expectVisible(options.unrelated || options.editedRoot);
    });
  }
});
