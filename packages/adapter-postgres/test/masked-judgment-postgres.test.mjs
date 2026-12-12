import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  coreDigest, coreFingerprintLabels, hostedV1Digest, sha256Hex, userFingerprintKey,
} from "../../core/src/privacy/fingerprint.mjs";
import { legacyPassageMatcher } from "../../core/src/privacy/legacy-passages.mjs";
import { KEYLESS_MASK_WORK_UNITS, maskedComparisonTexts } from "../../core/src/privacy/text.mjs";
import { createTextWithholding } from "../../core/src/privacy/withholds.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { FACT_ORIGINS, factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import * as postgres from "../src/index.mjs";
import { createMaskedRawRead } from "../src/masked-judgment.mjs";
import { createRawFactVerdict } from "../src/raw-visibility.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const phone = "202-555-0143";
const masked = "[REDACTED]";
const contact = (desk, value) => `The ${desk} phone is ${value}.`;

async function fixture(t) {
  const { pool, source } = await migrationDatabase(t);
  const uow = postgres.createPostgresUnitOfWork(source);
  const suppressions = postgres.createPostgresSuppressionStore({ allowNonNullNamespace: true });
  async function scope(owner, namespace = null) {
    await pool.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING", [owner]);
    return { owner, namespace };
  }
  const write = async (fact, incarnation = undefined) => {
    incarnation ??= await sha256Hex(factIncarnationBody(fact));
    return uow.run(fact.owner, {}, tx => suppressions.writeFact(tx, fact, incarnation));
  };
  const key = owner => userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
  const prepare = async (owners, { fingerprintKeys, surface = "card", query = pool.query.bind(pool) } = {}) => {
    const judgment = postgres.createMaskedTextJudgment({ fingerprintKeys });
    return judgment.prepare(query, owners, { surface });
  };
  async function predecessor(scope, text, key) {
    return predecessorFact(scope, {
      id: randomUUID(), revision: 1, createdAtMs: 1, text, textHash: "sha256:" + (await coreDigest(text)).value,
    }, key, { sha256Hex }, "forget");
  }
  const snapshot = async () => Object.fromEntries(await Promise.all([
    "core_suppression_facts", "core_forgotten_sources", "raw_messages", "document_cards",
  ].map(async table => [table, (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows])));
  return { pool, source, scope, write, key, prepare, predecessor, snapshot };
}

async function ownerCases(t, f) {
  const a = await f.scope("a");
  const b = await f.scope("b");
  const team = await f.scope(a.owner, "team");
  await f.pool.query(`INSERT INTO raw_messages (id, user_id, client, session_id, message_id, role, content)
    VALUES ('raw', $1, 'fixture', 'thread', 'raw', 'user', 'A painting hangs near the stairs.')`, [a.owner]);
  await f.pool.query(`INSERT INTO core_forgotten_sources (user_id, client, session_id, message_id)
    VALUES ($1, 'fixture', 'thread', 'denied')`, [a.owner]);
  const cards = postgres.createPostgresDocumentCardStore();
  const write = postgres.createPostgresUnitOfWork(f.source);
  assert.deepEqual(await write.run(a.owner, { pauseLock: true }, tx => cards.put(tx, a, {
    id: "card", scope: a, origin: "manual", title: "Workshop", body: "A green wall.",
    contentHash: "sha256:" + "b".repeat(64), date: null, sourceMessage: null,
    sourceMemories: [], sentences: [], stale: [],
  })), { status: "inserted" });
  const aKey = await f.key(a.owner);
  const retired = await f.key(a.owner);
  const aText = contact("kiln", phone);
  const shipping = value => `Dispatch supervisors should call ${value} when a shipment arrives.`;
  const studio = value => `A number for the ceramics studio, ${value}, goes on the mailbox.`;
  const teamText = value => `Send emergency updates to ${value} before the evening shift.`;
  const bText = shipping(phone), retiredText = studio(phone);
  const aStored = contact("kiln", masked);
  const keyRequests = [];
  const fingerprintKeys = owner => {
    keyRequests.push(owner);
    return owner === a.owner ? [aKey, retired] : [];
  };
  await t.test("one owner query with no marked rows performs no signing or fingerprint work", async t => {
    const before = await f.predecessor(a, "The shelves are plain.", aKey);
    await f.write(before.fact, before.incarnation);
    const digest = t.mock.method(crypto.subtle, "digest");
    const sign = t.mock.method(crypto.subtle, "sign");
    let queries = 0;
    const { judge } = await f.prepare([a.owner, b.owner, a.owner], { fingerprintKeys, async query(sql, values) {
      queries++;
      assert.deepEqual(values, [[a.owner, b.owner]]);
      assert.doesNotMatch(sql, /legacy_facts_ready|\bUNION\b/u);
      return f.pool.query(sql, values);
    } });
    assert.deepEqual(await judge([aText]), "clear");
    assert.deepEqual(await judge([aText]), "clear");
    assert.equal(queries, 1);
    assert.deepEqual(keyRequests, []);
    assert.equal(digest.mock.callCount(), 0);
    assert.equal(sign.mock.callCount(), 0);
  });
  for (const [scope, text, key] of [
    [a, aStored, aKey], [a, studio(masked), retired], [team, teamText(masked), aKey],
  ]) {
    const { fact, incarnation } = await f.predecessor(scope, text, key);
    assert.equal(fact.text.maskedSpans, 1);
    await f.write(fact, incarnation);
  }
  await t.test("deduplicated owners match independently with both active and retained keys", async () => {
    const before = await f.snapshot();
    for (const owners of [[a.owner], [b.owner, a.owner], [a.owner, a.owner]]) {
      keyRequests.length = 0;
      const { judge } = await f.prepare(owners, { fingerprintKeys });
      assert.deepEqual(await judge([aText]), "masked");
      assert.deepEqual(await judge([retiredText]), "masked");
      assert.deepEqual(await judge([aStored]), "clear");
      assert.deepEqual(await judge([teamText(phone)]), "clear");
      assert.deepEqual(keyRequests, [a.owner]);
    }
    assert.deepEqual(await (await f.prepare([b.owner], { fingerprintKeys })).judge([aText]), "clear");
    assert.deepEqual(await f.snapshot(), before);
  });

  await t.test("a retained key gives a masked hit and a clear miss on both surfaces", async () => {
    const owner = await f.scope("rotation");
    const active = await f.key(owner.owner);
    const retained = await f.key(owner.owner);
    const { fact, incarnation } = await f.predecessor(owner, studio(masked), retained);
    await f.write(fact, incarnation);
    for (const surface of ["card", "raw"]) {
      const { judge } = await f.prepare([owner.owner], { surface, fingerprintKeys: () => [active, retained] });
      assert.equal(await judge([retiredText]), "masked");
      assert.equal(await judge(["Several clay molds are in the kiln."]), "clear");
    }
  });

  const { fact, incarnation } = await f.predecessor(b, shipping(masked), null);
  await f.write(fact, incarnation);
  const before = await f.snapshot();
  await t.test("a keyless owner's match dominates an unavailable owner and the work cap hides", async () => {
    const overCap = "Order update for the courier. " + Array.from({ length: 90 }, (_, index) =>
      `Order ${4100 + index} is $24.50.`).join(" ");
    assert.equal(maskedComparisonTexts(overCap, undefined, KEYLESS_MASK_WORK_UNITS), null);
    const aOnly = await f.prepare([a.owner], { fingerprintKeys });
    const bOnly = await f.prepare([b.owner], { fingerprintKeys });
    assert.deepEqual(await aOnly.judge([bText]), "clear");
    assert.deepEqual(await bOnly.judge([aText]), "clear");
    assert.deepEqual(await bOnly.judge([bText]), "masked");
    assert.deepEqual(await bOnly.judge([overCap]), "unavailable");
    assert.deepEqual(await (await f.prepare([a.owner, b.owner])).judge([bText]), "masked");
  });
  await t.test("missing keys, signing exceptions, and failed queries fail closed", async () => {
    assert.deepEqual(await (await f.prepare([a.owner], { fingerprintKeys: () => [] })).judge([aText]), "unavailable");
    const invalidKey = { id: aKey.id, signingKey: null };
    assert.deepEqual(await (await f.prepare([a.owner], { fingerprintKeys: () => [invalidKey, retired] })).judge([aText]),
      "unavailable");
    const failed = await f.prepare([a.owner, b.owner], { query() { throw new Error("query failed"); } });
    assert.deepEqual(await failed.judge([aText]), "unavailable");
    assert.deepEqual(await failed.judge([bText]), "unavailable");
    assert.deepEqual(await failed.judge([]), "unavailable");
  });
  assert.deepEqual(await f.snapshot(), before);

  await t.test("a new preparation sees mask fields added to the same forget incarnation", async () => {
    const scope = await f.scope("retry");
    const { fact: marked, incarnation } = await f.predecessor(scope, aStored, null);
    const { maskedSpans, bracketGrams, exactAnchors, ...unmarkedText } = marked.text;
    assert.equal(maskedSpans, 1);
    const first = await f.write({ ...marked, text: unmarkedText }, incarnation);
    const prior = await f.prepare([scope.owner]);
    assert.deepEqual(await prior.judge([aText]), "clear");
    assert.deepEqual(await f.write(marked, incarnation), { ...first, created: false });
    const current = await f.prepare([scope.owner]);
    assert.deepEqual(await current.judge([aText]), "masked");
    assert.deepEqual(await prior.judge([aText]), "clear");
  });
}

async function originCases(t, f) {
  const tail = " The handbook stays by the window.".repeat(18);
  const originalRun = `Opening. ${contact("kiln", masked)}${tail} Closing.`;
  const maskedRun = `Opening. ${contact("kiln", phone)}${tail} Closing.`;
  const wholeOriginal = contact("shipping", masked);
  const wholeMasked = contact("shipping", phone);
  for (const origin of FACT_ORIGINS) {
    await t.test(origin, async () => {
      const scope = await f.scope(origin);
      const make = async (digest, actionId) => ({
        ...scope, actionId, origin, kind: "text", mode: "exact", text: { digests: [await digest], maskedSpans: 1 },
      });
      const whole = await make(coreDigest(wholeOriginal), "whole");
      const run = { ...await make(hostedV1Digest(contact("kiln", masked) + tail), "passage"), mode: "full" };
      const stored = [{ fact: whole, ...await f.write(whole) }, { fact: run, ...await f.write(run) }];
      const originalRaw = createRawFactVerdict(scope, stored, {});
      const verdict = content => originalRaw({ client: "fixture", sessionId: "thread", messageId: "turn",
        occurredAtMs: null, content });
      assert.equal(await verdict(wholeOriginal), "withheld");
      assert.equal(await verdict(wholeMasked), "visible");
      const originalRawPassage = await verdict(originalRun);
      assert.equal(originalRawPassage, origin === "forget" ? "withheld" : "visible");
      assert.equal(await verdict(maskedRun), "visible");
      const originalCardPassage = legacyPassageMatcher(scope, [run])(originalRun);
      assert.equal(originalCardPassage, true);
      const originalCard = await createTextWithholding(scope, [whole, run], async () => ({ fingerprintKey: null }), true);
      assert.equal(await originalCard([wholeOriginal]), true);
      assert.equal(await originalCard([wholeMasked]), false);
      for (const surface of ["raw", "card"]) {
        const { judge } = await f.prepare([scope.owner], { surface });
        assert.deepEqual(await judge([wholeMasked]), "masked");
        assert.deepEqual(await judge([wholeOriginal]), "clear");
        assert.deepEqual(await judge([maskedRun]), (surface === "raw" ? originalRawPassage === "withheld" : originalCardPassage)
          ? "masked" : "clear");
      }

      const shingleScope = await f.scope(origin + "-shingle");
      const fingerprintKey = await f.key(shingleScope.owner);
      const shingleOriginal = contact("kiln", masked);
      const shingleMasked = contact("kiln", phone);
      const { fact } = await f.predecessor(shingleScope, shingleOriginal, fingerprintKey);
      assert.ok(fact.text.shingles.length);
      const { preimageByteLengths, ...evidence } = fact.text;
      const shingle = { ...fact, origin, text: { ...evidence, digests: [await coreDigest("An unrelated fixture.")] } };
      const fingerprintKeys = () => [fingerprintKey];
      const originalShingle = createRawFactVerdict(shingleScope, [{ fact: shingle, ...await f.write(shingle) }],
        { fingerprintKeys });
      const segment = { client: "fixture", sessionId: "thread", messageId: "turn", occurredAtMs: null };
      assert.equal(await originalShingle({ ...segment, content: shingleOriginal }), "withheld");
      assert.equal(await originalShingle({ ...segment, content: shingleMasked }), "visible");
      const originalCardShingle = await createTextWithholding(shingleScope, [shingle], async () => ({ fingerprintKey }), true);
      assert.equal(await originalCardShingle([shingleOriginal]), true);
      assert.equal(await originalCardShingle([shingleMasked]), false);
      for (const surface of ["raw", "card"]) {
        const { judge } = await f.prepare([shingleScope.owner], { surface, fingerprintKeys });
        assert.deepEqual(await judge([shingleMasked]), "masked");
      }
    });
  }
}

async function keyRingCases(t, f) {
  const segment = { client: "fixture", sessionId: "thread", messageId: "turn", occurredAtMs: null };
  async function exactFact(scope, digests, origin = "forget") {
    const fact = { ...scope, kind: "text", origin, mode: "exact", actionId: randomUUID(),
      text: { digests, maskedSpans: 1 } };
    return { fact, ...await f.write(fact) };
  }
  async function rawVerdict(scope, stored, keys, content) {
    const verdict = createRawFactVerdict(scope, stored, { fingerprintKeys: () => keys,
      maskedRead: createMaskedRawRead(scope, stored) });
    return verdict({ ...segment, content });
  }

  await t.test("a retained-key digest alias without a top-level key ID is masked on both lanes", async () => {
    const scope = await f.scope("digest-alias");
    const active = await f.key(scope.owner);
    const retained = await f.key(scope.owner);
    const stored = [await exactFact(scope, [
      await coreDigest("An unrelated kiln spelling."), await coreDigest(contact("kiln", masked), retained),
    ])];
    assert.equal(stored[0].fact.text.keyId, undefined);
    const keys = [active, retained];
    for (const surface of ["raw", "card"]) {
      const { judge } = await f.prepare([scope.owner], { surface, fingerprintKeys: () => keys });
      assert.equal(await judge([contact("kiln", phone)]), "masked", surface);
      assert.equal(await judge(["Several clay molds are in the kiln."]), "clear", surface);
    }
    assert.equal(await rawVerdict(scope, stored, keys, contact("kiln", phone)), "withheld");
    assert.equal(await rawVerdict(scope, stored, keys, "Several clay molds are in the kiln."), "visible");
  });

  await t.test("the keyless work cap applies only when the owner has no readable key", async () => {
    const scope = await f.scope("keyed-cap");
    const key = await f.key(scope.owner);
    // An edit fact keeps the original forget sentence cap out of this comparison.
    const stored = [await exactFact(scope, [await coreDigest("Unrelated [REDACTED] contact.")], "edit")];
    const overCap = "Order update for the courier. " + Array.from({ length: 90 }, (_, index) =>
      `Order ${4100 + index} is $24.50.`).join(" ");
    assert.equal(maskedComparisonTexts(overCap, undefined, KEYLESS_MASK_WORK_UNITS), null);
    for (const surface of ["raw", "card"]) {
      const keyed = await f.prepare([scope.owner], { surface, fingerprintKeys: () => [key] });
      assert.equal(await keyed.judge([overCap]), "clear", surface);
      const keyless = await f.prepare([scope.owner], { surface, fingerprintKeys: () => [] });
      assert.equal(await keyless.judge([overCap]), "unavailable", surface);
    }
    assert.equal(await rawVerdict(scope, stored, [key], overCap), "visible");
    assert.equal(await rawVerdict(scope, stored, [], overCap), "unavailable");
  });
}

test("Postgres masked text judgment", { ...migrationDbTest, timeout: 120_000 }, async t => {
  const f = await fixture(t);
  await t.test("prepared judgments isolate personal owners, keys, and storage", t => ownerCases(t, f));
  await t.test("whole-text and SHA lanes preserve each surface's original origin set", t => originCases(t, f));
  await t.test("both masked lanes use the owner's active key and retained digesters", t => keyRingCases(t, f));
});
