import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";
import { absent, openService } from "../../core/test/helpers/masked-dependents.mjs";
import { corpus } from "../../core/test/helpers/masked-card-corpus.mjs";
import { createPostgresDocumentCardCandidates } from "../src/index.mjs";

for (const early of [true, false]) test("only visible cards need embeddings, early mask " + early, migrationDbTest, async t => {
  const { storage, scope, options } = await fixture(t, "cards");
  const { selection, read, ids, vector } = await corpus({ storage, scope }, { early, omit: true });
  const candidates = createPostgresDocumentCardCandidates({ ...options, sessionKey: options.hashSessionKey });
  const result = await read(tx => candidates.vector(tx, selection, vector, "fixture", 10));
  absent(result, ids.slice(0, 2), "vector");
  assert.deepEqual(result.rows.map(row => row.ref.id).sort(), ids.slice(2).sort());
  assert.deepEqual(result.coverage, { eligible: 2, embedded: 2, complete: true });
  const service = openService({ ...storage, documentCardCandidates: candidates,
    capabilities: { ...storage.capabilities, documentCardSearch: true } }, undefined,
    { async embedQuery() { return { model: "fixture", vector }; } });
  const found = await service.find(scope, "ornithology", { kinds: ["memory", "card"] });
  absent(found, ids.slice(0, 2), "semantic find");
  for (const id of ids.slice(2)) assert.ok(JSON.stringify(found, (_, value) => typeof value === "bigint" ? String(value) : value).includes(id));
});
