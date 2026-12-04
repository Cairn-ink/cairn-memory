import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresSupersessionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const model = "test";
const embedding = [1, ...Array(1535).fill(0)];
const messageId = "turn";
const text = "The notebook is in the cabinet.";

const cases = [
  { name: "physical denial covers logical receipt", sessionId: "mcp-save:one", denied: "mcp", client: "desktop", hidden: true },
  { name: "logical denial covers physical receipt", sessionId: "mcp-save:two", denied: "desktop", client: "mcp", hidden: true },
  { name: "ordinary sessions distinguish logical clients", sessionId: "ordinary", denied: "mobile", client: "desktop", hidden: false },
  { name: "ordinary sessions honor exact denials", sessionId: "ordinary", denied: "desktop", client: "desktop", hidden: true },
  { name: "ordinary sessions distinguish MCP from other clients", sessionId: "ordinary", denied: "mcp", client: "desktop", hidden: false },
  { name: "explicit saves distinguish two non-MCP clients", sessionId: "mcp-save:three", denied: "mobile", client: "desktop", hidden: false },
];

test("Postgres memory source denials match MCP explicit-save aliases", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const uow = createPostgresUnitOfWork(source);
  const { hydrate, fence } = createPostgresMemoryReads();
  const { lexical, vector } = createPostgresMemoryCandidates();
  const supersession = createPostgresSupersessionStore();

  for (const [index, { name, sessionId, denied, client, hidden }] of cases.entries()) {
    await t.test(name, async t => {
      const owner = `owner-${index}`;
      const scope = { owner, namespace: null };
      const readSet = { owner, namespaces: [null] };
      const ref = { type: "memory", id: `citing-${index}`, namespace: null };
      const anchor = `anchor-${index}`;
      const read = body => uow.run(owner, { readOnly: true }, body);
      const expected = hidden ? [] : [ref];

      await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
      for (const [id, body, kind, sourceClient, sourceSession] of [
        [ref.id, text, sessionId.startsWith("mcp-save:") ? "mcp" : "plugin", "desktop", sessionId],
        [anchor, "Independent evidence.", "web", null, null],
      ]) {
        await pool.query(`INSERT INTO memories (id, user_id, text, text_hash, kind, embedding, embedding_model,
          source_kind, source_client, source_session_id) VALUES ($1, $2, $3, $4, 'fact', $5, $6, $7, $8, $9)`,
        [id, owner, body, createHash("sha256").update(body).digest("hex"), JSON.stringify(embedding), model,
          kind, sourceClient, sourceSession]);
      }
      await pool.query(`INSERT INTO core_memory_receipts
        (user_id, memory_id, client, session_id, message_id, role) VALUES ($1, $2, $3, $4, $5, 'user')`,
      [owner, ref.id, client, sessionId, messageId]);
      await uow.run(owner, {}, tx => supersession.record(tx, scope, {
        previous: { id: anchor, revision: 1 }, replacement: { id: ref.id, revision: 1 },
      }, [], 1));
      await pool.query(`INSERT INTO public.core_forgotten_sources
        (user_id, client, session_id, message_id) VALUES ($1, $2, $3, $4)`, [owner, denied, sessionId, messageId]);

      for (const intent of ["recall", "read"]) {
        await t.test(`hydrate (${intent})`, async () => {
          const rows = await read(tx => hydrate.hydrate(tx, readSet, [ref], intent));
          assert.deepEqual(rows.map(row => row.memory.text), hidden ? [] : [text]);
        });
      }
      await t.test("visibility fence", async () => {
        assert.deepEqual(await read(tx => fence.assertVisible(tx, readSet, [ref])), expected);
      });
      await t.test("lexical candidates", async () => {
        const result = await read(tx => lexical.lexical(tx, readSet, "notebook", 10));
        assert.deepEqual(result.rows.map(row => row.ref), expected);
      });
      await t.test("vector candidates", async () => {
        const result = await read(tx => vector.vector(tx, readSet, new Float32Array(embedding), model, 10));
        assert.deepEqual(result.rows.map(row => row.ref.id).sort(), hidden ? [anchor] : [anchor, ref.id]);
      });
      await t.test("relation read", async () => {
        const view = await read(tx => supersession.read(tx, scope, anchor));
        assert.deepEqual(view, { supersededBy: hidden ? null : ref.id, supersedes: [] });
      });
    });
  }
});
