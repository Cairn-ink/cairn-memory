// Memory-adapter cells of the withdrawn-reply suite (moved from packages/core/test so that
// CI's core step, which runs before adapter-memory is installed, does not load this adapter).
import test from "node:test";
import { createMemoryAdapter } from "../src/index.mjs";
import { aliasTodo, checkAlias, checkFinishRace, checkLegacy, checkWithdrawal, finishCases, identityTodo, legacyCuts }
  from "../../core/test/helpers/capture-withdrawn-reply.mjs";

for (const timing of ["embedding", "commit", "Raw fallback"]) for (const alias of [false, true]) {
  test(`Memory withdrawal / ${timing} / ${alias ? "alias" : "receipt only"}`, async () => {
    const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
    const stored = async () => (await storage.harness.dump())[0].rows
      .flatMap(({ row: { id, text } }) => text === null ? [] : [{ id, text }]);
    await checkWithdrawal({ storage, owner: "fixture", reopen: async () => storage, stored },
      "no earlier Raw", alias, timing);
  });
}

for (const scenario of finishCases) {
  test("Memory finish / " + scenario, async () => {
    const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
    await checkFinishRace({ storage, owner: "fixture",
      stored: async () => (await storage.harness.dump())[0].rows.map(({ row }) => row) }, scenario);
  });
}

async function memoryFixture() {
  const storage = createMemoryAdapter({ capabilities: { rawArchive: true } });
  const stored = async () => (await storage.harness.dump())[0].rows
    .flatMap(({ row: { id, text } }) => text === null ? [] : [{ id, text }]);
  return { reopen: async () => storage, stored };
}

for (const scenario of ["oracle", "reuse"]) {
  test("Memory / " + scenario, { todo: aliasTodo }, async t => {
    const { reopen, stored } = await memoryFixture();
    await checkAlias({ storage: await reopen(), owner: "fixture", stored, reopen }, scenario);
  });
}

for (const scenario of ["legacy", "reopen"]) for (const cut of legacyCuts) {
  test(`Memory / ${scenario} / ${cut}`, { todo: identityTodo }, async t => {
    const { reopen, stored } = await memoryFixture();
    await checkLegacy({ storage: await reopen(), owner: "fixture", stored,
      reopen: scenario === "reopen" ? reopen : undefined }, cut);
  });
}
