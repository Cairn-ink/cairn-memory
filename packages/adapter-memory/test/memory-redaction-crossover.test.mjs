import { test } from "node:test";
import { checkCrossover, crossoverPaths } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

for (const fingerprintKey of [false, true]) {
  for (const path of crossoverPaths) {
    for (const legacy of [true, false]) {
      test(`${path} suppresses replay of ${legacy ? "legacy" : "masked"} text (keyed: ${fingerprintKey})`, async () => {
        const storage = createMemoryAdapter({ capabilities: { fingerprintKey } });
        await checkCrossover(storage, path, legacy);
      });
    }
  }
}
