import { registerHooks } from "node:module";
import test from "node:test";
import { checkRace, races } from "@cairn-ink/conformance/capture-races";

// Access the committed outbox solely for corruption controls. Keep production ports unchanged.
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/adapter-memory/src/unit-of-work.mjs")) return loaded;
    return { ...loaded, source: loaded.source.toString().replace("return { uow, port, dump,",
      "uow.testState = owner => ownerState(owner).committed; return { uow, port, dump,") };
  },
});
const { createMemoryAdapter } = await import("../src/index.mjs").finally(() => hook.deregister());

for (const name of races) test("memory " + name, async () => {
  const storage = createMemoryAdapter({ capabilities: {
    rawArchive: true, documentCards: true, contextRead: true, placement: true, semanticRetrieval: true, inspect: true,
  } });
  await checkRace(name, { storage, owner: "owner", leaseProofs: false, async change(edit) {
    edit(storage.uow.testState("owner").claims.get(JSON.stringify(["capture", "race"])).messages);
  } });
});
