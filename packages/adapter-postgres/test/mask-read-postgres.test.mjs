import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { test } from "node:test";
import { syntheticHooks } from "@cairn-ink/conformance/host-write-hooks";
import { capabilities } from "../../core/src/index.mjs";
import { coreDigest, coreFingerprintLabels, sha256Hex, userFingerprintKey } from "../../core/src/privacy/fingerprint.mjs";
import { buildDocumentCard } from "../../core/src/routing/index.mjs";
import { createMemoryService } from "../../core/src/service/index.mjs";
import { predecessorFact } from "../../core/src/service/writes.mjs";
import { factIncarnationBody } from "../../core/src/suppression-fact.mjs";
import {
  createPostgresCapturePorts, createPostgresDocumentCardCandidates, createPostgresDocumentCardStore,
  createPostgresHostWriteHookPort, createPostgresMemoryCandidates, createPostgresMemoryReads, createPostgresMemoryStore,
  createPostgresPauseStore, createPostgresRawCorrectionStore, createPostgresRawPorts, createPostgresRawReads,
  createPostgresSuppressionStore, createPostgresUnitOfWork, createRawVisibility, reconcilePostgresForgottenSources,
} from "../src/index.mjs";
import { migrationDatabase, migrationDbTest } from "./migration-database.mjs";

const original = "The kiln phone is [REDACTED].";
const maskedOnly = "The kiln phone is 202-555-0143.";
const unrelated = "The kiln contact uses the front desk.";
const client = "mcp";
const source = { kind: "mcp", client: null, sessionId: null };
const page = { cursor: null, limit: 30 };
const vector = Float32Array.from({ length: 1536 }, (_, i) => Number(i === 0));
const unrelatedVector = Float32Array.from({ length: 1536 }, (_, i) => Number(i === 1));

async function fixture({ pool, source: connection }, owner, active, retained) {
  const scope = { owner, namespace: null };
  const selection = { owner, namespaces: [null] };
  await pool.query("INSERT INTO users (id) VALUES ($1)", [owner]);
  await pool.query("INSERT INTO core_owner_state (user_id, legacy_facts_ready) VALUES ($1, true)", [owner]);
  const signerKeys = [active, retained].filter(Boolean);
  const fingerprintKeys = requested => requested === owner ? signerKeys : [];
  const options = { lineageSecret: randomUUID(), fingerprintKeys };
  const uow = createPostgresUnitOfWork(connection);
  const capture = createPostgresCapturePorts(options);
  const memories = createPostgresMemoryStore(options);
  const suppressions = createPostgresSuppressionStore(options);
  const rawCorrections = createPostgresRawCorrectionStore(options);
  const memoryReads = createPostgresMemoryReads(options);
  const documentCards = createPostgresDocumentCardStore(options);
  const candidates = createPostgresDocumentCardCandidates(options);
  const { raw: writeRaw } = createPostgresRawPorts({ ...options, purgeCards: documentCards.purgeCards,
    fingerprintKeys: owner => fingerprintKeys(owner).map(key => ({ key, pipeline: "core" })) });
  const raw = { ...writeRaw, ...createPostgresRawReads(options) };
  const hostWriteHookPort = createPostgresHostWriteHookPort({ context: new AsyncLocalStorage(), rawVisibility: options });
  const effects = {};
  let now = 10_000;
  const service = createMemoryService({
    storage: { name: "postgres", uow, capture, memories, suppressions, raw, rawCorrections, documentCards, hostWriteHookPort,
      ...memoryReads, ...createPostgresMemoryCandidates(options), pause: createPostgresPauseStore(),
      capabilities: capabilities({ rawArchive: true, rawCorrections: true, documentCards: true, hostWriteHooks: true,
        fingerprintKey: !!active, embeddingRequiredOnInsert: true }),
      keys: {
        userKey: async () => active ?? null,
        async retainedDigesters(requested) {
          if (!retained || requested !== owner) return [];
          return [{
            alg: "hmac", keyId: retained.id, label: "core",
            async mac(text) {
              const signature = await crypto.subtle.sign("HMAC", retained.signingKey, new TextEncoder().encode(text));
              return Buffer.from(signature).toString("hex");
            },
          }];
        },
      },
    },
    clock: { nowMs: () => ++now, monotonicMs: () => now, sha256Hex,
      hmacHex: (key, value) => createHmac("sha256", key).update(value).digest("hex") },
    gate: { assertOpen() {} },
    tokens: { countTokens: () => 1 },
    config: { explicitWindowFence: { enabled: false } },
    embedder: { model: "fixture", dimensions: vector.length, async embed(texts) { return texts.map(() => unrelatedVector); } },
    model: { model: "fixture", contextWindow: 4096, countTokens: () => 1, async call() { return { items: [] }; } },
    hostWriteHooks: syntheticHooks({
      async onCorrect(_tx, { affectedMessages }) { effects.correct = affectedMessages; },
      async onForget(_tx, { affectedMessages }) { effects.forget = affectedMessages; },
    }),
  });
  const write = run => uow.run(owner, { pauseLock: true }, run);
  const read = run => uow.run(owner, { readOnly: true }, run);
  const key = sessionId => ({ scope, client, sessionId, eventId: sessionId, payloadDigest: "a".repeat(64) });
  const session = sessionId => ({ client, sessionId });
  const message = (id, content) => ({ id, role: "user", content, occurredAtMs: 1 });
  const address = (sessionId, messageId = sessionId) => ({ ...session(sessionId), messageId });
  const archive = (sessionId, content, { ledger = false } = {}) => write(async tx => {
    const messages = [message(sessionId, content)];
    if (ledger) assert.deepEqual(await capture.admit(tx, key(sessionId), messages), { status: "admitted" });
    return raw.archive(tx, key(sessionId), messages);
  });
  const importRaw = (sessionId, content) => write(tx => raw.importArchive(tx, scope, session(sessionId),
    [message(sessionId, content)]));
  const ref = async sessionId => {
    const { rows: [row] } = await pool.query("SELECT id FROM raw_messages WHERE user_id = $1 AND session_id = $2",
      [owner, sessionId]);
    return { type: "raw", id: row.id, namespace: null };
  };
  const search = () => read(tx => raw.raw(tx, selection, "kiln", "search", page));
  const list = () => read(tx => raw.listRaw(tx, selection, page));
  const visible = refs => read(tx => memoryReads.fence.assertVisible(tx, selection, refs, "read"));
  const getCard = id => read(tx => documentCards.get(tx, scope, id));
  const lexical = () => read(tx => candidates.lexical(tx, selection, "fieldwork", 10));
  const card = async sessionId => {
    const { card } = await buildDocumentCard(message(sessionId, "Fieldwork notes for the workshop."), {
      scope, client, canonicalSessionKey: JSON.stringify([client, sessionId]),
    });
    assert.ok(card);
    const { id, title, body, date } = card;
    const contentHash = "sha256:" + await sha256Hex(body);
    assert.deepEqual(await write(tx => documentCards.put(tx, scope, {
      id, scope, origin: "router", sourceMessage: address(sessionId), title, body, contentHash, date,
      sourceMemories: [], sentences: [], stale: [],
    }, { model: "fixture", vector })), { status: "inserted" });
    return id;
  };
  async function forgetText(text) {
    const textHash = "sha256:" + (await coreDigest(text)).value;
    const { id } = await write(tx => memories.insert(tx, scope, {
      text, textHash, kind: "fact", origin: "explicit", confidence: 1, source, embedding: { model: "fixture", vector },
    }, [], 1));
    assert.equal((await service.forget(scope, id, source)).status, "forgotten");
  }
  async function history(sessionId, first) {
    const base = "The kiln number is listed on the label.";
    assert.deepEqual(await archive(sessionId, base), { archived: 1 });
    const { root } = await read(tx => rawCorrections.component(tx, scope, address(sessionId)));
    let amends = null;
    for (const [expectedVersion, after] of [first, unrelated].entries()) {
      const correctionId = randomUUID();
      const result = await write(tx => rawCorrections.write(tx, scope, {
        groupId: randomUUID(), members: [{ ...root, expectedVersion, step: {
          correctionId, start: 0, end: base.length, after, createdAtMs: expectedVersion + 2, amends, state: "active",
        } }],
      }));
      assert.equal(result.status, "written");
      amends = correctionId;
    }
  }
  const snapshot = async sessionId => Object.fromEntries(await Promise.all([
    ["core_forgotten_sources", "session_id"],
    ["raw_messages", "session_id"],
    ["capture_events", "session_id"],
    ["document_cards", "source_session_id"],
  ].map(async ([table, address]) => [table, (await pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t
    WHERE user_id = $1 AND ${address} = $2 ORDER BY to_jsonb(t)::text`, [owner, sessionId])).rows])));
  // Read factories built from a shared options object that also carries the write-only opt-out.
  const forwarded = () => {
    const shared = { ...options, maskedSpellings: false };
    return { raw: createPostgresRawReads(shared), memoryReads: createPostgresMemoryReads(shared),
      visibility: createRawVisibility(shared) };
  };
  return { scope, raw, service, fence: memoryReads.fence, hostWriteHookPort, effects, write, read, key, session, address, message, archive, importRaw,
    ref, search, list, visible, getCard, lexical, card, forgetText, history, snapshot, suppressions, forwarded,
    documentCards, capture, rawCorrections };
}

test("Postgres hides masked-only Raw and card sources, and a correct through them returns not_found and leaves the row unchanged", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const db = await migrationDatabase(t);
  const keysByOwner = new Map();
  for (const mode of ["keyed", "keyless", "mixed keys"]) {
    await t.test(mode, async t => {
      const active = mode === "keyless" ? null : await userFingerprintKey(randomUUID(), mode, coreFingerprintLabels);
      const retained = mode === "mixed keys" ? await userFingerprintKey(randomUUID(), mode, coreFingerprintLabels) : null;
      keysByOwner.set(mode, [active, retained].filter(Boolean));
      const f = await fixture(db, mode, active, retained);
      assert.deepEqual(await f.archive("masked", maskedOnly, { ledger: true }), { archived: 1 });
      assert.deepEqual(await f.archive("original", original, { ledger: true }), { archived: 1 });
      const target = await f.ref("masked");
      const control = await f.ref("original");
      const cardId = await f.card("masked");
      assert.ok(await f.getCard(cardId));
      assert.deepEqual((await f.lexical()).rows.map(row => row.ref.id), [cardId]);
      assert.deepEqual(await f.visible([target, control]), [target, control]);
      await f.history("masked-history", maskedOnly);
      const [beforeApplied] = await f.service.readRawApplied(f.scope, { refs: [f.address("masked-history")] });
      assert.deepEqual([beforeApplied.status, beforeApplied.version, beforeApplied.text], ["visible", 2, unrelated]);
      const before = await f.snapshot("masked");
      assert.deepEqual(before.core_forgotten_sources, []);
      assert.equal(before.raw_messages[0].row.content, maskedOnly);
      assert.equal(before.capture_events.length, 1);
      assert.equal(before.document_cards.length, 1);

      if (retained) {
        const text = "Dispatch scheduling number [REDACTED].";
        const { fact, incarnation } = await predecessorFact(f.scope, {
          id: "retained", revision: 1, createdAtMs: 1, text, textHash: "sha256:" + (await coreDigest(text)).value,
        }, retained, { sha256Hex }, "forget");
        await f.write(tx => f.suppressions.writeFact(tx, fact, incarnation));
      }
      await f.forgetText(original);
      const stored = (await f.read(tx => f.suppressions.snapshot(tx, f.scope, {}))).passages;
      assert.deepEqual(new Set(stored.map(({ fact }) => fact.text.keyId)), new Set(
        retained ? [active.id, retained.id] : [active?.id ?? null]));
      assert.ok(stored.every(({ fact }) => fact.text.maskedSpans === 1));

      await t.test("search, list and the Raw evidence fence", async () => {
        assert.deepEqual((await f.search()).segments, []);
        assert.deepEqual((await f.list()).items.map(row => row.messageId), []);
        assert.deepEqual(await f.visible([target, control]), []);
        assert.deepEqual(await f.read(tx => f.fence.readVisibleRaw(tx, { ...f.scope, namespaces: [null] }, [target])), []);
      });
      await t.test("a forwarded opt-out or deferral queue does not reach the public read factories", async () => {
        const forwarded = f.forwarded();
        const selection = { owner: f.scope.owner, namespaces: [null] };
        assert.deepEqual((await f.read(tx => forwarded.raw.raw(tx, selection, "kiln", "search", page))).segments, []);
        const listed = (await f.read(tx => forwarded.raw.listRaw(tx, selection, page))).items.map(row => row.messageId);
        assert.deepEqual(listed, (await f.list()).items.map(row => row.messageId));
        assert.ok(!listed.includes("masked"));
        assert.deepEqual(await f.read(tx => forwarded.memoryReads.fence.assertVisible(tx, selection, [target], "read")), []);
        assert.deepEqual(await f.read(tx => forwarded.memoryReads.fence.readVisibleRaw(tx, selection, [target])), []);
        const { rows: [row] } = await db.pool.query(`SELECT id, client, session_id, message_id, role, content
          FROM raw_messages WHERE user_id = $1 AND session_id = 'masked'`, [f.scope.owner]);
        const segment = { ref: { type: "raw", id: row.id, namespace: null }, client: row.client, sessionId: row.session_id,
          messageId: row.message_id, role: row.role, content: row.content, occurredAtMs: 1, score: 0 };
        const visibility = await forwarded.visibility(db.pool.query.bind(db.pool), f.scope.owner, null);
        assert.deepEqual(await visibility.visibleBatch([segment]), []);
        assert.equal(await visibility.visible(segment), false);
        const queued = [];
        assert.deepEqual(await visibility.visibleBatch([segment], { queueMaskCheck: check => queued.push(check) }), []);
        assert.equal(await visibility.visible(segment, { queueMaskCheck: check => queued.push(check) }), false);
      });
      await t.test("card get and lexical candidates withhold the Raw source", async () => {
        assert.deepEqual(await f.getCard(cardId), null);
        assert.deepEqual((await f.lexical()).rows, []);
      });
      await t.test("a masked-only intermediate correction hides the whole applied history", async () => {
        const count = async session => (await f.service.countRawCorrections(f.scope, {
          sessions: [f.session(session)],
        }))[0].corrections;
        const [hidden] = await f.service.readRawApplied(f.scope, { refs: [f.address("masked-history")] });
        assert.deepEqual(hidden, { status: "not_found" });
        assert.equal(await count("masked-history"), 0);
        assert.deepEqual((await f.service.exportRawCorrections(f.scope, page)).items, []);
        assert.deepEqual((await f.search()).segments, []);

        await f.history("clean-history", "The kiln contact is at the side entrance.");
        const [clean] = await f.service.readRawApplied(f.scope, { refs: [f.address("clean-history")] });
        assert.deepEqual([clean.status, clean.version, clean.text], ["visible", 2, unrelated]);
        assert.equal(await count("clean-history"), 1);
        assert.deepEqual((await f.service.exportRawCorrections(f.scope, page)).items.map(row => row.raw.sessionId),
          ["clean-history", "clean-history"]);
        assert.deepEqual((await f.search()).segments.map(row => row.messageId), ["clean-history"]);
      });
      await t.test("forget, archive, import, reconciliation and purge preserve full masked-only rows", async () => {
        assert.deepEqual(await f.snapshot("masked"), before);
        const exact = await f.snapshot("original");
        assert.equal(exact.core_forgotten_sources.length, 1);
        assert.deepEqual(exact.raw_messages, []);
        assert.equal(exact.capture_events[0].row.raw_request.messages[0].content, "");
        assert.deepEqual(await f.archive("masked", maskedOnly), { archived: 0 });
        assert.deepEqual(await f.importRaw("masked", maskedOnly), { archived: 0, existing: 1, withheld: 0 });
        assert.deepEqual(await f.write(tx => f.raw.recordForgottenImportSources(tx, f.scope, f.session("masked"),
          [f.message("masked", maskedOnly)], { forgotten: [0] })), { denied: 0 });
        assert.deepEqual(await f.snapshot("masked"), before);
        assert.deepEqual(await f.archive("later-archive", maskedOnly), { archived: 1 });
        assert.deepEqual(await f.importRaw("later-import", maskedOnly), { archived: 1, existing: 0, withheld: 0 });
        for (const sessionId of ["later-archive", "later-import"]) {
          const current = await f.snapshot(sessionId);
          assert.equal(current.raw_messages[0].row.content, maskedOnly);
          assert.deepEqual(current.core_forgotten_sources, []);
        }
        for (const dryRun of [true, false]) {
          const counts = await reconcilePostgresForgottenSources(db.source, {
            dryRun, fingerprintKeys: owner => keysByOwner.get(owner) ?? [],
          });
          assert.equal(counts.denialsAdded, 0);
          assert.deepEqual(await f.snapshot("masked"), before);
        }
        assert.deepEqual(await f.write(tx => f.raw.purgeWithheld(tx, f.scope, stored)), { rawDeleted: 0, ledgerBlanked: 0 });
        assert.deepEqual(await f.snapshot("masked"), before);
      });
      await t.test("capture source and save, correct and forget receipts keep their original checks", async () => {
        const messages = [f.message("masked", maskedOnly)];
        const sources = [{ ...f.address("masked"), role: "user", occurredAtMs: 1, position: 0 }];
        assert.deepEqual(await f.write(tx => f.hostWriteHookPort.captureSources(tx, f.key("masked"), sources, messages)), sources);
        for (const [op, note] of [["correct", "A copper lantern stands on the shelf."], ["forget", "The back door needs a new hinge."]]) {
          assert.deepEqual(await f.archive(op, maskedOnly), { archived: 1 });
          assert.deepEqual(await f.visible([await f.ref(op)]), []);
          const receipt = { ...f.session(op), eventId: op, role: "user", occurredAtMs: 1 };
          const saved = await f.service.save(f.scope, note, source, "fact", { receipt });
          assert.equal(saved.status, "suppressed");
          const { rows } = await db.pool.query(`SELECT m.id, m.revision, m.text FROM memories m
            JOIN core_memory_receipts r ON (r.user_id, r.memory_id) = (m.user_id, m.id)
            WHERE m.user_id = $1 AND r.session_id = $2 AND r.message_id = $2`, [mode, op]);
          assert.equal(rows.length, 1);
          const [{ id, revision, text }] = rows;
          assert.equal(text, note);
          for (const marker of [id, note, maskedOnly]) assert.ok(!JSON.stringify(saved).includes(marker));
          const result = op === "forget" ? await f.service.forget(f.scope, id, source) :
            await f.service.correct(f.scope, id, revision, "The lantern moved to the hallway.", source);
          assert.equal(result.status, op === "forget" ? "forgotten" : "not_found");
          if (op === "correct") {
            const { rows: [corrected] } = await db.pool.query("SELECT text, revision FROM memories WHERE user_id = $1 AND id = $2", [mode, id]);
            assert.equal(corrected.text, note);
            assert.equal(corrected.revision, revision);
            for (const marker of [id, note, "The lantern moved to the hallway.", maskedOnly]) assert.ok(!JSON.stringify(result).includes(marker));
            assert.equal(f.effects[op], undefined);
          } else assert.deepEqual(f.effects[op].map(({ client, sessionId, messageId }) => ({ client, sessionId, messageId })),
            [f.address(op)]);
        }
      });
      await t.test("a failure specific to the masked reader still hides the Raw row", async t => {
        const method = active ? "sign" : "digest";
        const compare = crypto.subtle[method].bind(crypto.subtle);
        let failures = 0;
        t.mock.method(crypto.subtle, method, (...args) => {
          if (new TextDecoder().decode(args.at(-1)) === original.toLowerCase()) {
            failures++;
            throw new Error("fixture masked fingerprint failure");
          }
          return compare(...args);
        });
        assert.deepEqual(await f.visible([target]), []);
        assert.ok(failures > 0);
      });
    });
  }
});

test("Postgres hides masked-only amendment and correction text on delivery", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const db = await migrationDatabase(t);
  const body = "Studio notes for the week.";
  const clearQuote = "The kiln shelves were cleaned.";
  for (const mode of ["keyed", "keyless"]) {
    await t.test(mode, async t => {
      const owner = "stored-text-" + mode;
      const active = mode === "keyless" ? null : await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
      const f = await fixture(db, owner, active, null);
      const cardId = "amended-card";
      const contentHash = "sha256:" + await sha256Hex(body);
      assert.deepEqual(await f.write(tx => f.documentCards.put(tx, f.scope, { id: cardId, scope: f.scope, origin: "manual",
        title: "Studio", body, contentHash, date: null, sourceMessage: null,
        sourceMemories: [], sentences: [], stale: [] }, { model: "fixture", vector })), { status: "inserted" });
      // Sources: no Raw at all, an admitted capture copy without Raw, an unrelated Raw turn, and a clear control.
      assert.deepEqual(await f.write(tx => f.capture.admit(tx, f.key("amend-ledger"),
        [f.message("amend-ledger", maskedOnly)])), { status: "admitted" });
      assert.deepEqual(await f.archive("amend-unrelated", unrelated), { archived: 1 });
      const amendments = [["amend-missing", maskedOnly], ["amend-ledger", maskedOnly], ["amend-unrelated", maskedOnly],
        ["amend-control", clearQuote]];
      for (const [sessionId, quote] of amendments) {
        const result = await f.write(tx => f.documentCards.amend(tx, f.scope, cardId, { amendmentId: sessionId,
          date: "2026-01-02", sourceMessage: f.address(sessionId), sentence: `Updated: ${quote}`, quote }));
        assert.deepEqual(result, { status: "inserted" });
      }
      const delivered = async () => {
        const got = await f.read(tx => f.documentCards.get(tx, f.scope, cardId));
        const listed = (await f.read(tx => f.documentCards.list(tx, f.scope))).find(card => card.id === cardId);
        return [got?.amendments.map(({ amendmentId }) => amendmentId), listed?.amendments.map(({ amendmentId }) => amendmentId)];
      };
      const all = amendments.map(([id]) => id);
      assert.deepEqual(await delivered(), [all, all]);

      // A partial correction whose standalone replacement matches only after masking.
      const base = "Entry: old";
      assert.deepEqual(await f.archive("partial-history", base), { archived: 1 });
      const { root } = await f.read(tx => f.rawCorrections.component(tx, f.scope, f.address("partial-history")));
      assert.equal((await f.write(tx => f.rawCorrections.write(tx, f.scope, { groupId: randomUUID(), members: [{
        ...root, expectedVersion: 0, step: { correctionId: randomUUID(), start: 7, end: 10, after: maskedOnly,
          createdAtMs: 2, amends: null, state: "active" },
      }] }))).status, "written");
      const [applied] = await f.service.readRawApplied(f.scope, { refs: [f.address("partial-history")] });
      assert.deepEqual([applied.status, applied.text, applied.corrections.map(({ after }) => after)],
        ["visible", "Entry: " + maskedOnly, [maskedOnly]]);
      const exported = async () => (await f.service.exportRawCorrections(f.scope, page)).items.map(row => row.after);
      assert.deepEqual(await exported(), [maskedOnly]);

      const rows = async () => Object.fromEntries(await Promise.all([
        ["core_document_card_amendments", "card_id"], ["core_raw_corrections", "user_id"], ["capture_events", "user_id"],
      ].map(async ([table, column]) => [table, (await db.pool.query(`SELECT to_jsonb(t) AS row FROM ${table} t
        WHERE user_id = $1 AND ${column} IS NOT NULL ORDER BY to_jsonb(t)::text`, [owner])).rows])));
      const before = await rows();
      await f.forgetText(original);
      // Nothing is purged or blanked for a masked-only match (R2); reads hide it instead.
      assert.deepEqual(await rows(), before);

      await t.test("card get and list omit amendments whose stored text matches only after masking", async () => {
        assert.deepEqual(await delivered(), [["amend-control"], ["amend-control"]]);
      });
      await t.test("applied, count and export reads hide a masked-only standalone correction", async () => {
        assert.deepEqual(await f.service.readRawApplied(f.scope, { refs: [f.address("partial-history")] }),
          [{ status: "not_found" }]);
        assert.deepEqual(await exported(), []);
        assert.equal((await f.service.countRawCorrections(f.scope, { sessions: [f.session("partial-history")] }))[0]
          .corrections, 0);
      });
    });
  }
});

test("Postgres checks original correction slices before delivering applied history", {
  ...migrationDbTest, timeout: 120_000,
}, async t => {
  const db = await migrationDatabase(t);
  for (const mode of ["keyed exact fact", "keyed service forget", "keyless"]) {
    await t.test(mode, async t => {
      const owner = "correction-slice-" + mode;
      const active = mode === "keyless" ? null : await userFingerprintKey(randomUUID(), owner, coreFingerprintLabels);
      const f = await fixture(db, owner, active, null);
      const sessions = ["hidden-slice", "clear-slice"];
      const slices = [maskedOnly, unrelated];
      const replacement = "The kiln phone is private.";
      for (const [index, session] of sessions.entries()) {
        const content = "Entry: " + slices[index];
        assert.deepEqual(await f.archive(session, content), { archived: 1 });
        const { root } = await f.read(tx => f.rawCorrections.component(tx, f.scope, f.address(session)));
        assert.equal((await f.write(tx => f.rawCorrections.write(tx, f.scope, { groupId: randomUUID(), members: [{
          ...root, expectedVersion: 0, step: { correctionId: randomUUID(), start: 7, end: content.length,
            after: replacement, createdAtMs: 2, amends: null, state: "active" },
        }] }))).status, "written");
      }
      const applied = () => f.service.readRawApplied(f.scope, { refs: sessions.map(id => f.address(id)) });
      const count = async () => (await f.service.countRawCorrections(f.scope, { sessions: sessions.map(f.session) }))
        .map(row => row.corrections);
      const exported = async () => (await f.service.exportRawCorrections(f.scope, page)).items
        .map(row => [row.raw.sessionId, row.original, row.after]).sort(([a], [b]) => a.localeCompare(b, "en"));
      const expectedExport = [["clear-slice", unrelated, replacement], ["hidden-slice", maskedOnly, replacement]];
      const before = await applied();
      for (const [index, row] of before.entries()) {
        assert.equal(row.status, "visible");
        assert.equal(row.text, "Entry: " + replacement);
        assert.deepEqual(row.corrections.map(step => [step.original, step.after]), [[slices[index], replacement]]);
      }
      assert.deepEqual(await count(), [1, 1]);
      assert.deepEqual(await exported(), expectedExport);
      if (mode === "keyed exact fact") {
        // A keyed service forget also has passage evidence that hides the whole Raw turn.
        // Isolate the standalone masked match with a marked exact fact carrying only the keyed digest.
        const fact = { ...f.scope, actionId: "slice-forget", origin: "forget", kind: "text", mode: "exact",
          text: { digests: [await coreDigest(original, active)], maskedSpans: 1 } };
        await f.write(async tx => f.suppressions.writeFact(tx, fact, await sha256Hex(factIncarnationBody(fact))));
      } else {
        await f.forgetText(original);
      }
      const visibleSessions = mode === "keyed service forget" ? ["clear-slice"] : ["clear-slice", "hidden-slice"];
      assert.deepEqual((await f.list()).items.map(row => row.sessionId).sort(), visibleSessions);

      await t.test("applied hides the masked-only slice", async () => {
        assert.deepEqual(await applied(), [{ status: "not_found" }, before[1]]);
      });
      await t.test("count excludes the masked-only slice", async () => {
        assert.deepEqual(await count(), [0, 1]);
      });
      await t.test("export hides the masked-only slice", async () => {
        assert.deepEqual(await exported(), [expectedExport[0]]);
      });
    });
  }
});
