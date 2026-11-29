import assert from "node:assert/strict";
import test from "node:test";
import { CoreError } from "@cairn-ink/core";
import { createMemoryService } from "@cairn-ink/core/service";

function registration() {
  const unused = () => assert.fail("Registration called a port");
  return {
    storage: {
      name: "sqlite",
      capabilities: { documentCards: true },
      documentCards: {},
      hashSessionKey: unused,
      uow: { run: unused },
      pause: { get: unused, set: unused },
      snapshot: { stateToken: unused, assertUnchanged: unused },
      fence: { assertVisible: unused },
      recent: { recent: unused },
      memories: { exportPage: unused },
    },
    model: null,
    embedder: null,
    gate: { assertOpen: unused },
    clock: { nowMs: unused, monotonicMs: unused, sha256Hex: unused, hmacHex: unused },
    tokens: { countTokens: unused },
    config: { documentCards: { enabled: true } },
  };
}

test("enabled card capture requires a resolver with hashed storage", () => {
  assert.throws(() => createMemoryService(registration()), {
    name: "CoreError", code: "invalid_input", message: "invalid_input: documentCardSessionKey is required",
  });
});

test("enabled card capture accepts a resolver with hashed storage", () => {
  assert.doesNotThrow(() => createMemoryService({
    ...registration(), documentCardSessionKey: () => assert.fail("Registration called the resolver"),
  }));
});

test("hashed storage accepts a missing resolver when card capture is off", () => {
  const deps = registration();
  assert.doesNotThrow(() => createMemoryService({ ...deps, config: {} }));
  assert.doesNotThrow(() => createMemoryService({ ...deps, config: { documentCards: { enabled: false } } }));
  assert.doesNotThrow(() => createMemoryService({
    ...deps, storage: { ...deps.storage, capabilities: { documentCards: false } },
  }));
  assert.doesNotThrow(() => createMemoryService({
    ...deps, storage: { ...deps.storage, documentCards: undefined },
  }));
});

for (const name of ["memory", "postgres"]) {
  test(`enabled card capture accepts the ${name} storage shape without hashSessionKey`, () => {
    const deps = registration();
    const { hashSessionKey, ...storage } = deps.storage;
    assert.doesNotThrow(() => createMemoryService({ ...deps, storage: { ...storage, name } }));
  });
}

test("a non-function card resolver keeps the existing validation error", () => {
  assert.throws(() => createMemoryService({ ...registration(), documentCardSessionKey: null }),
    error => error instanceof CoreError && error.code === "invalid_input" && error.message === "invalid_input");
});
