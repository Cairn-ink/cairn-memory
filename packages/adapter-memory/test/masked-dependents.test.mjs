import { test } from "node:test";
import { clock, exercise, features } from "../../core/test/helpers/masked-dependents.mjs";
import { registerHooks } from "node:module";

// Expose the real stored receipts to the projector without going through the
// memory delivery fence. No selection or verdict is replaced by this probe.
const hook = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (url !== new URL("../src/index.mjs", import.meta.url).href) return loaded;
    const anchor = "const store = createMemoryStore(";
    const source = Buffer.from(loaded.source).toString();
    if (!source.includes(anchor)) throw new Error("Receipt probe missed its adapter factory");
    return { ...loaded, source: source.replace(anchor, `
      options.probe?.(async (tx, scope, ids) => port.read(tx, scope, async getState => {
        const state = getState();
        if (!ids) return [...state.forgottenSources];
        const policy = matchFacts(state.facts, scope, state.forgottenSources);
        const results = [];
        for (const id of ids) {
          const entry = state.rows.get(scope.namespace).get(id);
          if (!entry.receipts.length) throw new Error("Missing stored receipt");
          const shown = [];
          for (const receipt of entry.receipts) {
            const item = await receiptReadSafety(state, scope, receipt, entry.receiptKeys.get(receipt), policy);
            if (item) shown.push(item);
          }
          results.push(shown);
        }
        return results;
      }));
      ${anchor}`) };
  },
});
const { createMemoryAdapter } = await import("../src/index.mjs").finally(() => hook.deregister());

for (const mode of ["maskImport", "keyMaskImport", "maskLate"]) {
  test("memory masked dependents " + mode, async t => {
    const scope = { owner: mode, namespace: null };
    let project;
    const storage = createMemoryAdapter({ probe(read) { project = (tx, ids) => read(tx, scope, ids); }, now: clock.nowMs, capabilities: { ...features,
      documentCardSearch: true, fingerprintKey: mode === "keyMaskImport", rawArchive: true, rawCorrections: true, inspect: true,
    } });
    const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
    await exercise(t, mode, { storage, dump, scope, project,
      rotate: () => storage.harness.setFingerprintSecret("new-fixture-seed"),
      denials: () => storage.uow.run(mode, { readOnly: true }, tx => project(tx)),
    });
  });
}
