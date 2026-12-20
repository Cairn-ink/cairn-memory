import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  CoreError, coreDigest, coreFingerprintLabels, factBody, hostedV1Digest, legacyExactMac, userFingerprintKey,
} from "../../core/src/index.mjs";
import { importRawMethod } from "../../core/src/service/import.mjs";
import { createPostgresRawPorts, createPostgresSuppressionStore, createPostgresUnitOfWork, factSlot, query } from "../src/index.mjs";
import { CHECK_LINEAGE, LEGACY_EVENTS } from "../src/raw-lineage-query.mjs";
import { denyWithheldRawText } from "../src/raw-purge.mjs";
import { createRawFactVerdict } from "../src/raw-visibility.mjs";
import { LOCAL_LOCK_TIMEOUT, LOCAL_STATEMENT_TIMEOUT } from "../src/statement-batches.mjs";

const scope = { owner: "fixture-owner", namespace: null };
const session = { client: "capture", sessionId: "session" };
const address = { ...session, messageId: "target" };
const sentence = "Keep the door shut!";
const turn = { ...address, id: "row", content: sentence, occurredAtMs: 10 };

async function keyedFact(origin = "forget", content = sentence) {
  const key = await userFingerprintKey(randomUUID(), scope.owner, coreFingerprintLabels);
  const fact = { ...scope, actionId: "fixture", kind: "text", origin, mode: "exact", text: { digests: [{
    alg: "hmac", pipeline: "core", redactionVersion: 1, keyId: key.id,
    value: await legacyExactMac(content, key, coreFingerprintLabels),
  }] } };
  return { fact, key };
}

function rawTextQueries({ archived, outbox }) {
  const writes = [];
  async function query(sql, values) {
    if (sql.startsWith("SELECT id, octet_length(content)")) {
      return { rows: archived && values[1] === null ? [{ id: archived.id, payload_bytes: archived.content.length }] : [] };
    }
    if (sql.includes("FROM (SELECT r.user_id, r.id, r.content,")) return { rows: [{ ...archived, steps: [], applied: null }] };
    if (sql.startsWith("SELECT client, session_id, event_id,")) {
      return { rows: outbox && values[1] === null ? [outbox] : [] };
    }
    if (sql.startsWith("SELECT e.client, e.session_id, e.event_id,")) return { rows: [structuredClone(outbox)] };
    if (sql.startsWith('SELECT p.client, p."sessionId"')) return { rows: JSON.parse(values[1]) };
    if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
      assert.deepEqual(values, [scope.owner, JSON.stringify([address]), null]);
      writes.push("deny");
      return { rows: [{}] };
    }
    if (sql.startsWith("DELETE FROM raw_messages")) {
      writes.push("delete");
      return { rows: [{ id: archived.id, ...address }] };
    }
    if (sql.startsWith("WITH corrections AS")) return { rows: [{ corrections: 0, applied: 0 }] };
    if (sql.startsWith("UPDATE capture_events SET raw_request")) {
      assert.deepEqual(JSON.parse(values[3]).messages, [{ id: address.messageId, content: "" }]);
      writes.push("blank");
      return { rows: [] };
    }
    if (sql.startsWith("WITH removed AS")) return { rows: [{ changed: false }] };
    if (sql.startsWith("SELECT DISTINCT") && sql.includes("source_session_id")) return { rows: [] };
    throw new Error(`Unexpected Raw text SQL: ${sql}`);
  }
  return { query, writes };
}

function stubUnitOfWork(dispatch, checkPauseLock = () => ({ rows: [{ held: true }] })) {
  const outcomes = [];
  const uow = createPostgresUnitOfWork({
    async connect() {
      return {
        async query(sql, values) {
          if (sql === "COMMIT" || sql === "ROLLBACK") {
            outcomes.push(sql);
            return { command: sql, rows: [] };
          }
          if (["BEGIN", LOCAL_LOCK_TIMEOUT, LOCAL_STATEMENT_TIMEOUT, "DISCARD ALL"].includes(sql) ||
              sql.startsWith("SELECT pg_advisory_xact_lock")) return { command: sql, rows: [] };
          if (sql.includes("FROM pg_catalog.pg_locks")) return checkPauseLock();
          return dispatch(sql, values);
        },
        async release() {},
      };
    },
  });
  return { uow, outcomes };
}

for (const archived of [true, false]) {
  test(`legacy exact HMAC purge records its denial before ${archived ? "deleting Raw" : "blanking the outbox"}`, async () => {
    const outbox = archived ? undefined : { client: session.client, session_id: session.sessionId, event_id: "event",
      payload_bytes: sentence.length, raw_request: { messages: [{ id: address.messageId, content: sentence }] } };
    for (const origin of ["edit", "forget"]) {
      const { fact, key } = await keyedFact(origin);
      const verdict = createRawFactVerdict(scope, [{ fact }], { fingerprintKeys: () => [key] });
      assert.equal(await verdict(turn), "visible");
      const { query, writes } = rawTextQueries({ archived: archived ? turn : undefined, outbox });
      const { uow, outcomes } = stubUnitOfWork((sql, values) => sql.startsWith("INSERT INTO core_owner_state")
        ? { rows: [{ index_revision: "1" }] } : query(sql, values));
      const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID(), fingerprintKeys: () => [{ key, pipeline: "core" }] });
      const other = { ...fact, origin: origin === "edit" ? "forget" : "edit",
        text: { digests: [{ ...fact.text.digests[0], value: await legacyExactMac("An unrelated turn.", key, coreFingerprintLabels) }] } };
      assert.deepEqual(await uow.run(scope.owner, { pauseLock: true },
        tx => raw.purgeWithheld(tx, scope, [{ fact }, { fact: other }])),
      { rawDeleted: Number(archived), ledgerBlanked: Number(!archived) });
      assert.deepEqual(outcomes, ["COMMIT"]);
      const mutation = archived ? "delete" : "blank";
      assert.deepEqual(writes, origin === "forget" ? ["deny", mutation] : [mutation]);
    }
  });
}

for (const related of [true, false]) {
  test(`over-cap Raw is denied with ${related ? "a related" : "an unrelated"} HMAC-only forget fact`, async () => {
    const { fact, key } = await keyedFact();
    fact.text.digests = [await coreDigest(related ? sentence : "An unrelated turn.", key)];
    const keys = { fingerprintKeys: () => [key] };
    const content = `${"Go. ".repeat(1999)}${sentence} Go.`;
    const archived = { ...turn, content };
    const verdict = createRawFactVerdict(scope, [{ fact }], keys);
    assert.equal(await verdict(turn), related ? "withheld" : "visible");
    assert.equal(await verdict({ ...archived, content: "Go. ".repeat(2000).trimEnd() }), "visible");
    const { query, writes } = rawTextQueries({ archived });
    assert.equal(await denyWithheldRawText(query, scope, [{ fact }], keys), 1);
    assert.equal(await verdict(archived), "unavailable");
    assert.deepEqual(writes, ["deny"]);
  });
}

function factRow(fact, epoch) {
  const { kind, origin, actionId } = fact;
  return { fact_id: `fact-${epoch}`, kind, origin, action_id: actionId, mode: fact.mode ?? null,
    body: JSON.parse(factBody(fact)), slot: factSlot(fact), epoch: String(epoch), created_at_us: "0", incarnation: "0".repeat(64) };
}

function windowRows(count) {
  return Array.from({ length: count }, (_, index) => factRow({
    ...scope, actionId: "fixture", kind: "window", origin: "forget", client: session.client,
    window: { startMs: index + 100, endMs: index + 101 },
  }, index + 2));
}

test("logical snapshot refusal leaves the open Postgres transaction usable", async () => {
  const suppressions = createPostgresSuppressionStore();
  const { uow, outcomes } = stubUnitOfWork((sql, values) => {
    if (sql.startsWith("WITH owner_state AS")) return { rows: [] };
    if (sql.startsWith("WITH hits AS")) return { rows: values[3] ? windowRows(525) : [] };
    throw new Error(`Unexpected snapshot SQL: ${sql}`);
  });
  await uow.run(scope.owner, { pauseLock: true }, async tx => {
    await assert.rejects(suppressions.snapshot(tx, scope, { ...session, occurredAtMs: Array(500).fill(10) }),
      { code: "ineligible" });
    assert.deepEqual(await suppressions.snapshot(tx, scope, {}), { blockedSession: false, blockedMessages: [], passages: [] });
  });
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("deny-only Postgres import validates the batch and defers to an archived row", async () => {
  const fact = { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest(sentence)] } };
  const archived = { ...turn, messageId: "control", content: "An ordinary turn." };
  const writes = [];
  const { uow } = stubUnitOfWork((sql, values) => {
    if (sql.startsWith("WITH owner_state AS")) return { rows: [factRow(fact, 1)] };
    if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [archived] };
    if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
      const addresses = JSON.parse(values[1]);
      writes.push({ addresses, namespace: values[2] });
      return { rows: addresses };
    }
    if (sql.startsWith("INSERT INTO core_owner_state")) return { rows: [{ index_revision: String(writes.length) }] };
    throw new Error(`Unexpected deny-only SQL: ${sql}`);
  });
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
  const control = { id: archived.messageId, role: "user", content: sentence, occurredAtMs: 10 };
  const target = { ...control, id: address.messageId };
  const deny = (scope, batch, options) => uow.run(scope.owner, { pauseLock: true },
    tx => raw.recordForgottenImportSources(tx, scope, session, batch, options));
  for (const options of [undefined, {}, { forgotten: [0, 0] }, { forgotten: [2] }, { forgotten: [0], withheld: [0] }]) {
    await assert.rejects(deny(scope, [control, target], options), { code: "invalid_input" });
  }
  await assert.rejects(deny(scope, [control, { ...target, role: "system" }], { forgotten: [0] }), { code: "invalid_input" });
  assert.deepEqual(writes, []);

  assert.deepEqual(await deny(scope, [control, target, target], { forgotten: [0] }), { denied: 1 });
  assert.deepEqual(writes, [{ addresses: [address], namespace: null }]);

  const namespace = "fixture-project";
  assert.deepEqual(await deny({ ...scope, namespace }, [control], { forgotten: [0] }), { denied: 1 });
  assert.deepEqual(writes[1], { addresses: [{ ...address, messageId: archived.messageId }], namespace: JSON.stringify(namespace) });
});

for (const [reason, windows, count, sessionId, legacy] of [
  ["comparison limit", 525, 500, session.sessionId],
  ["fact count limit", 4097, 1, session.sessionId],
  ["legacy fact count limit", 4097, 1, session.sessionId, true],
  ["session identifier limit", 0, 1, "s".repeat(513)],
]) {
  test(`service import commits only denials after the Postgres snapshot refuses at the ${reason}`, async () => {
    const textRow = factRow({ ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest(sentence)] } }, 1);
    const legacyRows = legacy ? Array.from({ length: windows }, (_, index) => ({
      legacy: true, fact_id: `legacy-${index}`, created_at_us: "0",
      body: { kind: "window", origin: "forget", client: session.client, start_ms: index + 100, end_ms: index + 101 },
    })) : [];
    for (const forgotten of [true, false]) {
      const denials = [];
      let indexWrites = 0;
      const { uow, outcomes } = stubUnitOfWork((sql, values) => {
        if (sql.startsWith("WITH owner_state AS")) {
          if (!values[2]) return { rows: [textRow] };
          return { rows: values[1] ? [] : legacyRows };
        }
        if (sql.startsWith("WITH hits AS")) {
          assert.equal(values[4], true);
          return { rows: [...values[3] && !legacy ? windowRows(windows) : [], textRow] };
        }
        if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
        if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
          denials.push(...JSON.parse(values[1]));
          return { rows: [{}] };
        }
        if (sql.startsWith("INSERT INTO core_owner_state")) {
          return { rows: [{ index_revision: String(++indexWrites) }] };
        }
        throw new Error(`Unexpected import SQL: ${sql}`);
      });
      const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
      const importRaw = importRawMethod({ storage: { capabilities: { rawArchive: true }, uow, raw,
        pause: { get: async () => ({ paused: false, generation: 0 }) }, suppressions: createPostgresSuppressionStore() } });
      const messages = Array.from({ length: count }, (_, i) => ({
        id: i === 0 ? address.messageId : `ordinary-${i}`, role: "user", occurredAtMs: 10,
        content: i === 0 && forgotten ? `Before. ${sentence} After.` : "An ordinary turn.",
      }));
      await assert.rejects(importRaw(scope, [{ ...session, sessionId, messages }]), { code: "ineligible", message: "ineligible" });
      assert.deepEqual(outcomes, ["COMMIT"]);
      assert.deepEqual(denials, forgotten ? [{ ...address, sessionId }] : []);
      assert.equal(indexWrites, Number(forgotten));
    }
  });
}

for (const legacy of [false, true]) {
  test(`service import commits a forget denial when both Postgres snapshots exceed the ${legacy ? "legacy" : "core"} text fact cap`, async () => {
    const editText = "The hinges were replaced.";
    const editDigest = await hostedV1Digest(editText);
    const textRow = factRow({ ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest(sentence)] } }, 4098);
    const editRows = Array.from({ length: 4097 }, (_, index) => {
      const value = index === 0 ? editDigest.value : createHash("sha256").update(`Unrelated text ${index}`).digest("hex");
      if (legacy) return { legacy: true, fact_id: `legacy-${index}`, created_at_us: "0",
        body: { kind: "text", origin: "edit", text_hash: value, redaction_version: editDigest.redactionVersion } };
      return factRow({ ...scope, actionId: "fixture", kind: "text", origin: "edit", mode: "exact",
        text: { digests: [{ ...editDigest, value }] } }, index + 1);
    });
    const snapshots = [];
    const denials = [];
    let indexWrites = 0;
    const { uow, outcomes } = stubUnitOfWork((sql, values) => {
      if (sql.startsWith("WITH owner_state AS")) {
        if (values[2]) {
          if (legacy) snapshots.push(values[1]);
          return { rows: legacy ? editRows : [] };
        }
        assert.deepEqual(values.slice(1, 4), [true, false, null]);
        return { rows: [...editRows, textRow] };
      }
      if (sql.startsWith("WITH hits AS")) {
        snapshots.push(!values[3]);
        assert.equal(values[4], true);
        assert.ok(!legacy);
        return { rows: editRows };
      }
      if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
      if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
        const addresses = JSON.parse(values[1]);
        denials.push(...addresses);
        return { rows: addresses };
      }
      if (sql.startsWith("INSERT INTO core_owner_state")) {
        return { rows: [{ index_revision: String(++indexWrites) }] };
      }
      throw new Error(`Unexpected import SQL: ${sql}`);
    });
    const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
    const importRaw = importRawMethod({ storage: { capabilities: { rawArchive: true }, uow, raw,
      pause: { get: async () => ({ paused: false, generation: 0 }) }, suppressions: createPostgresSuppressionStore() } });
    const messages = [
      { id: address.messageId, role: "user", occurredAtMs: 10, content: `Before. ${sentence} After.` },
      { id: "control", role: "user", occurredAtMs: 10, content: editText },
    ];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
    assert.deepEqual(snapshots, [false, true]);
    assert.deepEqual(outcomes, ["COMMIT"]);
    assert.deepEqual(denials, [address]);
    assert.equal(indexWrites, 1);
  });
}

for (const [reason, namespace, allowNonNullNamespace, denied] of [
  ["personal-only snapshot rejects a project", "fixture-project", false, false],
  ["personal-only snapshot admits the personal scope", null, false, true],
  ["project-enabled snapshot admits a project", "fixture-project", true, true],
  ["malformed text-only snapshot evidence", null, false, false],
]) {
  test(`refused Postgres import denial respects ${reason}`, async () => {
    const selection = { ...scope, namespace };
    const textRow = factRow({ ...selection, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest(sentence)] } }, 1);
    const writes = [];
    const { uow, outcomes } = stubUnitOfWork((sql, values) => {
      if (sql.startsWith("WITH owner_state AS")) return { rows: values[2] ? [] : [textRow] };
      if (sql.startsWith("WITH hits AS")) {
        assert.equal(values[1], namespace);
        return { rows: denied ? Array(4097).fill(textRow) : [{ ...textRow, body: null }] };
      }
      if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
      if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
        writes.push([values[2], ...JSON.parse(values[1])]);
        return { rows: [{}] };
      }
      if (sql.startsWith("INSERT INTO core_owner_state")) return { rows: [{ index_revision: "1" }] };
      throw new Error(`Unexpected import SQL: ${sql}`);
    });
    const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
    const importRaw = importRawMethod({ storage: { capabilities: { rawArchive: true }, uow, raw,
      pause: { get: async () => ({ paused: false, generation: 0 }) },
      suppressions: createPostgresSuppressionStore({ allowNonNullNamespace }) } });
    const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: sentence }];
    await assert.rejects(importRaw(selection, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
    assert.deepEqual(outcomes, ["COMMIT"]);
    assert.deepEqual(writes, denied ? [[namespace === null ? null : JSON.stringify(namespace), address]] : []);
  });
}

test("Postgres denial-side SQL failure rolls back with the original import refusal", async () => {
  const textRow = factRow({ ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest(sentence)] } }, 1);
  let inserted = false;
  let indexAttempted = false;
  const { uow, outcomes } = stubUnitOfWork((sql, values) => {
    if (sql.startsWith("WITH owner_state AS")) return { rows: values[2] ? [] : [textRow] };
    if (sql.startsWith("WITH hits AS")) return { rows: Array(4097).fill(textRow) };
    if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
    if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
      assert.deepEqual(JSON.parse(values[1]), [address]);
      inserted = true;
      return { rows: [{}] };
    }
    if (sql.startsWith("INSERT INTO core_owner_state")) {
      assert.ok(inserted);
      indexAttempted = true;
      throw { code: "08000" };
    }
    assert.equal(sql, "SELECT fixture_failure()");
    throw { code: "08000" };
  });
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
  const importRaw = importRawMethod({ storage: { capabilities: { rawArchive: true }, uow, raw,
    pause: { get: async () => ({ paused: false, generation: 0 }) }, suppressions: createPostgresSuppressionStore() } });
  const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: sentence }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.ok(indexAttempted);
  assert.deepEqual(outcomes, ["ROLLBACK"]);

  await assert.rejects(uow.run(scope.owner, { pauseLock: true }, async tx => {
    await assert.rejects(query(tx, "SELECT fixture_failure()"), { code: "storage_error" });
    // The ordinary statement failure still takes precedence over a callback rejection.
    await createPostgresSuppressionStore().snapshot(tx, { ...scope, namespace: "fixture-project" }, {});
  }), { code: "storage_error" });
  assert.deepEqual(outcomes, ["ROLLBACK", "ROLLBACK"]);
});

test("deny-only Postgres Raw import validates originals as positional data", async () => {
  const { uow } = stubUnitOfWork(sql => {
    assert.ok(sql.startsWith("WITH owner_state AS"));
    return { rows: [] };
  });
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID() });
  const messages = [{ id: address.messageId, role: "user", content: "Prepared text.", occurredAtMs: 10 }];
  const deny = options => uow.run(scope.owner, { pauseLock: true },
    tx => raw.recordForgottenImportSources(tx, scope, session, messages, options));
  assert.deepEqual(await deny({ forgotten: [], originals: ["Original text."] }), { denied: 0 });
  for (const options of [
    { forgotten: [], originals: [] },
    { forgotten: [], originals: [10] },
    { forgotten: [], originals: ["Original text."], unknown: true },
    { forgotten: [], get originals() { assert.fail("Read an accessor"); } },
    Object.assign(Object.create({ originals: ["Original text."] }), { forgotten: [] }),
  ]) {
    await assert.rejects(deny(options), { code: "invalid_input" });
  }
});

async function refusedTextImport({ fingerprintKeys, checkPauseLock } = {}) {
  const fact = { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest(sentence)] } };
  const textRow = factRow(fact, 1);
  const snapshotAttempts = [];
  const denials = [];
  const statements = [];
  const { uow, outcomes } = stubUnitOfWork((sql, values) => {
    statements.push([sql, values]);
    if (sql.startsWith("WITH owner_state AS")) return { rows: values[2] ? [] : [textRow] };
    if (sql.startsWith("WITH hits AS")) {
      snapshotAttempts.push(!values[3]);
      return { rows: Array(4097).fill(textRow) };
    }
    if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
    if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
      const rows = JSON.parse(values[1]);
      denials.push(...rows);
      return { rows };
    }
    if (sql.startsWith("INSERT INTO core_owner_state")) return { rows: [{ index_revision: "1" }] };
    throw new Error(`Unexpected import SQL: ${sql}`);
  }, checkPauseLock);
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID(), fingerprintKeys });
  const importRaw = importRawMethod({ storage: { capabilities: { rawArchive: true }, uow, raw,
    pause: { get: async () => ({ paused: false, generation: 0 }) }, suppressions: createPostgresSuppressionStore() } });
  return { importRaw, outcomes, snapshotAttempts, denials, statements };
}

test("refused Postgres Raw import matches the original fullwidth sentence boundary", async () => {
  const { importRaw, snapshotAttempts, denials, outcomes, statements } = await refusedTextImport();
  const content = `Before．${sentence} After.`;
  const messages = [
    { id: address.messageId, role: "user", occurredAtMs: 10, content },
    { id: "control", role: "user", occurredAtMs: 10, content: "An ordinary turn." },
  ];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(snapshotAttempts, [false, true]);
  assert.deepEqual(outcomes, ["COMMIT"]);
  assert.deepEqual(denials, [address]);
  assert.ok(!JSON.stringify(statements).includes(content));
  assert.ok(!statements.some(([sql]) => sql.startsWith("INSERT INTO raw_messages")));
});

for (const keyFailure of [false, true]) {
  test(`refused Postgres Raw import ignores the NUL-padded original with ${keyFailure ? "a failing key provider" : "no keys"}`, async () => {
    let keyLookups = 0;
    const { importRaw, snapshotAttempts, denials, outcomes, statements } = await refusedTextImport({
      async fingerprintKeys() {
        keyLookups++;
        if (keyFailure) throw new CoreError("fingerprint_unavailable");
        return [];
      },
    });
    const content = "\0".repeat(20_001) + "An ordinary turn.";
    const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content }];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
    assert.deepEqual(snapshotAttempts, [false, true]);
    assert.deepEqual(denials, []);
    assert.deepEqual(outcomes, [keyFailure ? "ROLLBACK" : "COMMIT"]);
    assert.equal(keyLookups, 1);
    assert.ok(!statements.some(([sql]) => sql.startsWith("INSERT INTO raw_messages")));
  });
}

test("refused Postgres Raw import ignores a sentence cap reached only by the original", async () => {
  const { importRaw, denials, outcomes } = await refusedTextImport();
  const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: "Go．".repeat(2001) }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(denials, []);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("refused Postgres Raw import still denies an over-cap prepared turn", async () => {
  const { importRaw, snapshotAttempts, denials, outcomes } = await refusedTextImport();
  const content = "Go. ".repeat(2001).trimEnd();
  const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(snapshotAttempts, [false, true]);
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("refused Postgres Raw import rolls back without a denial when fingerprint key lookup fails", async () => {
  let keyLookups = 0;
  const { importRaw, snapshotAttempts, denials, outcomes } = await refusedTextImport({
    async fingerprintKeys() {
      keyLookups++;
      throw new CoreError("fingerprint_unavailable");
    },
  });
  const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: "An ordinary turn." }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.deepEqual(snapshotAttempts, [false, true]);
  assert.equal(keyLookups, 1);
  assert.deepEqual(denials, []);
  assert.deepEqual(outcomes, ["ROLLBACK"]);
});

test("refused Postgres Raw import rolls back without a denial when fingerprint key derivation fails", async () => {
  const { importRaw, denials, outcomes } = await refusedTextImport({
    fingerprintKeys: () => [{ key: { id: "fixture" }, pipeline: "core" }],
  });
  const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: "An ordinary turn." }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.deepEqual(denials, []);
  assert.deepEqual(outcomes, ["ROLLBACK"]);
});

test("refused Postgres Raw import surfaces a timeout in the denial pause-lock check", async () => {
  const { importRaw, snapshotAttempts, denials, outcomes } = await refusedTextImport({
    checkPauseLock() { throw { code: "57014" }; },
  });
  const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: sentence }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "statement_timeout", message: "statement_timeout" });
  assert.deepEqual(snapshotAttempts, [false, true]);
  assert.deepEqual(denials, []);
  assert.deepEqual(outcomes, ["ROLLBACK"]);
});

for (const operation of ["importArchive", "archive"]) {
  test(`normal Postgres ${operation} rolls back without a denial when fingerprint key lookup fails`, async () => {
    const fact = { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest(sentence)] } };
    let denialAttempts = 0;
    let keyLookups = 0;
    const { uow, outcomes } = stubUnitOfWork((sql, values) => {
      if (sql.startsWith("WITH owner_state AS")) return { rows: values[9] ? [factRow(fact, 1)] : [] };
      if (sql.startsWith("SELECT kind, body, action_id, false AS stored_fence") || sql === LEGACY_EVENTS ||
          sql.startsWith("SELECT DISTINCT message_id FROM core_memory_receipts") ||
          sql.startsWith("SELECT raw_request, core_outbox_metadata FROM capture_events")) return { rows: [] };
      if (sql === CHECK_LINEAGE) return { rows: [{ hash_candidates: [], weak_roots: [] }] };
      if (sql.startsWith("INSERT INTO raw_messages")) return { rows: JSON.parse(values[3]) };
      if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
      if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
        denialAttempts++;
        return { rows: [{}] };
      }
      if (sql.startsWith("INSERT INTO core_owner_state")) return { rows: [{ index_revision: "1" }] };
      throw new Error(`Unexpected Raw SQL: ${sql}`);
    });
    const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID(), async fingerprintKeys() {
      keyLookups++;
      throw new CoreError("fingerprint_unavailable");
    } });
    const messages = [{ id: address.messageId, role: "user", occurredAtMs: 10, content: "An ordinary turn." }];
    const key = { ...session, scope, eventId: "event", payloadDigest: "0".repeat(64) };
    await assert.rejects(uow.run(scope.owner, { pauseLock: true }, tx =>
      operation === "archive" ? raw.archive(tx, key, messages) : raw.importArchive(tx, scope, session, messages)),
    { code: "fingerprint_unavailable" });
    assert.equal(keyLookups, 1);
    assert.equal(denialAttempts, 0);
    assert.deepEqual(outcomes, ["ROLLBACK"]);
  });
}

for (const match of ["original passage", "exact digest", "later copy", "none"]) {
  test(`refused Postgres import checks ${match} with a missing shingle key`, async () => {
    const { engineLegacyDigest } = await import("../../core/src/index.mjs");
    const unrelated = { ...scope, actionId: "shingles", kind: "text", origin: "forget", mode: "full",
      text: { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: "retired", shingles: ["0".repeat(64)] } };
    const exact = match === "exact digest";
    const forget = { ...scope, actionId: "digest", kind: "text", origin: "forget", mode: exact ? "exact" : "full",
      text: { digests: [exact ? await engineLegacyDigest(sentence) : await hostedV1Digest(sentence)] } };
    const facts = [factRow(unrelated, 1), factRow(forget, 2)];
    const denials = [];
    const { uow, outcomes } = stubUnitOfWork((sql, values) => {
      if (sql.startsWith("WITH owner_state AS")) return { rows: values[2] ? [] : facts };
      if (sql.startsWith("WITH hits AS")) return { rows: Array(4097).fill(facts[0]) };
      if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: [] };
      if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
        const rows = JSON.parse(values[1]);
        denials.push(...rows);
        return { rows };
      }
      if (sql.startsWith("INSERT INTO core_owner_state")) return { rows: [{ index_revision: "1" }] };
      assert.fail("Unexpected SQL in refused import");
    });
    const reads = { adapter: 0, owner: 0 };
    const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID(),
      fingerprintKeys() { reads.adapter++; return []; } });
    const importRaw = importRawMethod({ storage: { capabilities: { rawArchive: true }, uow, raw,
      keys: { async userKey() { reads.owner++; return null; } },
      pause: { get: async () => ({ paused: false, generation: 0 }) }, suppressions: createPostgresSuppressionStore() } });
    const fullwidth = `Before．${sentence} After.`;
    const content = exact ? sentence : match === "original passage" ? fullwidth : "An ordinary turn.";
    const message = { id: address.messageId, role: "user", content, occurredAtMs: 10 };
    const messages = match === "later copy" ? [message, { ...message, content: fullwidth }] : [message];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]),
      { name: "CoreError", code: "ineligible", message: "ineligible" });
    assert.deepEqual(reads, { adapter: 1, owner: 0 });
    assert.deepEqual(denials, match === "none" ? [] : [address]);
    assert.deepEqual(outcomes, [match === "none" ? "ROLLBACK" : "COMMIT"]);
  });
}

async function orderedRefusedImport(facts, key, { retry = false, archived = [], pipeline = "core",
  userKeyForWrite, onKeySelect, fingerprintKeys = () => key ? [{ key, pipeline }] : [] } = {}) {
  const rows = facts.map((fact, index) => factRow(fact, index + 1));
  const denials = [];
  const forwarded = [];
  const reads = { adapter: 0, owner: 0, ownerSelect: 0 };
  const { uow, outcomes } = stubUnitOfWork((sql, values) => {
    if (sql.startsWith("WITH owner_state AS")) return { rows: values[2] ? [] : rows };
    if (sql === "SELECT owner_key FROM fixture_keys") {
      reads.ownerSelect++;
      return onKeySelect();
    }
    if (sql.startsWith("SELECT r.content,") && sql.includes("FROM raw_messages")) return { rows: archived };
    if (sql.startsWith("INSERT INTO public.core_forgotten_sources")) {
      const addresses = JSON.parse(values[1]);
      denials.push(...addresses);
      return { rows: addresses };
    }
    if (sql.startsWith("INSERT INTO core_owner_state")) return { rows: [{ index_revision: "1" }] };
    assert.fail("Unexpected SQL in refused import");
  });
  const { raw } = createPostgresRawPorts({ lineageSecret: randomUUID(),
    fingerprintKeys(owner) { reads.adapter++; return fingerprintKeys(owner); } });
  const importRaw = importRawMethod({ storage: {
    capabilities: { rawArchive: true, fingerprintKey: key !== null }, uow,
    raw: { ...raw, recordForgottenImportSources(tx, scope, session, messages, options) {
      forwarded.push(options.forgotten);
      return raw.recordForgottenImportSources(tx, scope, session, messages, options);
    } },
    keys: {
      async userKey() { reads.owner++; return key; },
      userKeyForWrite: userKeyForWrite && (tx => { reads.owner++; return userKeyForWrite(tx); }),
    },
    pause: { get: async () => ({ paused: false, generation: 0 }) },
    suppressions: { async snapshot(_tx, _scope, candidates) {
      if (!retry || candidates.occurredAtMs !== undefined) throw new CoreError("ineligible");
      return { passages: facts.map(fact => ({ fact })) };
    } },
  } });
  return { importRaw, denials, outcomes, forwarded, reads };
}

for (const retry of [true, false]) {
  test(`refused Postgres import checks a legacy Core exact HMAC when the text-only snapshot ${retry ? "succeeds" : "refuses"}`, async () => {
    const { fact, key } = await keyedFact();
    const { importRaw, denials, outcomes } = await orderedRefusedImport([fact], key, { retry });
    const messages = [{ id: address.messageId, role: "user", content: sentence, occurredAtMs: 10 }];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
    assert.deepEqual(denials, retry ? [address] : []);
    assert.deepEqual(outcomes, ["COMMIT"]);
  });
}

test("refused Postgres import denies a prepared cap when only original shingle signing fails", async t => {
  const { fact, key } = await keyedFact();
  fact.mode = "full";
  fact.text = { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: key.id, shingles: ["0".repeat(64)] };
  const { importRaw, denials, outcomes } = await orderedRefusedImport([fact], key);
  let failureCount = 0;
  let preparedSigned = false;
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "sign", (algorithm, signingKey, bytes) => {
    const text = new TextDecoder().decode(bytes);
    if (text.length === 4 && text.includes("\0")) {
      failureCount++;
      return Promise.reject(new CoreError("fingerprint_unavailable"));
    }
    if (text.length === 4) preparedSigned = true;
    return sign(algorithm, signingKey, bytes);
  });
  const messages = [{ id: address.messageId, role: "user", content: "\0" + "Go. ".repeat(2001).trimEnd(), occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.equal(preparedSigned, true);
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
  // R2 can settle the prepared cap without signing the original.
  assert.ok(failureCount <= 1);
});

test("refused Postgres import preserves the archived fail-closed denial when its exact key is absent", async () => {
  const { fact } = await keyedFact();
  const sha = { ...fact, actionId: "sha", text: { digests: [await hostedV1Digest("A definite match.")] } };
  const archived = [{ ...turn, messageId: "archived" }];
  const { importRaw, denials, outcomes } = await orderedRefusedImport([sha, fact], null, { archived });
  const messages = [
    { id: address.messageId, role: "user", content: "A definite match.", occurredAtMs: 10 },
    { id: "archived", role: "user", content: "A definite match.", occurredAtMs: 10 },
  ];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.deepEqual(denials, [address, { ...address, messageId: "archived" }]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("refused Postgres import commits the prepared cap without a failing owner-key SELECT", async () => {
  const { fact, key } = await keyedFact();
  const { HOSTED_FINGERPRINT_LABELS } = await import("../src/fingerprint-labels.mjs");
  const hosted = { ...fact, actionId: "hosted", text: { digests: [{
    alg: "hmac", keyId: key.id, pipeline: "hosted-v1", redactionVersion: 1,
    value: await legacyExactMac(sentence, key, HOSTED_FINGERPRINT_LABELS),
  }] } };
  const sha = { ...fact, actionId: "sha", mode: "full",
    text: { digests: [await hostedV1Digest("An unrelated sentence.")] } };
  let selectCount = 0;
  const { importRaw, denials, outcomes } = await orderedRefusedImport([sha, hosted], key, {
    retry: true,
    userKeyForWrite: tx => query(tx, "SELECT owner_key FROM fixture_keys"),
    onKeySelect() {
      selectCount++;
      throw Object.assign(new Error("Statement timeout"), { code: "57014" });
    },
  });
  const messages = [{ id: address.messageId, role: "user", content: "Go. ".repeat(2001).trimEnd(), occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.equal(selectCount, 0);
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("refused Postgres import matches the original hosted-current exact HMAC", async () => {
  const { redactHostedCurrent, redactV1 } = await import("../../core/src/index.mjs");
  const { HOSTED_FINGERPRINT_LABELS } = await import("../src/fingerprint-labels.mjs");
  const { rawTextDefinitelyWithheld } = await import("../src/raw-purge.mjs");
  const key = await userFingerprintKey(randomUUID(), scope.owner, HOSTED_FINGERPRINT_LABELS);
  const content = "Fixture crn_pat_" + "a".repeat(35) + " done.";
  const spelling = redactHostedCurrent(content);
  assert.notEqual(redactV1(content), spelling);
  const fact = { ...scope, actionId: "hosted", kind: "text", origin: "forget", mode: "exact", text: { digests: [{
    alg: "hmac", keyId: key.id, pipeline: "hosted-v1", redactionVersion: 1,
    value: await legacyExactMac(spelling, key, HOSTED_FINGERPRINT_LABELS),
  }] } };
  const pipeline = "hosted-v1";
  assert.equal(await rawTextDefinitelyWithheld(content, undefined, [{ key, pipeline }], [{ fact }], scope), true);
  const { importRaw, denials, outcomes } = await orderedRefusedImport([fact], key, { retry: true, pipeline });
  const messages = [{ id: address.messageId, role: "user", content, occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible", message: "ineligible" });
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("refused Postgres import rolls back when a later copy only forwards a cap", async () => {
  const fact = { ...scope, actionId: "fixture", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("An unrelated sentence.")] } };
  const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([fact], null, {
    retry: true,
    fingerprintKeys() { throw new CoreError("fingerprint_unavailable"); },
  });
  const message = { id: address.messageId, role: "user", content: "An ordinary turn.", occurredAtMs: 10 };
  const messages = [message, { ...message, content: "Go. ".repeat(2001).trimEnd() }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(forwarded, [[1]]);
  assert.deepEqual(reads, { adapter: 1, owner: 0, ownerSelect: 0 });
  assert.deepEqual(outcomes, ["ROLLBACK"]);
  assert.deepEqual(denials, []);
});

for (const length of [35, 20_001]) {
  test(`refused Postgres import keeps the hosted-current HMAC handoff with a ${length <= 35 ? "short" : "long"} original`, async () => {
    const { redactHostedCurrent, redactV1 } = await import("../../core/src/index.mjs");
    const { HOSTED_FINGERPRINT_LABELS } = await import("../src/fingerprint-labels.mjs");
    const { rawTextDefinitelyWithheld } = await import("../src/raw-purge.mjs");
    const key = await userFingerprintKey(randomUUID(), scope.owner, HOSTED_FINGERPRINT_LABELS);
    const content = "Fixture crn_pat_" + "a".repeat(length) + " done.";
    const spelling = redactHostedCurrent(content);
    assert.notEqual(redactV1(content), spelling);
    const pipeline = "hosted-v1";
    const fact = { ...scope, actionId: "hosted", kind: "text", origin: "forget", mode: "exact", text: { digests: [{
      alg: "hmac", keyId: key.id, pipeline, redactionVersion: 1,
      value: await legacyExactMac(spelling, key, HOSTED_FINGERPRINT_LABELS),
    }] } };
    assert.equal(await rawTextDefinitelyWithheld(content, undefined, [{ key, pipeline }], [{ fact }], scope), true);
    const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([fact], key, { retry: true, pipeline });
    const messages = [{ id: address.messageId, role: "user", content, occurredAtMs: 10 }];
    await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
    assert.deepEqual(denials, [address]);
    assert.deepEqual(outcomes, ["COMMIT"]);
    assert.deepEqual(forwarded, [[0]]);
    assert.deepEqual(reads, { adapter: 0, owner: 0, ownerSelect: 0 });
  });
}

test("refused Postgres import rolls back an archived match behind a missing shingle key", async () => {
  const fact = { ...scope, actionId: "shingles", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("An unrelated sentence.")], keyId: "retired", shingles: ["0".repeat(64)] } };
  const exact = { ...fact, actionId: "exact", mode: "exact", text: { digests: [await hostedV1Digest(sentence)] } };
  const archived = [{ ...turn }];
  const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([fact, exact], null, { archived });
  const messages = [{ id: address.messageId, role: "user", content: sentence, occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(forwarded, [[]]);
  assert.deepEqual(reads, { adapter: 1, owner: 0, ownerSelect: 0 });
  assert.deepEqual(denials, []);
  assert.deepEqual(outcomes, ["ROLLBACK"]);
});

test("Postgres recovery uses the original purge limit and checks every unarchived address", async () => {
  const { redactHostedCurrent } = await import("../../core/src/index.mjs");
  const { HOSTED_FINGERPRINT_LABELS } = await import("../src/fingerprint-labels.mjs");
  const key = await userFingerprintKey(randomUUID(), scope.owner, HOSTED_FINGERPRINT_LABELS);
  const content = "Fixture crn_pat_" + "a".repeat(20_001) + " done.";
  const pipeline = "hosted-v1";
  const retired = { ...scope, actionId: "shingles", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("Unrelated.")], keyId: "retired", shingles: ["0".repeat(64)] } };
  const exact = { ...retired, actionId: "exact", mode: "exact", text: { digests: [{
    alg: "hmac", keyId: key.id, pipeline, redactionVersion: 1,
    value: await legacyExactMac(redactHostedCurrent(content), key, HOSTED_FINGERPRINT_LABELS),
  }] } };
  const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([retired, exact], key, { pipeline });
  const messages = [
    { id: "unmatched", role: "user", content: "An ordinary turn.", occurredAtMs: 10 },
    { id: address.messageId, role: "user", content, occurredAtMs: 10 },
  ];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(forwarded, [[]]);
  assert.deepEqual(reads, { adapter: 1, owner: 0, ownerSelect: 0 });
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("a core-forwarded position records a Postgres denial without an adapter key read", async () => {
  const { fact } = await keyedFact();
  const { key } = await keyedFact();
  const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([fact], key, { retry: true });
  const messages = [{ id: address.messageId, role: "user", content: "An ordinary turn.", occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(forwarded, [[0]]);
  assert.deepEqual(reads, { adapter: 0, owner: 1, ownerSelect: 0 });
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("Postgres recovers a long hosted-current original from a later copy at the same address", async () => {
  const { redactHostedCurrent, redactV1 } = await import("../../core/src/index.mjs");
  const { prepareMessageContent } = await import("../../core/src/service/capture.mjs");
  const { HOSTED_FINGERPRINT_LABELS } = await import("../src/fingerprint-labels.mjs");
  const pipeline = "hosted-v1";
  const key = await userFingerprintKey(randomUUID(), scope.owner, HOSTED_FINGERPRINT_LABELS);
  const content = "Ｆixture crn_pat_" + "a".repeat(35) + " " + "x".repeat(20_001) + ".";
  const spelling = redactHostedCurrent(content);
  assert.notEqual(spelling, redactV1(content));
  assert.ok(prepareMessageContent(content).length > 20_000);
  const retired = { ...scope, actionId: "shingles", kind: "text", origin: "forget", mode: "full",
    text: { digests: [await hostedV1Digest("Unrelated.")], keyId: "retired", shingles: ["0".repeat(64)] } };
  const exact = { ...retired, actionId: "exact", mode: "exact", text: { digests: [{
    alg: "hmac", keyId: key.id, pipeline, redactionVersion: 1,
    value: await legacyExactMac(spelling, key, HOSTED_FINGERPRINT_LABELS),
  }] } };
  const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([retired, exact], key, { pipeline });
  const message = { id: address.messageId, role: "user", content: "An ordinary turn.", occurredAtMs: 10 };
  await assert.rejects(importRaw(scope, [{ ...session, messages: [message, { ...message, content }] }]), { code: "ineligible" });
  assert.deepEqual(forwarded, [[]]);
  assert.deepEqual(reads, { adapter: 1, owner: 0, ownerSelect: 0 });
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});

test("Postgres recovery uses the purge matcher when the original equals the prepared text", async () => {
  const { prepareMessageContent } = await import("../../core/src/service/capture.mjs");
  assert.equal(prepareMessageContent(sentence), sentence);
  const { fact: exact, key } = await keyedFact();
  const retired = { ...exact, actionId: "shingles", mode: "full",
    text: { digests: [await hostedV1Digest("Unrelated.")], keyId: "retired", shingles: ["0".repeat(64)] } };
  const { importRaw, denials, outcomes, forwarded, reads } = await orderedRefusedImport([retired, exact], key);
  const messages = [{ id: address.messageId, role: "user", content: sentence, occurredAtMs: 10 }];
  await assert.rejects(importRaw(scope, [{ ...session, messages }]), { code: "ineligible" });
  assert.deepEqual(forwarded, [[]]);
  assert.deepEqual(reads, { adapter: 1, owner: 0, ownerSelect: 0 });
  assert.deepEqual(denials, [address]);
  assert.deepEqual(outcomes, ["COMMIT"]);
});
