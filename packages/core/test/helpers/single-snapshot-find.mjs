import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { serialize } from "node:v8";
import { CoreError, coreDigest } from "../../src/index.mjs";
import { findMethod as legacyFind } from "../fixtures/single-snapshot/find.mjs";
import { recallMethod as legacyRecall } from "../fixtures/single-snapshot/recall.mjs";
import { serviceFake } from "./service-fake.mjs";

const query = "cedar";
const source = { kind: "mcp", client: "fixture", sessionId: null };
const kinds = ["memory", "raw", "card"];
const status = code => ({ status: "unavailable", count: 0, code, nextCursor: null });
const write = (storage, scope, body) => storage.uow.run(scope.owner, { pauseLock: true }, body);

function assertParity(actual, expected, message = "result bytes") {
  assert.deepEqual(actual, expected, message);
  assert.ok(serialize(actual).equals(serialize(expected)), message);
}

function cursors({ layers }) {
  return Object.fromEntries(kinds.filter(kind => layers[kind].nextCursor)
    .map(kind => [kind, layers[kind].nextCursor]));
}

export function countReads(storage, hooks = {}) {
  let active = 0;
  let reads = 0;
  const uow = new Proxy(storage.uow, {
    get(target, key) {
      if (key !== "run") return Reflect.get(target, key, target);
      return async (owner, options, body) => {
        assert.equal(options.readOnly, true);
        const ordinal = ++reads;
        await hooks.before?.(ordinal);
        const result = await Reflect.get(target, key, target).call(target, owner, options, async tx => {
          assert.equal(tx.readOnly, true);
          active++;
          try {
            return await body(tx);
          } finally {
            active--;
          }
        });
        await hooks.after?.(ordinal);
        return result;
      };
    },
  });
  return { storage: { ...storage, uow }, reads: () => reads, active: () => active };
}

function setup(storage, vector, { gateClosed = false, embedFailed = false, active = () => 0 } = {}) {
  const diagnostics = [];
  const calls = [];
  const { deps: fake } = serviceFake({ hasKey: false });
  const deps = {
    ...fake, storage,
    model: storage.capabilities.fingerprintKey ? fake.model : null,
    embedder: null,
    diagnostics: event => diagnostics.push(event),
    gate: { async assertOpen(owner, phase) {
      assert.equal(active(), 0, "gate runs outside the read transaction");
      calls.push(["gate", owner, phase]);
      if (gateClosed) throw new CoreError("paused");
    } },
    clock: {
      nowMs: () => 10_000,
      monotonicMs: () => performance.now(),
      sha256Hex: async value => createHash("sha256").update(value).digest("hex"),
      hmacHex: async (key, value) => createHmac("sha256", key).update(value).digest("hex"),
    },
    ...(vector && { embedQuery: { async embedQuery(owner, text, options) {
      assert.equal(active(), 0, "embed runs outside the read transaction");
      calls.push(["embed", owner, text, options]);
      if (embedFailed) throw new CoreError("embedding_failed");
      return { model: "fixture-model", vector: Float32Array.from(vector) };
    } } }),
  };
  return { deps, diagnostics, calls };
}

async function seed(storage, scope, vector) {
  const records = [];
  for (let i = 0; i < 6; i++) {
    const text = `Cedar specimen ${i}.`;
    const digest = await coreDigest(text);
    const row = await write(storage, scope, tx => storage.memories.insert(tx, scope, {
      text, textHash: "sha256:" + digest.value, kind: "fact", origin: "explicit", confidence: 1, source,
      embedding: vector && { model: "fixture-model", vector },
    }, [], 1_000 + i));
    records.push(row);
    if (storage.documentCardCandidates) {
      await write(storage, scope, tx => storage.documentCards.put(tx, scope, {
        id: `card-${i}`, scope, origin: "manual", title: "Cabinet", body: text, date: 1_000 + i,
        contentHash: digest.value, sourceMessage: null, sourceMemories: [], sentences: [], stale: [],
      }));
    }
  }
  const messages = Array.from({ length: 6 }, (_, i) => ({
    id: `message-${i}`, role: "user", occurredAtMs: 1_000 + i, content: `Cedar archive ${i}.`,
  }));
  await write(storage, scope, async tx => {
    const result = await storage.raw.archive(tx, {
      scope, client: source.client, sessionId: "archive", eventId: "event", payloadDigest: "a".repeat(64),
    }, messages);
    assert.equal(result.archived, messages.length);
  });
  return records;
}

export function testSingleSnapshotFind(open, label, { createMemoryService, AdapterError, vector = [1, 0] }) {
  // The reference modules and the installed adapter use separate copies of CoreError.
  function referenceStorage(storage) {
    return { ...storage, uow: { async run(...args) {
      try {
        return await storage.uow.run(...args);
      } catch (error) {
        if (error instanceof AdapterError) throw new CoreError(error.code);
        throw error;
      }
    } } };
  }

  function compare(storage, vector, counted, settings = {}) {
    const expected = setup(referenceStorage(storage), vector, settings);
    const observed = setup(counted.storage, vector, { ...settings, active: counted.active });
    const current = createMemoryService(observed.deps);
    const before = { find: legacyFind(expected.deps), recall: legacyRecall(expected.deps) };
    return async (method, count, ...args) => {
      const mark = counted.reads();
      const actual = await current[method](...args);
      assert.equal(counted.reads() - mark, count, `${method} read transaction count`);
      assertParity(actual, await before[method](...args));
      assert.deepEqual(observed.diagnostics.splice(0), expected.diagnostics.splice(0));
      assert.deepEqual(observed.calls.splice(0), expected.calls.splice(0));
      return actual;
    };
  }

  test(`${label} find and recall preserve result and cursor bytes`, async () => {
    await open(async (storage, scope, reopen) => {
      await seed(storage, scope, vector);
      const counted = countReads(storage);
      const run = compare(storage, vector, counted);
      for (const text of [query, null]) {
        for (const requested of [[], ["memory"], ["raw"], ["card"], ["memory", "raw"], ["memory", "card"], ["raw", "card"], kinds]) {
          const options = { limit: 2, ...(requested.length && { kinds: requested }) };
          const reads = !requested.length || requested.includes("memory") || (text &&
            (requested.includes("raw") || (requested.includes("card") && storage.documentCardCandidates))) ? 1 : 0;
          await run("find", reads, scope, text, options);
          let page = await run("find", reads, scope, text, { ...options, cursors: {} });
          for (let index = 1; index < 3 && Object.keys(cursors(page)).length; index++) {
            page = await run("find", 1, scope, text, { ...options, cursors: cursors(page) });
          }
          assert.deepEqual(cursors(page), {});
        }
        for (const mode of ["search", "plugin"]) {
          let cursor = null;
          for (let index = 0; index < 3; index++) {
            const page = await run("recall", 1, scope, text ?? "", { mode, limit: 2, cursor });
            cursor = page.nextCursor;
            if (!cursor) break;
          }
          assert.equal(cursor, null);
        }
      }
      for (const settings of [{ embedFailed: true }, { gateClosed: true }, { keyless: true }]) {
        const runFallback = compare(storage, settings.keyless ? null : vector, counted, settings);
        const options = { kinds, limit: 2 };
        const page = await runFallback("find", 1, scope, query, { ...options, cursors: {} });
        await runFallback("find", 1, scope, query, { ...options, cursors: cursors(page) });
        await runFallback("recall", 1, scope, query, { mode: "search", limit: 2, cursor: null });
      }
      const options = { kinds, limit: 2 };
      const first = await run("find", 1, scope, query, { ...options, cursors: {} });
      await run("find", 1, scope, query, { ...options, cursors: { memory: "invalid" } });
      const secondStore = reopen ? await reopen() : storage;
      await compare(secondStore, vector, countReads(secondStore))("find", 1, scope, query,
        { ...options, cursors: cursors(first) });
    });
  });

  test(`${label} find isolates an aborted rank and preserves failure results`, async () => {
    await open(async (storage, scope) => {
      await seed(storage, scope, vector);
      const options = { kinds, limit: 2, cursors: {} };
      const aborts = new WeakSet();
      const failed = { ...storage, raw: { ...storage.raw, async raw(tx) {
        aborts.add(tx);
        throw new AdapterError("storage_busy");
      } }, lexical: { ...storage.lexical, async lexical(tx, ...args) {
        assert.ok(!aborts.has(tx), "rank uses a valid transaction");
        return storage.lexical.lexical(tx, ...args);
      } }, fence: { ...storage.fence, async assertVisible(tx, ...args) {
        assert.ok(!aborts.has(tx), "delivery uses a valid transaction");
        return storage.fence.assertVisible(tx, ...args);
      } } };
      const readCount = storage.documentCardCandidates ? 5 : 4;
      const page = await compare(failed, vector, countReads(failed))("find", readCount, scope, query, options);
      assert.deepEqual(page.layers.raw, status("storage_busy"));
      assert.equal(page.layers.memory.count, 2);
      if (storage.documentCardCandidates) assert.equal(page.layers.card.count, 2);
      const unpaged = await compare(failed, vector, countReads(failed))("find", readCount - 1, scope, query,
        { kinds, limit: 2 });
      assert.deepEqual(unpaged.layers.raw, { status: "unavailable", count: 0, code: "storage_busy" });

      const twoFailures = { ...failed, snapshot: { ...storage.snapshot,
        findMemory: { async stateToken() { throw new AdapterError("storage_error"); } },
      } };
      const combined = await compare(twoFailures, vector, countReads(twoFailures))("find",
        storage.documentCardCandidates ? 5 : 3, scope, query, options);
      assert.deepEqual(combined.layers.memory, status("storage_error"));
      assert.deepEqual(combined.layers.raw, status("storage_busy"));

      const hooks = { after(ordinal) {
        if (ordinal === 1) throw new AdapterError("commit_outcome_unknown");
      } };
      const counted = countReads(storage, hooks);
      const current = setup(counted.storage, vector, { active: counted.active });
      const old = setup(referenceStorage(countReads(storage, { after(ordinal) {
        if (ordinal === (storage.documentCardCandidates ? 5 : 4)) return hooks.after(1);
      } }).storage), vector);
      const actual = await createMemoryService(current.deps).find(scope, query, options);
      assert.equal(counted.reads(), 1);
      assertParity(actual, await legacyFind(old.deps)(scope, query, options), "delivery failure parity");
      assert.deepEqual(actual.layers.memory, status("commit_outcome_unknown"));
    });
  });

  test(`${label} a forget before or after the find snapshot respects the cursor`, async () => {
    for (const [kind, field] of [["memory", "memories"], ["raw", "raw"], ["card", "cards"]]) {
      await open(async (storage, scope) => {
        if (kind === "card" && !storage.documentCardCandidates) return;
        await seed(storage, scope, vector);
        const base = setup(storage, vector);
        const writer = createMemoryService(base.deps);
        const itemId = row => row.ref?.id ?? row.id;
        const forget = async row => {
          if (kind === "card") {
            await write(storage, scope, tx => storage.documentCards.hide(tx, scope, row.id, "forget"));
            return;
          }
          const textHash = kind === "raw" && "sha256:" + (await coreDigest(row.content)).value;
          const memory = textHash ? await write(storage, scope, tx => storage.memories.insert(tx, scope, {
            text: row.content, textHash, kind: "fact", origin: "explicit", confidence: 1, source, embedding: null,
          }, [], 2_000)) : row;
          assert.equal((await writer.forget(scope, memory.id, source)).status, "forgotten");
        };
        const options = { kinds: [kind], limit: 2, cursors: {} };
        const before = await writer.find(scope, query, options);
        const target = before[field][0];
        assert.ok(target, kind);
        const countedBefore = countReads(storage, { before: () => forget(target) });
        const withForget = createMemoryService(setup(countedBefore.storage, vector, { active: countedBefore.active }).deps);
        const first = await withForget.find(scope, query, options);
        assert.equal(countedBefore.reads(), 1, kind);
        assert.ok(first[field].every(row => itemId(row) !== itemId(target)));
        const legacy = legacyFind({ ...base.deps, storage: referenceStorage(storage) });
        const expected = await legacy(scope, query, options);
        assertParity(first, expected, "rank and cursor both reflect the committed forget");
        assert.notEqual(first.layers[kind].nextCursor, before.layers[kind].nextCursor);
        const next = await legacy(scope, query, { ...options, cursors: cursors(first) });
        const later = next[field][0];
        assert.ok(later);
        const countedAfter = countReads(storage, { after: () => forget(later) });
        const beforeForget = await createMemoryService(
          setup(countedAfter.storage, vector, { active: countedAfter.active }).deps).find(scope, query, options);
        assert.equal(countedAfter.reads(), 1, kind);
        assertParity(beforeForget, first);
        const advance = { ...options, cursors: cursors(beforeForget) };
        const advanced = await writer.find(scope, query, advance);
        assertParity(advanced, await legacy(scope, query, advance));
        if (advanced.layers[kind].status !== "ok") {
          assert.deepEqual(advanced.layers[kind], status("cursor_stale"));
        }
        assert.ok(advanced[field].every(row => itemId(row) !== itemId(later)));
      });
    }
  });
}
