import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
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

function assertParity(actual, expected) {
  assert.deepEqual(actual, expected);
  assert.ok(serialize(actual).equals(serialize(expected)), "result and cursor bytes match");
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
