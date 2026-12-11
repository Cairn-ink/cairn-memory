import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { assertAdapterCapabilities, capabilities, CAPABILITIES, OPTIONAL_PORTS } from "../src/capabilities.mjs";

const source = new Map([
  ["@cairn-ink/core", "../src/index.mjs"],
  ["@cairn-ink/core/routing", "../src/routing/index.mjs"],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    const path = source.get(specifier);
    return nextResolve(path ? new URL(path, import.meta.url).href : specifier, context);
  },
});
const [{ createMemoryAdapter }, { openSqliteAdapter }] = await Promise.all([
  import("../../adapter-memory/src/index.mjs"), import("../../adapter-sqlite/src/index.mjs"),
]).finally(() => resolver.deregister());

const unavailable = { code: "capability_unavailable" };

test("Raw correction flag and port are registered together", () => {
  assert.ok(CAPABILITIES.includes("rawCorrections"));
  assert.equal(OPTIONAL_PORTS.rawCorrections, "rawCorrections");
  const raw = {};
  const rawCorrections = {};
  const disabled = capabilities({ rawArchive: true });
  const enabled = capabilities({ rawArchive: true, rawCorrections: true });
  assert.equal(disabled.rawCorrections, false);
  assert.doesNotThrow(() => assertAdapterCapabilities({ capabilities: disabled, raw }));
  assert.doesNotThrow(() => assertAdapterCapabilities({ capabilities: enabled, raw, rawCorrections }));
  assert.throws(() => assertAdapterCapabilities({ capabilities: enabled, raw }), unavailable);
  assert.throws(() => assertAdapterCapabilities({ capabilities: disabled, raw, rawCorrections }), unavailable);
  assert.throws(() => assertAdapterCapabilities({ capabilities: capabilities({ rawCorrections: true }), rawCorrections }), unavailable);
});

test("memory enables Raw corrections only when Raw archive is enabled", () => {
  assert.throws(() => createMemoryAdapter({ rawCorrections: true }), unavailable);
  const adapter = createMemoryAdapter({ rawCorrections: true, capabilities: { rawArchive: true } });
  assert.equal(adapter.capabilities.rawCorrections, true);
  assert.equal(typeof adapter.rawCorrections.write, "function");
  assert.equal(createMemoryAdapter().rawCorrections, undefined);
});

test("SQLite reports Raw corrections disabled", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "raw-corrections-"));
  let adapter;
  t.after(async () => {
    await adapter?.close();
    await rm(dir, { force: true, recursive: true });
  });
  adapter = await openSqliteAdapter(join(dir, "memory.db"));
  assert.equal(adapter.capabilities.rawCorrections, false);
  assert.equal(adapter.rawCorrections, undefined);
});
