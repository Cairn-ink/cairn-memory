import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { compileFunction } from "node:vm";
import { createRawVisibility } from "@cairn-ink/adapter-postgres";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

test("the documented Raw reader excludes lineage fences before checking segment content", migrationDbTest, async t => {
  const { pool, source } = await migrationDatabase(t);
  const owner = "owner";
  const options = { lineageSecret: "fixture-secret" };
  const segment = {
    ref: { type: "raw", id: "fenced", namespace: null },
    client: "fixture-client", sessionId: "fenced", messageId: "message",
    role: "user", content: "Ordinary text", occurredAtMs: null, score: 0,
  };
  const allowed = { ...segment, ref: { ...segment.ref, id: "allowed" }, client: "other-client" };
  const clients = [segment.client, allowed.client];
  const segments = [segment, allowed];
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO capture_raw_fences (user_id, client, session_id) VALUES ($1, $2, $3)",
    [owner, segment.client, segment.sessionId]);

  const { query, release } = await source.connect();
  try {
    await query("BEGIN READ ONLY");
    const policy = await createRawVisibility(options)(query, owner, clients);
    assert.deepEqual(JSON.parse(policy.sessions), [{ client: segment.client, session_id: segment.sessionId }]);
    assert.deepEqual(await policy.visibleBatch(segments), segments);

    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const entry = readme.split("- `createRawVisibility(options)`")[1]?.split("- `readVisibility(")[0];
    const example = entry?.match(/```js\n([\s\S]+?)```/u)?.[1];
    assert.ok(example, "the Raw reader entry documents how to apply its fences");
    const readVisibleSegments = compileFunction(`return (async () => {${example}\nreturn visible;})()`,
      ["createRawVisibility", "options", "query", "owner", "clients", "segments"]);
    const fenced = { ...segment, get content() { assert.fail("the lineage fence must run before the content check"); } };
    assert.deepEqual(await readVisibleSegments(createRawVisibility, options, query, owner, clients, [fenced, allowed]),
      [allowed]);
  } finally {
    try {
      await query("ROLLBACK");
    } finally {
      await release();
    }
  }
});
