import assert from "node:assert/strict";
import test from "node:test";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresRawReads, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { namespaceKey } from "../src/memory-input.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("Postgres Raw vetoes match explicit-save client aliases", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const selection = { owner: "owner", namespaces: [null] };
  const options = { lineageSecret: "fixture" };
  const uow = createPostgresUnitOfWork(source);
  const raw = createPostgresRawReads(options);
  const { fence } = createPostgresMemoryReads(options);
  await pool.query("INSERT INTO users (id) VALUES ('owner'), ('other')");
  const archive = (id, client, sessionId) => pool.query(`INSERT INTO raw_messages
    (id, user_id, client, session_id, message_id, role, content, occurred_at)
    VALUES ($1, 'owner', $2, $3, $1, 'user', 'Petrel nesting notes', to_timestamp(1))`, [id, client, sessionId]);
  const read = id => uow.run(selection.owner, { readOnly: true }, async tx => {
    const page = await raw.listRaw(tx, selection, { cursor: null, limit: 20 });
    const rows = await fence.readVisibleRaw(tx, selection, [{ type: "raw", namespace: null, id }]);
    return [page.items.some(({ ref }) => ref.id === id), rows.length === 1];
  });

  for (const veto of ["durable denial", "receipt tombstone"]) {
    await t.test(veto, async t => {
      const cases = [
        ["logical veto", "mcp", "desktop", "mcp-save:forward", "owner", null, false],
        ["physical veto", "desktop", "mcp", "mcp-save:reverse", "owner", null, false],
        ["ordinary session", "mcp", "desktop", "ordinary", "owner", null, true],
        ["ordinary session reverse", "desktop", "mcp", "ordinary-reverse", "owner", null, true],
        ["different logical client", "desktop", "mobile", "mcp-save:logical", "owner", null, true],
        ["another owner", "mcp", "desktop", "mcp-save:owner", "other", null, true],
      ];
      if (veto === "durable denial") {
        cases.push(["another namespace", "mcp", "desktop", "mcp-save:namespace", "owner", "project", true]);
      }
      for (const [name, client, forgottenClient, sessionId, owner, namespace, visible] of cases) {
        await t.test(name, async () => {
          const id = `${veto} ${name}`;
          await archive(id, client, sessionId);
          assert.deepEqual(await read(id), [true, true], "before veto");
          if (veto === "durable denial") {
            await pool.query(`INSERT INTO core_forgotten_sources
              (user_id, client, session_id, message_id, core_namespace) VALUES ($1, $2, $3, $4, $5)`,
            [owner, forgottenClient, sessionId, id, namespaceKey(namespace, true)]);
          } else {
            await pool.query(`INSERT INTO core_memory_receipts
              (user_id, client, session_id, message_id, memory_id, role, forgotten_at)
              VALUES ($1, $2, $3, $4, 'retired', 'user', now())`, [owner, forgottenClient, sessionId, id]);
          }
          assert.deepEqual(await read(id), [visible, visible], "after veto");
        });
      }
    });
  }

  await t.test("erasing a named memory leaves personal Raw visible", async () => {
    const id = "named-receipt";
    const sessionId = "mcp-save:named-receipt";
    const scope = { owner: selection.owner, namespace: "project" };
    await archive(id, "mcp", sessionId);
    await pool.query(`INSERT INTO memories
      (id, user_id, core_namespace, text, kind, text_hash, embedding, embedding_model, source_kind)
      VALUES ($1, $2, $3, 'Named note', 'fact', $1, array_fill(0::real, ARRAY[1536])::vector, 'fixture', 'mcp')`,
    [id, scope.owner, namespaceKey(scope.namespace, true)]);
    await pool.query(`INSERT INTO core_memory_receipts (user_id, client, session_id, message_id, memory_id, role)
      VALUES ($1, 'desktop', $2, $3, $3, 'user')`, [scope.owner, sessionId, id]);
    assert.deepEqual(await read(id), [true, true]);
    const store = createPostgresMemoryStore({ allowNonNullNamespace: true });
    assert.equal(await uow.run(scope.owner, { pauseLock: true }, tx => store.erase(tx, scope, id)), true);
    assert.equal((await pool.query("SELECT 1 FROM core_memory_receipts WHERE memory_id = $1", [id])).rowCount, 0);
    assert.deepEqual(await read(id), [true, true]);
  });
});
