import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const compiler = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const fixture = fileURLToPath(new URL("./fixtures/public-evidence-readers.mts", import.meta.url));

for (const skipLibCheck of [true, false]) {
  test(`public evidence reader types with skipLibCheck ${skipLibCheck}`, () => {
    const result = spawnSync(process.execPath, [
      compiler, "--ignoreConfig", "--noEmit", "--strict", "--module", "NodeNext", "--target", "ES2022",
      // Other public exports still rely on JavaScript inference when checking dependencies.
      "--allowJs", String(!skipLibCheck), "--skipLibCheck", String(skipLibCheck), fixture,
    ], { encoding: "utf8" });

    assert.ifError(result.error);
    assert.equal(result.status, 0, `tsc exited ${result.status}\n${result.stdout}${result.stderr}`);
  });
}
