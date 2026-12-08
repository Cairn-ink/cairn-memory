import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { CoreError, placePendingCardsBatch } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { buildDocumentCard, documentCardVisible } from "../../core/src/routing/index.mjs";
import { contextCardVerdict } from "../../core/src/service/context-read-evidence.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import * as pg from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const raw = "The kiln contact is fixture@example.net.";
const masked = "The kiln contact is [REDACTED].";
const overflow = raw + Array.from({ length: 95 }, (_, i) => ` Order ${4100 + i} is $24.50.`).join("");
const unrelated = "Kiln shelves hold ten clay molds.";
const vector = Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0));
const guard = ({ id, contentHash }) => ({ cardId: id, contentHash });
const ref = ({ id }) => ({ type: "card", id, namespace: null });

async function fixture({ pool, source }, name) {
  const scope = { owner: name, namespace: null };
  const selection = { owner: name, namespaces: [null] };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [name]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [name]);
  let keyLoads = 0;
  let queries = 0;
  let keys = [];
  const options = { lineageSecret: randomUUID(), now: () => 1000,
    fingerprintKeys() { keyLoads++; return keys; } };
  const uow = pg.createPostgresUnitOfWork({
    async connect() {
      const connection = await source.connect();
      return { ...connection, query(...args) { queries++; return connection.query(...args); } };
    },
  });
  const documentCards = pg.createPostgresDocumentCardStore(options);
  const candidates = pg.createPostgresDocumentCardCandidates(options);
  const placement = pg.createPostgresTopicStore({ ...options, documentCards });
  const corrections = pg.createPostgresRawCorrectionStore(options);
  const suppressions = pg.createPostgresSuppressionStore({ ...options, allowNonNullNamespace: true });
  const { raw: archive } = pg.createPostgresRawPorts({ lineageSecret: options.lineageSecret, now: options.now });
  const memories = pg.createPostgresMemoryStore(options);
  const read = fn => uow.run(name, { readOnly: true }, fn);
  const write = fn => uow.run(name, { pauseLock: true }, fn);
  const offered = [];
  const failures = [];
  async function put(id, body, sourceMessage = null, sentences = []) {
    const card = { id, scope, origin: sourceMessage ? "router" : "manual", title: "Kiln notes", body,
      contentHash: "sha256:" + await sha256Hex(body), date: null, sourceMessage, sourceMemories: [],
      sentences, stale: [] };
    assert.equal((await write(tx => documentCards.put(tx, scope, card, { model: "fixture", vector }))).status, "inserted");
    return card;
  }
  async function router(body, rawBody, corrected) {
    const sourceMessage = { client: "mcp", sessionId: "thread", messageId: "turn" };
    const message = { id: "turn", role: "user", content: rawBody, occurredAtMs: 1 };
    await write(tx => archive.archive(tx, { scope, client: "mcp", sessionId: "thread", eventId: "turn",
      payloadDigest: "a".repeat(64) }, [message]));
    if (corrected) {
      const { root } = await read(tx => corrections.component(tx, scope, sourceMessage));
      const result = await write(tx => corrections.write(tx, scope, {
        groupId: randomUUID(), members: [{ ...root, expectedVersion: 0, step: {
          correctionId: randomUUID(), start: 0, end: rawBody.length, after: corrected,
          createdAtMs: 2, amends: null, state: "active",
        } }],
      }));
      assert.equal(result.status, "written");
    }
    const { card } = await buildDocumentCard(message, { scope, client: "mcp",
      canonicalSessionKey: JSON.stringify(["mcp", "thread"]) });
    return put(card.id, body, sourceMessage);
  }
  const address = (sessionId, messageId, client = "mcp") => ({ client, sessionId, messageId });
  /** Archive one Raw user turn and return the router card ID built for it. */
  async function archiveTurn(sessionId, messageId, content, client = "mcp") {
    const message = { id: messageId, role: "user", content, occurredAtMs: 1 };
    await write(tx => archive.archive(tx, { scope, client, sessionId, eventId: messageId, payloadDigest: "a".repeat(64) },
      [message]));
    const { card } = await buildDocumentCard(message, { scope, client,
      canonicalSessionKey: JSON.stringify([client, sessionId]) });
    return { cardId: card.id };
  }
  /** Record an explicit save at a non-MCP client address, so its physical Raw copy lives under MCP. */
  async function explicitSave({ client, sessionId }) {
    const text = "A saved shelf note.";
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id } = await write(tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1,
      source: { kind: "mcp", client: null, sessionId: null }, embedding: { model: "fixture", vector },
    }, [], 1));
    await pool.query("UPDATE memories SET source_client = $3, source_session_id = $4 WHERE user_id = $1 AND id = $2",
      [name, id, client, sessionId]);
  }
  async function fact(body, { key, keyId = key?.id, marked = true, namespace = null, tx } = {}) {
    const fact = { ...scope, namespace, kind: "text", origin: "edit", mode: "exact", actionId: "text-fact",
      text: { digests: [await coreDigest(body, key)], ...(keyId && { keyId }),
        ...(marked && { maskedSpans: 1 }) } };
    const incarnation = await sha256Hex(factIncarnationBody(fact));
    const save = tx => suppressions.writeFact(tx, fact, incarnation);
    return tx ? save(tx) : write(save);
  }
  async function round(override, { show = true, onClassify } = {}) {
    return placePendingCardsBatch({
      uow, scope, documentCards,
      fence: { async assertVisible(_tx, _scope, refs) { return show ? refs : []; } },
      placement: { ...placement, async markCardsFailed(tx, target, ids, code, ...rest) {
        failures.push({ ids: [...ids], code });
        return placement.markCardsFailed(tx, target, ids, code, ...rest);
      }, ...override },
      async classify({ cards }, _catalog, { validateFresh }) {
        offered.push(cards.map(({ cardId }) => cardId));
        await validateFresh();
        await onClassify?.();
        return { items: cards.map(({ cardId }) => ({ cardId, parentIds: [] })) };
      },
    });
  }
  const snapshot = async () => Object.fromEntries(await Promise.all([
    "document_cards", "card_placements", "card_topics", "topics", "core_memory_receipts",
  ].map(async table => [table, (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t
    WHERE user_id = $1 ORDER BY to_jsonb(t)::text`, [name])).rows.map(({ row }) => row)])));
  const pending = (limit = 5) => read(tx => placement.pendingCards(tx, scope, { limit }));
  async function assertHidden(card) {
    await read(async tx => {
      assert.equal(await documentCards.get(tx, scope, card.id), null);
      assert.deepEqual(await documentCards.list(tx, scope), []);
      assert.equal(await contextCardVerdict(documentCards, tx, { ...ref(card), scope }), null);
      assert.deepEqual((await candidates.lexical(tx, selection, "kiln", 5)).rows, []);
      assert.deepEqual((await candidates.vector(tx, selection, vector, "fixture", 5)).rows, []);
    });
  }
  const inputs = card => read(async tx => (await documentCards.visibilityInputs(tx, scope, [ref(card)]))[0]);
  return { scope, documentCards, placement, read, write, put, router, fact, round, snapshot, pending, assertHidden,
    address, archive: archiveTurn, explicitSave,
    inputs, offered, failures, setKeys: value => { keys = value; },
    counters: () => ({ queries, keyLoads }) };
}

test("Postgres card masking keeps transient cards pending", { ...migrationDbTest, timeout: 180_000 }, async t => {
  const db = await migrationDatabase(t);
  for (const kind of ["keyed", "keyless", "keyless cap", "key mismatch"]) {
    await t.test(kind, async () => {
      const f = await fixture(db, kind);
      const key = await userFingerprintKey(randomUUID(), f.scope.owner, coreFingerprintLabels);
      const card = await f.put("hidden", kind === "keyless cap" ? overflow : raw);
      if (kind === "keyed") f.setKeys([key]);
      await f.fact(kind === "keyless cap" ? "Unrelated [REDACTED] contact." : masked, {
        key: kind === "keyed" ? key : undefined, keyId: kind === "key mismatch" ? key.id : undefined,
      });
      const before = await f.snapshot();
      assert.deepEqual(await f.round(), { status: "idle" });
      assert.deepEqual([f.offered, f.failures], [[], []]);
      assert.deepEqual(await f.snapshot(), before);
      await f.assertHidden(card);
      const input = await f.inputs(card);
      const verdict = await documentCardVisible(input);
      assert.deepEqual([verdict.disposition, verdict.reason],
        [kind === "keyless cap" || kind === "key mismatch" ? "unavailable" : "masked-only", "text_withheld"]);
    });
  }

  for (const count of [5, 20]) {
    await t.test(`${count} masked cards cannot use the offer quota`, async () => {
      const f = await fixture(db, `starvation-${count}`);
      for (let i = 0; i < count; i++) await f.put(`hidden-${i}`, raw);
      const visible = await f.put("visible", unrelated);
      await f.fact(masked);
      const before = await f.snapshot();
      const result = await f.round();
      assert.deepEqual(result.placed, [{ cardId: visible.id, topicIds: [] }]);
      assert.deepEqual([f.offered, f.failures], [[[visible.id]], []]);
      const { card_placements, ...after } = await f.snapshot();
      const { card_placements: previous, ...untouched } = before;
      assert.deepEqual(previous, []);
      assert.deepEqual(after, untouched);
      assert.deepEqual(card_placements.map(({ card_id }) => card_id), [visible.id]);
    });
  }

  await t.test("original hides skip pending and explicit source failures keep their existing row", async () => {
    const f = await fixture(db, "original");
    const original = await f.put("original", raw);
    await f.fact(raw, { marked: false });
    await f.fact("An unrelated [REDACTED] address.");
    const before = await f.snapshot();
    assert.deepEqual(await f.pending(), []);
    assert.deepEqual(await f.round(), { status: "idle" });
    assert.deepEqual([f.offered, f.failures, await f.snapshot()], [[], [], before]);
    const verdict = await documentCardVisible(await f.inputs(original));
    assert.deepEqual([verdict.disposition, verdict.reason], ["original-hidden", "text_withheld"]);
    await f.write(tx => f.placement.markCardsFailed(tx, f.scope, [original.id], "source_excluded", [guard(original)]));
    const { card_placements, ...remaining } = await f.snapshot();
    assert.equal(card_placements.length, 1);
    const [failed] = card_placements;
    assert.deepEqual({ ...failed, placed_at: new Date(failed.placed_at).toISOString() }, {
      user_id: f.scope.owner, card_id: original.id, content_hash: original.contentHash, status: "failed",
      code: "source_excluded", attempts: 1, placed_at: "1970-01-01T00:00:01.000Z",
    });
    assert.deepEqual({ ...remaining, card_placements: [] }, before);
  });

  await t.test("the same unavailable card places when its key becomes readable", async () => {
    const f = await fixture(db, "restored");
    const key = await userFingerprintKey(randomUUID(), f.scope.owner, coreFingerprintLabels);
    const card = await f.put("restored", unrelated);
    await f.fact(masked, { keyId: key.id });
    assert.deepEqual(await f.pending(), []);
    assert.deepEqual(await f.round(), { status: "idle" });
    f.setKeys([key]);
    assert.deepEqual((await f.round()).placed, [{ cardId: card.id, topicIds: [] }]);
    assert.deepEqual(f.offered, [[card.id]]);
  });

  await t.test("a fact written at adapter apply leaves no placement or failure", async () => {
    const f = await fixture(db, "late-apply");
    const card = await f.put("late", raw);
    const before = await f.snapshot();
    const result = await f.round({
      async applyCardPlacement(tx, scope, basedOn, proposal) {
        await f.fact(masked, { tx });
        const { indexRevision } = await f.placement.catalog(tx, scope, { cursor: null, limit: 1 });
        const applied = await f.placement.applyCardPlacement(tx, scope, { ...basedOn, indexRevision }, proposal);
        assert.deepEqual(applied, { placed: [], createdTopics: [], skipped: [card.id] });
        return applied;
      },
    });
    assert.deepEqual(result, { status: "idle" });
    assert.deepEqual([f.offered, f.failures, await f.snapshot()], [[[card.id]], [], before]);
  });

  await t.test("a fact written at failure recording keeps the attempts unchanged", async () => {
    const f = await fixture(db, "late-failure");
    const card = await f.put("late", raw);
    const before = await f.snapshot();
    const attempts = [];
    const result = await f.round({
      async markCardsFailed(tx, scope, ids, code, guards) {
        attempts.push({ ids, code });
        await f.fact(masked, { tx });
        return f.placement.markCardsFailed(tx, scope, ids, code, guards);
      },
    }, { onClassify() { throw new CoreError("model_timeout"); } });
    assert.deepEqual(result, { status: "failed", error: { code: "model_timeout", retryable: false } });
    assert.deepEqual(attempts, [{ ids: [card.id], code: "model_timeout" }]);
    assert.deepEqual(await f.snapshot(), before);
  });

  for (const failure of ["throws", "moves the visibility stamp"]) {
    await t.test(`failure recording leaves the batch intact when judging ${failure}`, async () => {
      const f = await fixture(db, `judge-${failure}`);
      const cards = [await f.put("first", unrelated), await f.put("second", raw)];
      await f.fact(masked);
      const before = await f.snapshot();
      const placement = pg.createPostgresTopicStore({
        documentCards: { ...f.documentCards, async readFileableCards(query, owner, ...args) {
          if (failure === "throws") throw new Error("judgment interrupted");
          const result = await f.documentCards.readFileableCards(query, owner, ...args);
          await query("UPDATE core_owner_state SET fact_epoch = fact_epoch + 1 WHERE user_id = $1", [owner]);
          return result;
        } },
      });
      await f.write(tx => placement.markCardsFailed(tx, f.scope, cards.map(({ id }) => id), "model_timeout", cards.map(guard)));
      assert.deepEqual(await f.snapshot(), before);
    });
  }

  await t.test("unmarked scopes leave round query and signing counts unchanged", async t => {
    const f = await fixture(db, "unmarked");
    const card = await f.put("visible", raw);
    assert.equal(await f.read(tx => f.documentCards.hasMaskedCardFacts(tx, f.scope, [ref(card)])), false);
    const before = f.counters();
    const signs = t.mock.method(crypto.subtle, "sign").mock;
    const digests = t.mock.method(crypto.subtle, "digest").mock;
    assert.deepEqual((await f.round()).placed, [{ cardId: card.id, topicIds: [] }]);
    const after = f.counters();
    assert.equal(after.queries - before.queries, 44);
    assert.deepEqual([after.keyLoads - before.keyLoads, signs.callCount(), digests.callCount()], [0, 0, 0]);
  });

  await t.test("a named-scope marked fact leaves personal offers, rows and key loads unchanged", async () => {
    const f = await fixture(db, "scope");
    const card = await f.put("visible", raw);
    const deferWrite = { async applyCardPlacement() { return { placed: [], createdTopics: [], skipped: [card.id] }; } };
    assert.deepEqual(await f.round(deferWrite), { status: "idle" });
    const baseline = await f.snapshot();
    const before = f.counters();
    await f.fact(masked, { namespace: "team" });
    assert.equal(await f.read(tx => f.documentCards.hasMaskedCardFacts(tx, f.scope, [ref(card)])), false);
    assert.deepEqual(await f.round(deferWrite), { status: "idle" });
    assert.deepEqual(f.offered, [[card.id], [card.id]]);
    assert.deepEqual(await f.snapshot(), baseline);
    assert.equal(f.counters().keyLoads, before.keyLoads);
  });

  await t.test("an authored card with masked Raw sentence evidence stays out of context", async () => {
    const f = await fixture(db, "authored-source");
    const router = await f.router(unrelated, raw);
    const card = await f.put("authored", unrelated, null, [{ start: 0, end: 4, source: router.sourceMessage }]);
    await f.fact(masked);
    const before = await f.snapshot();
    await f.assertHidden(card);
    assert.deepEqual(await f.round(), { status: "idle" });
    assert.deepEqual([f.offered, f.failures, await f.snapshot()], [[], [], before]);
  });

  await t.test("a masked Raw sentence fact committed during classification leaves an authored card pending", async () => {
    const f = await fixture(db, "authored-late");
    await f.archive("thread", "turn", raw);
    const card = await f.put("authored-late", unrelated, null, [{ start: 0, end: 4, source: f.address("thread", "turn") }]);
    const before = await f.snapshot();
    const result = await f.round(undefined, { onClassify: () => f.fact(masked) });
    assert.deepEqual(result, { status: "idle" });
    assert.deepEqual([f.offered, f.failures], [[[card.id]], []]);
    assert.deepEqual(await f.snapshot(), before);
    assert.deepEqual(before.card_placements, []);
    const [input] = await f.read(tx => f.documentCards.visibilityInputs(tx, f.scope, [ref(card)], { requireRaw: false }));
    assert.ok(input);
    assert.equal(input.card.id, card.id);
    assert.equal(await input.sourceDisposition(), "masked-only");
    assert.deepEqual(await input.maskedTextKeys(), { fingerprintKey: null });
    assert.equal((await documentCardVisible(input)).disposition, "masked-only");
  });

  for (const [origin, verdict] of [
    ["router", "masked-only"], ["router", "unmarked"], ["router", "clear"],
    ["manual", "masked-only"], ["manual", "unavailable"], ["manual", "clear"], ["manual", "original-hidden"],
  ]) {
    await t.test(`${origin} failure recording with an unresolved binding and Raw check outcome ${verdict}`, async () => {
      const f = await fixture(db, `unresolved-binding-${origin}-${verdict}`);
      // The explicit-save address has its alternate copy but not the physical MCP row, so this binding is unresolved.
      const draft = { client: "codex", sessionId: "mcp-save:draft", messageId: "draft-turn" };
      await f.explicitSave(draft);
      await f.archive(draft.sessionId, draft.messageId, "Draft notes about the shelves.", draft.client);
      const primary = await f.archive("thread", "turn", verdict === "unavailable" ? overflow : raw);
      const turn = f.address("thread", "turn");
      const bindings = [{ start: 5, end: 12, source: draft }];
      if (origin === "manual") bindings.unshift({ start: 0, end: 4, source: turn });
      if (verdict === "original-hidden") {
        await f.archive("hidden-thread", "turn", "The controller is on the shelf.");
        bindings.push({ start: 13, end: 17, source: f.address("hidden-thread", "turn") });
        await f.fact("The controller is on the shelf.", { marked: false });
      }
      const card = await f.put(primary.cardId, unrelated, origin === "router" ? turn : null, bindings);
      if (verdict !== "unmarked") {
        await f.fact(verdict === "clear" || verdict === "unavailable" ? "Unrelated [REDACTED] contact." : masked);
      }
      // The port gives no evidence for an unresolved source, so core treats the card as hidden.
      assert.equal(await f.inputs(card), null);
      const before = await f.snapshot();
      assert.deepEqual(before.card_placements, []);
      await f.write(tx => f.placement.markCardsFailed(tx, f.scope, [card.id], "model_timeout", [guard(card)]));
      const after = await f.snapshot();
      if (verdict === "masked-only" || verdict === "unavailable") assert.deepEqual(after, before);
      // A clear queued check, unmarked scope, or definite original hide preserves the existing failure write.
      else assert.deepEqual(after.card_placements.map(({ card_id, status, code, attempts }) => ({ card_id, status, code, attempts })),
        [{ card_id: card.id, status: "failed", code: "model_timeout", attempts: 1 }]);
    });
  }

  for (const correction of [false, true]) {
    await t.test(`queued Raw checks run in the source disposition (${correction ? "correction" : "original"})`, async () => {
      const f = await fixture(db, `queued-raw-${correction}`);
      const card = correction ? await f.router(unrelated, unrelated, raw) : await f.router(unrelated, raw);
      await f.fact(masked);
      const before = await f.snapshot();
      const input = await f.inputs(card);
      assert.equal(input.sourceWithheld, false);
      assert.equal(typeof input.sourceDisposition, "function");
      assert.equal(await input.sourceDisposition(), "masked-only");
      const verdict = await documentCardVisible(input);
      assert.deepEqual([verdict.disposition, verdict.reason], ["masked-only", "source_withheld"]);
      await f.assertHidden(card);
      assert.deepEqual(await f.round(), { status: "idle" });
      assert.deepEqual([f.offered, f.failures, await f.snapshot()], [[], [], before]);
    });
  }
});
