import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { buildDocumentCard, documentCardVisible } from "@cairn-ink/core/routing";
import {
  createPostgresCapturePorts, createPostgresDocumentCardStore, createPostgresHostWriteHookPort,
  createPostgresRawPorts, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { readReceipts } from "../src/memory-rows.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const cases = [
  { name: "physical tombstone", client: "desktop", tombstone: "mcp", explicit: true, blocked: true },
  { name: "logical tombstone", client: "mcp", tombstone: "desktop", explicit: true, blocked: true },
  { name: "ordinary session distinguishes clients", client: "mcp", tombstone: "desktop" },
  { name: "explicit save distinguishes two non-MCP clients", client: "desktop", tombstone: "mobile", explicit: true },
  { name: "different session", client: "mcp", tombstone: "desktop", explicit: true, differentSession: true },
  { name: "different message", client: "desktop", tombstone: "mcp", explicit: true, differentMessage: true },
];

const digest = text => createHash("sha256").update(text).digest("hex");
const vector = [1, ...Array(1535).fill(0)];
const message = { id: "turn", role: "user", content: "The workshop has a spare level.", occurredAtMs: 1000 };

async function fixture(pool, write, options) {
  const scope = { owner: randomUUID(), namespace: null };
  const sessionId = options.explicit ? "mcp-save:" + randomUUID() : randomUUID();
  const { client } = options;
  const address = { client, sessionId, messageId: message.id };
  const key = { scope, client, sessionId, eventId: randomUUID(), payloadDigest: digest(message.content) };
  const receipt = { ...address, role: message.role, occurredAtMs: message.occurredAtMs };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [scope.owner]);
  const run = operation => write(scope.owner, { pauseLock: true }, operation);
  const tombstone = () => pool.query(`INSERT INTO core_memory_receipts
    (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    VALUES ($1, 'erased', $2, $3, $4, 'user', now())`,
  [scope.owner, options.tombstone, options.differentSession ? sessionId + "-other" : sessionId,
    options.differentMessage ? message.id + "-other" : message.id]);
  const seedRaw = () => pool.query(`INSERT INTO raw_messages
    (id, user_id, client, session_id, message_id, role, content, occurred_at)
    VALUES ($1, $2, $3, $4, $5, 'user', $6, to_timestamp(1))`,
  [randomUUID(), scope.owner, client, sessionId, message.id, message.content]);
  const storedRaw = async () => (await pool.query("SELECT content FROM raw_messages WHERE user_id = $1",
    [scope.owner])).rows.map(row => row.content);
  const storedMemories = async () => (await pool.query("SELECT text FROM memories WHERE user_id = $1",
    [scope.owner])).rows.map(row => row.text);
  return { scope, address, key, receipt, run, tombstone, seedRaw, storedRaw, storedMemories };
}

test("receipt tombstone vetoes match explicit-save aliases", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const { run } = createPostgresUnitOfWork(source);
  const lineage = { lineageSecret: randomUUID() };
  const { raw } = createPostgresRawPorts(lineage);
  const capture = createPostgresCapturePorts({ ...lineage, nearDuplicate: false });
  const host = createPostgresHostWriteHookPort({ context: new AsyncLocalStorage(), rawVisibility: lineage });
  const cards = createPostgresDocumentCardStore(lineage);
  const candidate = receipt => ({
    kind: "fact", content: message.content, confidence: 1, textHash: "sha256:" + digest(message.content),
    embedding: { model: "test", vector: Float32Array.from(vector) }, receipts: [receipt],
  });

  const sites = [
    ["receipt delivery", async f => {
      await pool.query(`INSERT INTO core_memory_receipts
        (user_id, memory_id, client, session_id, message_id, role, occurred_at)
        VALUES ($1, 'survivor', $2, $3, $4, 'user', to_timestamp(1))`,
      [f.scope.owner, f.address.client, f.address.sessionId, f.address.messageId]);
      const deliver = async () => (await readReceipts(pool.query.bind(pool), f.scope.owner, ["survivor"], undefined, true))
        .get("survivor") ?? [];
      assert.deepEqual(await deliver(), [f.receipt]);
      await f.tombstone();
      return { actual: await deliver(), visible: [f.receipt], hidden: [] };
    }],
    ["Raw archive", async f => {
      await f.tombstone();
      await f.run(tx => raw.archive(tx, f.key, [message]));
      return { actual: [await f.storedRaw(), await f.storedMemories()], visible: [[message.content], []], hidden: [[], []] };
    }],
    ["capture admission", async f => {
      await f.tombstone();
      await f.run(tx => capture.admit(tx, f.key, [message]));
      const { messages } = await f.run(tx => capture.load(tx, f.key));
      const { token } = await f.run(tx => capture.claim(tx, f.key, messages, { leaseMs: 60_000 }));
      const retained = messages.filter(({ content }) => content !== "");
      await f.run(tx => raw.archive(tx, f.key, retained));
      await f.run(async tx => {
        if (retained.length) await capture.assertEligible(tx, f.key, [0]);
        await capture.finish(tx, token, retained.length ? [candidate(f.receipt)] : []);
      });
      return { actual: [messages[0].content, await f.storedRaw(), await f.storedMemories()],
        visible: [message.content, [message.content], [message.content]], hidden: ["", [], []] };
    }],
    ["Raw import", async f => {
      await f.tombstone();
      await f.run(tx => raw.importArchive(tx, f.scope, f.address, [message]));
      return { actual: [await f.storedRaw(), await f.storedMemories()], visible: [[message.content], []], hidden: [[], []] };
    }],
    ["receipt admission with missing or mixed provenance", async (f, options) => {
      // For logical-to-physical matching, mixed provenance must omit the logical client
      // even though the physical Raw turn remains a complete source of positive evidence.
      if (options.blocked && f.address.client === "mcp") {
        for (const kind of ["mcp", "plugin"]) {
          await pool.query(`INSERT INTO memories
            (id, user_id, text, text_hash, kind, embedding, embedding_model, source_kind, source_client, source_session_id)
            VALUES ($1, $2, $3, $4, 'fact', $5, 'test', $6, $7, $8)`,
          [randomUUID(), f.scope.owner, kind, digest(kind), JSON.stringify(vector), kind,
            options.tombstone, f.address.sessionId]);
        }
      }
      // A direct claim carries lease evidence and does not reserve a persisted outbox.
      const { token } = await f.run(tx => capture.claim(tx, f.key, [message], { leaseMs: 60_000 }));
      assert.ok(token);
      await f.seedRaw();
      await f.tombstone();
      const finish = () => f.run(async tx => {
        await capture.assertEligible(tx, f.key, [0]);
        await capture.finish(tx, token, [candidate(f.receipt)]);
      });
      const outcome = await finish().then(() => "stored", error => {
        if (error.code !== "suppressed") throw error;
        return error.code;
      });
      const texts = await f.storedMemories();
      return { actual: [outcome, texts.includes(message.content)], visible: ["stored", true], hidden: ["suppressed", false] };
    }],
    ["capture finish source admission", async f => {
      // Finish verifies an already archived turn before passing it to the host hook.
      await f.seedRaw();
      const source = { position: 0, messageId: message.id, role: message.role, occurredAtMs: message.occurredAtMs };
      const sources = () => f.run(tx => host.captureSources(tx, f.key, [source], [message]));
      assert.deepEqual(await sources(), [source]);
      await f.tombstone();
      const admitted = (await sources()).map(({ position }) => [message][position].content);
      return { actual: [admitted, await f.storedRaw(), await f.storedMemories()],
        visible: [[message.content], [message.content], []], hidden: [[], [message.content], []] };
    }],
    ["document-card evidence with missing provenance", async f => {
      // Draft cards can be read without Raw. No citing memory survives to supply a logical alias.
      const { client, sessionId } = f.address;
      const { card: routed } = await buildDocumentCard(message, {
        scope: f.scope, client, canonicalSessionKey: JSON.stringify([client, sessionId]),
      });
      const card = {
        id: routed.id, scope: f.scope, origin: "router", title: routed.title, body: routed.body,
        contentHash: digest(message.content), date: null, sourceMessage: f.address, sourceMemories: [], sentences: [], stale: [],
      };
      await f.run(tx => cards.put(tx, f.scope, card));
      const ref = { type: "card", id: card.id, namespace: null };
      const evidence = () => run(f.scope.owner, { readOnly: true }, async tx => {
        const [input] = await cards.visibilityInputs(tx, f.scope, [ref], { requireRaw: false });
        return { draft: (await cards.get(tx, f.scope, card.id))?.body ?? null, verdict: await documentCardVisible(input) };
      });
      const visible = { draft: card.body, verdict: { visible: true, reason: null } };
      assert.deepEqual(await evidence(), visible);
      await f.tombstone();
      return { actual: await evidence(), visible, hidden: { draft: null, verdict: { visible: false, reason: "source_withheld" } } };
    }],
  ];

  for (const [site, exercise] of sites) {
    await t.test(site, async t => {
      for (const options of cases) {
        await t.test(options.name, async () => {
          const f = await fixture(pool, run, options);
          const { actual, visible, hidden } = await exercise(f, options);
          assert.deepEqual(actual, options.blocked ? hidden : visible);
        });
      }
    });
  }
});
