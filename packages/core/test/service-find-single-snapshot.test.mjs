import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { inspect, isDeepStrictEqual } from "node:util";
import { serialize } from "node:v8";
import { CoreError } from "../src/index.mjs";
import { findMethod } from "../src/service/find.mjs";
import { findMethod as legacyFind } from "./fixtures/single-snapshot/find.mjs";
import { findFixture, kinds, options, query, scope, takeCursors, unavailable } from "./helpers/find-layer-cursor-fixture.mjs";

const firstPage = { ...options, cursors: {} };

function faultFixture(point, signingIdentity) {
  const fixture = findFixture({ semantic: false, identity: signingIdentity });
  const { storage, hooks } = fixture;
  const identity = storage.contextRead.identity;
  const readVisibleRaw = storage.fence.readVisibleRaw;
  let failures = 0;
  function failAt(step) {
    if (step === point && failures === 0) {
      failures++;
      throw new CoreError("storage_busy");
    }
  }
  hooks.beforeRun = () => failAt("open");
  storage.contextRead.identity = async tx => {
    failAt("identity");
    return identity(tx);
  };
  storage.fence.readVisibleRaw = async (...args) => {
    failAt("delivery");
    return readVisibleRaw(...args);
  };
  return { ...fixture, failures: () => failures };
}

function assertParity(actual, expected, message) {
  assert.deepEqual(actual, expected, message);
  assert.ok(serialize(actual).equals(serialize(expected)), message ?? "result and cursor bytes match");
}

async function compareFailure(point, request, configure = () => {}) {
  const before = faultFixture(point);
  // Use the same signing identity so the parity check includes cursor bytes.
  const after = faultFixture(point, before.identity);
  configure(before.storage);
  configure(after.storage);
  const expected = await legacyFind(before.deps)(scope, query, request);
  const actual = await findMethod(after.deps)(scope, query, request);
  assert.equal(before.failures(), 1);
  assert.equal(after.failures(), 1);
  assertParity(actual, expected);
  return { actual, after };
}

test("find preserves a one-shot signing identity failure across dependent layers", async () => {
  const { actual, after } = await compareFailure("identity", firstPage);
  assert.deepEqual(Object.values(actual.layers), kinds.map(() => unavailable("storage_busy")));
  assert.equal(after.calls.filter(([op]) => op === "run").length, 1);
});

test("find loads the signing identity before a dependent preparation error", async () => {
  const { actual } = await compareFailure("identity", { ...firstPage, kinds: ["memory"] }, storage => {
    delete storage.lexical;
  });
  assert.deepEqual(actual.layers.memory, unavailable("storage_busy"));
});

test("find attributes a one-shot unpaged read-open failure in rank order", async () => {
  for (const requested of [kinds, ["card", "raw"], ["card"]]) {
    const { actual } = await compareFailure("open", { ...options, kinds: requested });
    const first = ["memory", "raw", "card"].find(kind => requested.includes(kind));
    assert.deepEqual(actual.layers[first], { status: "unavailable", count: 0, code: "storage_busy" });
    for (const kind of requested.filter(kind => kind !== first)) assert.equal(actual.layers[kind].status, "ok");
  }
});

test("find attributes a one-shot signed first-page read-open failure to the token load", async () => {
  const { actual } = await compareFailure("open", firstPage);
  assert.deepEqual(Object.values(actual.layers), kinds.map(() => unavailable("storage_busy")));
});

test("find preserves a one-shot delivery read failure after successful ranks", async () => {
  const { actual, after } = await compareFailure("delivery", firstPage);
  assert.deepEqual(actual.layers.raw, unavailable("storage_busy"));
  assert.equal(typeof actual.layers.memory.nextCursor, "string");
  assert.equal(typeof actual.layers.card.nextCursor, "string");
  assert.equal(after.calls.filter(([op]) => op === "run").length, 1);
});

const rankFaults = ["memory rank", "raw rank", "card rank"];
const replayOpens = ["replay open 1", "replay open 2", "replay open 3"];
const faultPoints = ["identity", "token load", "shared open", ...rankFaults, ...replayOpens, "delivery"];

function sequencedFaults(sequence, signingIdentity) {
  const fixture = findFixture({ identity: signingIdentity });
  const { storage, hooks } = fixture;
  const failures = [];
  let reads = 0;
  let rankFailureRead;
  let identityReads = 0;
  function failAt(point, code = "storage_busy") {
    if (point === undefined || sequence[failures.length] !== point) return;
    failures.push(point);
    if (rankFaults.includes(point)) rankFailureRead ??= reads;
    throw new CoreError(code);
  }

  hooks.beforeRun = () => {
    reads++;
    // The signed base path opens its signer read first. After a rank fails,
    // both paths should open only the remaining rank reads and delivery.
    if (reads === 1) failAt("shared open");
    if (rankFailureRead) failAt(replayOpens[reads - rankFailureRead - 1]);
  };
  const identity = storage.contextRead.identity;
  storage.contextRead.identity = async tx => {
    identityReads++;
    failAt("identity");
    const record = await identity(tx);
    return {
      storeId: record.storeId,
      get cursorKey() {
        failAt("token load", "storage_error");
        return record.cursorKey;
      },
    };
  };
  for (const [port, method, point] of [
    [storage.lexical, "lexical", "memory rank"],
    [storage.raw, "raw", "raw rank"],
    [storage.documentCardCandidates, "lexical", "card rank"],
    [storage.fence, "readVisibleRaw", "delivery"],
  ]) {
    const call = port[method].bind(port);
    port[method] = (...args) => {
      failAt(point, point === "delivery" ? "storage_error" : "storage_busy");
      return call(...args);
    };
  }
  return { ...fixture, failures, identityReads: () => identityReads };
}

test("signed find keeps the memory cursor when raw rank and the next read open fail", async () => {
  const sequence = ["raw rank", "replay open 1"];
  const before = sequencedFaults(sequence);
  const after = sequencedFaults(sequence, before.identity);
  const expected = await legacyFind(before.deps)(scope, query, firstPage);
  assert.equal(expected.layers.memory.status, "ok");
  assert.equal(typeof expected.layers.memory.nextCursor, "string");
  assert.deepEqual(expected.layers.raw, unavailable("storage_busy"));
  assert.deepEqual(expected.layers.card, unavailable("storage_busy"));
  assert.deepEqual(before.failures, sequence);

  assertParity(await findMethod(after.deps)(scope, query, firstPage), expected);
  assert.deepEqual(after.failures, sequence);
  assert.equal(after.identityReads(), 1);
});

test("find matches the recorded base outputs for ordered fault pairs", async () => {
  const sequences = faultPoints.flatMap(first => faultPoints.filter(second => second !== first)
    .map(second => [first, second]));
  // A rank failure makes multiple replay opens reachable in the same call.
  for (const [index, first] of replayOpens.entries()) {
    for (const second of replayOpens.slice(index + 1)) sequences.push(["memory rank", first, second]);
  }
  const reference = [];
  for (const sequence of sequences) {
    const before = sequencedFaults(sequence);
    const expected = await legacyFind(before.deps)(scope, query, firstPage);
    reference.push({ sequence, expected, identity: before.identity, failures: before.failures });
  }
  assert.equal(reference.length, 93);
  assert.equal(reference.filter(({ failures }) => failures.length > 1).length, 14);
  for (const { sequence, expected, identity, failures } of reference) {
    const after = sequencedFaults(sequence, identity);
    const message = sequence.join(" then ");
    assertParity(await findMethod(after.deps)(scope, query, firstPage), expected, message);
    assert.deepEqual(after.failures, failures, message);
  }
});

test("find is never less conservative than the recorded base across storage faults", async t => {
  const seed = findFixture();
  const first = await legacyFind(seed.deps)(scope, query, firstPage);
  const signed = takeCursors(first.layers);
  assert.deepEqual(Object.keys(signed), kinds);
  const unsigned = Object.fromEntries(Object.entries(signed).map(([kind, token]) => [kind, token.split(".")[0]]));
  const requests = [
    ["signed-first", firstPage],
    ["unsigned-first", options],
    ["paged-signed", { ...options, cursors: signed }],
    ["paged-unsigned", { ...options, cursors: unsigned }],
    ["paged-mixed", { ...options, cursors: { ...signed, card: unsigned.card } }],
  ];
  const singles = faultPoints.map(point => [point]);
  const extend = sequences => sequences.flatMap(sequence => faultPoints.filter(point => !sequence.includes(point))
    .map(point => [...sequence, point]));
  const pairs = extend(singles);
  const triples = extend(pairs);
  const sequences = [...singles, ...pairs, ...triples];

  const rowsByLayer = { memory: "memories", card: "cards", raw: "raw" };
  function rowIdentity(kind, row) {
    const ref = row.ref ?? { type: kind, id: row.id, namespace: (row.scope ?? scope).namespace };
    return [ref, row.revision];
  }

  for (const [shape, request] of requests) {
    const reference = [];
    for (const sequence of sequences) {
      const before = sequencedFaults(sequence, seed.identity);
      const expected = await legacyFind(before.deps)(scope, query, request);
      reference.push({ sequence, expected, failures: before.failures });
    }

    let moreConservative = 0;
    for (const { sequence, expected, failures } of reference) {
      const after = sequencedFaults(sequence, seed.identity);
      const actual = await findMethod(after.deps)(scope, query, request);
      const describe = () => inspect({ shape, scope, query, request, sequence,
        baseFaults: failures, actualFaults: after.failures, base: expected, actual }, { depth: null });
      if (failures.length < 2 && after.failures.length < 2) {
        if (!isDeepStrictEqual(actual, expected) || !serialize(actual).equals(serialize(expected))) {
          assertParity(actual, expected, describe());
        }
        continue;
      }

      let stricter = false;
      for (const kind of kinds) {
        const baseLayer = expected.layers[kind];
        const layer = actual.layers[kind];
        if (baseLayer.status === "unavailable" && layer.status !== "unavailable") {
          assert.fail(`${kind} must remain unavailable\n${describe()}`);
        }
        if (layer.nextCursor && !baseLayer.nextCursor) {
          assert.fail(`${kind} issued an extra cursor\n${describe()}`);
        }
        const baseRows = expected[rowsByLayer[kind]].map(row => rowIdentity(kind, row));
        for (const row of actual[rowsByLayer[kind]]) {
          const identity = rowIdentity(kind, row);
          const index = baseRows.findIndex(baseRow => isDeepStrictEqual(baseRow, identity));
          if (index === -1) assert.fail(`${kind} delivered an extra row\n${describe()}`);
          baseRows.splice(index, 1);
        }
        if ((layer.status === "unavailable" && baseLayer.status !== "unavailable") ||
            (!layer.nextCursor && baseLayer.nextCursor) || baseRows.length > 0) stricter = true;
      }
      if (stricter) moreConservative++;
    }

    const injectedPairs = reference.filter(({ sequence, failures }) => sequence.length === 2 && failures.length === 2).length;
    const injectedTriples = reference.filter(({ failures }) => failures.length === 3).length;
    t.diagnostic(`${shape}: ${reference.length} sequences (${triples.length} triples), ` +
      `${injectedPairs} complete pairs, ${injectedTriples} complete triples, ${moreConservative} more conservative`);
  }
});

test("find reports an empty memory rank whose transaction rejects after the callback", async () => {
  for (const request of [{ ...options, kinds: ["memory"] }, { ...firstPage, kinds: ["memory"] }]) {
    async function run(find) {
      const { deps, storage, hooks } = findFixture({ semantic: false, count: 0 });
      const read = storage.uow.run.bind(storage.uow);
      let ranked = false;
      let failed = false;
      hooks.afterLexical = () => { ranked = true; };
      storage.uow.run = async (...args) => {
        const result = await read(...args);
        if (ranked && !failed) {
          failed = true;
          throw new CoreError("storage_busy");
        }
        return result;
      };
      const result = await find(deps)(scope, query, request);
      assert.ok(failed);
      return result;
    }
    const expected = await run(legacyFind);
    assert.deepEqual(expected.layers.memory, request.cursors === undefined
      ? { status: "unavailable", count: 0, code: "storage_busy" }
      : unavailable("storage_busy"));
    assertParity(await run(findMethod), expected);
  }
});

test("find authenticates an older host's continuation against the ranking snapshot", async () => {
  const { deps, storage, identity, hooks, calls } = findFixture({ semantic: false });
  const first = await legacyFind(deps)(scope, query, firstPage);
  const request = { ...options, cursors: takeCursors(first.layers) };
  assert.deepEqual(Object.keys(request.cursors), kinds);
  const expected = await legacyFind(deps)(scope, query, request);
  for (const layer of Object.values(expected.layers)) assert.equal(layer.count, options.limit);

  const ranks = [];
  for (const [kind, port, method] of [
    ["memory", storage.lexical, "lexical"], ["raw", storage.raw, "raw"], ["card", storage.documentCardCandidates, "lexical"],
  ]) {
    const rank = port[method];
    port[method] = (...args) => {
      ranks.push(kind);
      return rank(...args);
    };
  }

  let observedIdentity = identity;
  const readIdentity = [];
  storage.contextRead.identity = async tx => {
    assert.equal(tx.options.readOnly, true);
    readIdentity.push(tx.runId);
    return { ...observedIdentity, cursorKey: Uint8Array.from(observedIdentity.cursorKey) };
  };
  const find = findMethod(deps);
  assertParity(await find(scope, query, request), expected);

  for (const replacement of [{ ...identity, storeId: "other-store" }, { ...identity, cursorKey: randomBytes(32) }]) {
    ranks.length = 0;
    readIdentity.length = 0;
    let reads = 0;
    observedIdentity = identity;
    hooks.beforeRun = () => { if (++reads === 2) observedIdentity = replacement; };
    const actual = await find(scope, query, request);
    assert.deepEqual(Object.values(actual.layers), kinds.map(() => unavailable("invalid_cursor")));
    assert.equal(new Set(readIdentity).size, 2);
    assert.deepEqual(ranks, []);

    hooks.beforeRun = undefined;
    assertParity(actual, await legacyFind(deps)(scope, query, request));
  }

  observedIdentity = identity;
  storage.contextRead.identityForFind = async () => identity;
  calls.length = 0;
  readIdentity.length = 0;
  assertParity(await find(scope, query, request), expected);
  assert.equal(calls.filter(([op]) => op === "run").length, 1);
  assert.equal(readIdentity.length, 1);
});

test("a failed commit of the shared read makes every requested layer unavailable", async () => {
  for (const request of [options, firstPage]) {
    async function run(find) {
      const { deps, storage } = findFixture({ semantic: false });
      const read = storage.uow.run.bind(storage.uow);
      let failed = false;
      storage.uow.run = async (...args) => {
        const result = await read(...args);
        if (!failed) {
          failed = true;
          throw new CoreError("commit_outcome_unknown");
        }
        return result;
      };
      const result = await find(deps)(scope, query, request);
      assert.ok(failed);
      return result;
    }
    const base = await run(legacyFind);
    const actual = await run(findMethod);
    for (const kind of kinds) {
      assert.deepEqual(actual.layers[kind], request.cursors === undefined
        ? { status: "unavailable", count: 0, code: "commit_outcome_unknown" }
        : unavailable("commit_outcome_unknown"), kind);
      // Never less conservative than separate per-layer reads under the same fault.
      if (base.layers[kind].status === "unavailable") assert.equal(actual.layers[kind].status, "unavailable", kind);
    }
    assert.deepEqual([actual.memories, actual.cards, actual.raw], [[], [], []]);
    if (request === options) {
      // Separate reads lose only the layer whose own read failed to commit.
      assert.equal(base.layers.memory.status, "unavailable");
      assert.deepEqual([base.layers.raw.status, base.layers.card.status], ["ok", "ok"]);
    }
  }
});

function commitFailureFixture({ count, disconnected = false } = {}) {
  const fixture = findFixture({ semantic: false, count });
  const { storage } = fixture;
  const read = storage.uow.run.bind(storage.uow);
  const faults = [];
  storage.uow.run = async (...args) => {
    if (disconnected && faults.length) {
      faults.push("read open");
      throw new CoreError("storage_error");
    }
    const result = await read(...args);
    if (!faults.length) {
      faults.push("commit");
      throw new CoreError("commit_outcome_unknown");
    }
    return result;
  };
  return { ...fixture, faults };
}

function assertFailedSharedCommit(actual, base, request) {
  const expected = request.cursors === undefined
    ? { status: "unavailable", count: 0, code: "commit_outcome_unknown" }
    : unavailable("commit_outcome_unknown");
  for (const kind of kinds) {
    if (base.layers[kind].status === "unavailable") {
      assert.equal(actual.layers[kind].status, "unavailable", `${kind} must remain unavailable`);
    }
    assert.deepEqual(actual.layers[kind], expected, kind);
  }
  assert.deepEqual([actual.memories, actual.cards, actual.raw], [[], [], []]);
}

for (const [page, request] of [["unpaged", options], ["signed first page", firstPage]]) {
  for (const disconnected of [false, true]) {
    const fault = disconnected ? "connection drop at commit" : "one-shot commit failure";
    test(`find invalidates all empty layers after a ${fault} (${page})`, async () => {
      const before = commitFailureFixture({ count: 0, disconnected });
      const after = commitFailureFixture({ count: 0, disconnected });
      const base = await legacyFind(before.deps)(scope, query, request);
      const actual = await findMethod(after.deps)(scope, query, request);
      assert.deepEqual(before.faults, disconnected && request === options
        ? ["commit", "read open", "read open"] : ["commit"]);
      const baseStatuses = disconnected || request === firstPage
        ? ["unavailable", "unavailable", "unavailable"] : ["unavailable", "ok", "ok"];
      assert.deepEqual(kinds.map(kind => base.layers[kind].status), baseStatuses);
      assertFailedSharedCommit(actual, base, request);
      assert.deepEqual(after.faults, ["commit"]);
    });
  }
}

test("find invalidates the empty memory layer when a commit failure precedes a raw fence failure", async () => {
  function fixture() {
    const result = commitFailureFixture();
    const { storage, hooks, faults } = result;
    hooks.lexicalScore = () => undefined;
    const readVisibleRaw = storage.fence.readVisibleRaw;
    storage.fence.readVisibleRaw = async (...args) => {
      if (faults.length) {
        faults.push("raw fence");
        throw new CoreError("storage_busy");
      }
      return readVisibleRaw(...args);
    };
    return result;
  }

  const before = fixture();
  const after = fixture();
  const base = await legacyFind(before.deps)(scope, query, options);
  const actual = await findMethod(after.deps)(scope, query, options);
  assert.deepEqual(before.faults, ["commit", "raw fence"]);
  assert.equal(base.layers.memory.code, "commit_outcome_unknown");
  assert.equal(base.layers.raw.code, "storage_busy");
  assert.ok(base.cards.length);
  assertFailedSharedCommit(actual, base, options);
  assert.deepEqual(after.faults, ["commit"]);
});
