import { test } from "node:test";
import { checkCrossover, crossoverPaths } from "../../core/test/helpers/memory-redaction-scenarios.mjs";
import { captureFixture } from "./capture-fixtures.mjs";

for (const path of crossoverPaths) {
  for (const legacy of [true, false]) {
    test(`${path} suppresses replay of ${legacy ? "legacy" : "masked"} text`, async t => {
      const fixture = await captureFixture();
      t.after(() => fixture.close());
      await checkCrossover(fixture.adapter, path, legacy);
    });
  }
}
