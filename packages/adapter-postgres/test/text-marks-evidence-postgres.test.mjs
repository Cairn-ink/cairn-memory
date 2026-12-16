import assert from "node:assert/strict";
import { randomUUID, webcrypto } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { factIncarnationBody } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import {
  createPostgresMemoryReads, createPostgresMemoryStore, createPostgresSuppressionStore, createPostgresUnitOfWork,
} from "../src/index.mjs";
import { readCandidate } from "../src/memory-rows.mjs";
import { readVisibility, rowFactCandidate, textMarkFallback } from "../src/memory-visibility.mjs";
import { encodeTextMarks, setUnicodeIdentityForTest, unicodeIdentity } from "../src/text-marks.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const owner = "fixture-owner";
const scope = { owner, namespace: null };
const exact = digest => ({ ...scope, kind: "text", mode: "exact", origin: "forget",
  actionId: "fixture", text: { digests: [digest] } });

async function fixture(t, options) {
  const { pool, source } = await migrationDatabase(t);
  const query = pool.query.bind(pool);
  await query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await query("INSERT INTO core_owner_state (user_id, legacy_facts_ready, legacy_writes_reconciled) VALUES ($1,true,true)", [owner]);
  const key = await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const uow = createPostgresUnitOfWork(source);
  const store = createPostgresMemoryStore(options);
  const { recent } = createPostgresMemoryReads(options);
  const suppressions = createPostgresSuppressionStore(options);
  async function write(text, previous) {
    // Neither the unrelated original hash nor the keyed digest can match an exact SHA forget.
    const content = { text, textHash: "sha256:" + (await coreDigest(randomUUID())).value,
      digests: [await coreDigest(text, key)], kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null },
      embedding: { model: "test", vector: [0, 1, ...Array(1534).fill(0)] } };
    return uow.run(owner, { pauseLock: true }, tx => previous
      ? store.replaceContent(tx, scope, previous.id, previous.revision, content, null, 2)
      : store.insert(tx, scope, content, [], 1));
  }
  async function forget(text) {
    const fact = exact(await coreDigest(text));
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    await uow.run(owner, { pauseLock: true }, tx => suppressions.writeFact(tx, fact, incarnation));
  }
  const page = () => uow.run(owner, { readOnly: true }, tx =>
    recent.recent(tx, { owner, namespaces: [null] }, { cursor: null, limit: 10 }));
  return { query, write, forget, page };
}

for (const mutation of ["Object.assign", "text only"]) {
  test("TM-07 fresh visibility hides a reused recent result after " + mutation, migrationDbTest, async t => {
    const { query, write, forget, page } = await fixture(t, { textMarks: true });
    const first = await write("Kiln location A");
    const second = await write("Kiln location B");
    await forget("Unrelated rule");
    const fallback = t.mock.method(textMarkFallback, "allDigests");
    const { items } = await page();
    const a = items.find(row => row.id === first.id);
    const b = items.find(row => row.id === second.id);
    assert.deepEqual([a.revision, b.revision], [1, 1]);
    assert.equal(fallback.mock.callCount(), 0);
    await forget(b.text);
    const visibility = await readVisibility(query, owner);
    if (mutation === "Object.assign") Object.assign(a, b);
    else a.text = b.text;
    const checked = await visibility.check([a, b, structuredClone(a)].map(memory => ({ memory, digests: null })));
    assert.deepEqual(checked.map(row => row.hidden), [true, true, true]);
    assert.equal(fallback.mock.callCount(), 2);
  });
}

function compact(text, marks) {
  return readCandidate({ id: "a", core_namespace: null, revision: 1, text, core_text_marks: marks }, owner);
}

test("TM-07 compact evidence requires the projected id, revision and exact spelling", async t => {
  const text = "Kiln";
  const marks = JSON.parse(await encodeTextMarks(text, 1));
  const facts = [{ fact: exact(await coreDigest(text)) }];
  const fallback = t.mock.method(textMarkFallback, "allDigests");
  for (const change of [{}, { id: "b" }, { revision: 2 }, { text: "Ｋiln" }]) {
    // Even a mark matching the new revision cannot validate a different projection.
    const entry = compact(text, { ...marks, revision: change.revision ?? 1 });
    Object.assign(entry.memory, change);
    fallback.mock.resetCalls();
    await rowFactCandidate(entry, facts);
    assert.equal(fallback.mock.callCount(), Object.keys(change).length ? 1 : 0, JSON.stringify(change));
  }
});

async function expectedIdentity() {
  let scalars = "";
  let count = 0;
  for (const [start, end] of [[0, 0xd7ff], [0xe000, 0x3ffff]]) {
    for (let n = start; n <= end; ++n) {
      const scalar = String.fromCodePoint(n);
      if (/\p{Assigned}/u.test(scalar)) {
        scalars += scalar;
        count++;
      }
    }
  }
  const bytes = Buffer.from([scalars.normalize("NFKC"), scalars.toLowerCase()].join("\0"), "utf8");
  const digest = await webcrypto.subtle.digest("SHA-256", bytes);
  return "cp:" + count + ":" + Buffer.from(digest).toString("hex").slice(0, 16);
}

test("TM-08 identity matches an independent scan of the runtime's assigned scalars", async () => {
  assert.equal(await unicodeIdentity(), await expectedIdentity());
});

test("TM-08 a throwing identity is attempted once across reads and writes", async t => {
  const marks = JSON.parse(await encodeTextMarks("Other text", 1));
  const entry = compact("Kiln", marks);
  const digest = await coreDigest("Kiln");
  const compute = t.mock.fn(() => { throw new Error("unavailable"); });
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(compute);
  for (let i = 0; i < 2; i++) {
    const candidate = await rowFactCandidate(entry, [{ fact: exact(digest) }]);
    assert.equal(candidate.digests[0].value, digest.value);
    assert.equal(await encodeTextMarks("Kiln", 1), null);
  }
  assert.equal(compute.mock.callCount(), 1);
});

test("TM-08 a pending identity permits only fallback or a validated mark", async t => {
  const marks = JSON.parse(await encodeTextMarks("Kiln", 1));
  const digest = await coreDigest("Kiln");
  const gate = Promise.withResolvers();
  const compute = t.mock.fn(() => gate.promise);
  const fallback = t.mock.method(textMarkFallback, "allDigests");
  t.after(() => setUnicodeIdentityForTest());
  setUnicodeIdentityForTest(compute);
  const pending = unicodeIdentity();
  let settled = false;
  const read = rowFactCandidate(compact("Kiln", marks), [{ fact: exact(digest) }]).then(candidate => {
    settled = true;
    return candidate;
  });
  await setImmediate();
  const early = settled;
  const calls = fallback.mock.callCount();
  gate.resolve(marks.versions.unicode);
  await pending;
  assert.equal((await read).digests[0].value, digest.value);
  assert.equal(compute.mock.callCount(), 1);
  if (early) assert.equal(calls, 1);
  assert.equal(fallback.mock.callCount(), calls);
});

for (const options of [{}, { textMarks: false }]) {
  test("TM-08 disabled identity stays idle with textMarks=" + options.textMarks, migrationDbTest, async t => {
    const { write, forget, page } = await fixture(t, options);
    const compute = t.mock.fn(async () => "unexpected");
    t.after(() => setUnicodeIdentityForTest());
    setUnicodeIdentityForTest(compute);
    const row = await write("Kiln");
    await write("Changed kiln", row);
    assert.equal(compute.mock.callCount(), 0, "writes");
    await forget("Unrelated rule");
    assert.equal((await page()).items.length, 1);
    assert.equal(compute.mock.callCount(), 0, "reads");
  });
}
