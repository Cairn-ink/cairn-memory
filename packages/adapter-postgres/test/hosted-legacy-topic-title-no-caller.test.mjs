import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const adapter = "packages/adapter-postgres/";
const implementation = adapter + "src/certify-legacy-topic-titles.mjs";
const entrypoints = new Set([adapter + "src/index.mjs", adapter + "src/index.d.mts"]);
const ownTests = new Set([
  adapter + "test/hosted-legacy-topic-title-certification.test.mjs",
  adapter + "test/hosted-legacy-topic-title-certification-scale.test.mjs",
  adapter + "test/hosted-legacy-topic-title-no-caller.test.mjs",
]);
const publicExport = 'export { certifyPostgresLegacyTopicTitles } from "./certify-legacy-topic-titles.mjs";';
const reference = /certifyPostgresLegacyTopicTitles|certify-legacy-topic-titles/;

async function* sources(directory) {
  for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
    const file = `${directory}/${entry.name}`;
    if (entry.isDirectory() && !["node_modules", ".git"].includes(entry.name)) {
      yield* sources(file);
    } else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx|json|sh|sql)$/.test(entry.name)) {
      yield file;
    }
  }
}

test("only the Postgres adapter exports hosted title certification and only its own tests call it", async () => {
  const violations = [];
  for (const directory of ["packages", "packaging"]) {
    for await (const file of sources(directory)) {
      if (ownTests.has(file)) continue;
      let source = await readFile(path.join(root, file), "utf8");
      if (entrypoints.has(file)) {
        assert.ok(source.split("\n").includes(publicExport), `Missing public export in ${file}`);
        source = source.replace(publicExport, "");
      }
      if (file === implementation) {
        source = source.replace("export async function certifyPostgresLegacyTopicTitles(", "");
      }
      if (reference.test(source)) violations.push(file);
    }
  }
  assert.deepEqual(violations, []);
});
