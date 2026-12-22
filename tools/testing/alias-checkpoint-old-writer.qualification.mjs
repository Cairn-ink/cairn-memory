import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { checkpoint, lateClue, lateTurn } from "../../packages/adapter-sqlite/test/alias-checkpoint.mjs";

const dir = mkdtempSync(join(tmpdir(), "prior-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const archive = execFileSync("git", ["archive", "installer-v0.7.7", "packages/adapter-sqlite/src",
  "plugins/cairn-memory/lib/redact.mjs", ":(glob)core/*.mjs", "packages/core/src", "packages/core/package.json"], { maxBuffer: 32 * 1024 ** 2 });
execFileSync("tar", ["-xf", "-", "-C", dir], { input: archive });
const packages = join(dir, "packages");
const adapter = join(packages, "adapter-sqlite");
const imports = join(packages, "node_modules", "@cairn-ink");
mkdirSync(imports, { recursive: true });
symlinkSync(join(packages, "core"), join(imports, "core"));
for (const order of ["receipt last", "forget last"]) {
  for (const forget of [false, true]) {
    test(`checkpoint after older writer, ${order}, ${forget ? "removed" : "control"}`,
      t => checkpoint(t, "old", order, forget, pathToFileURL(join(adapter, "src/index.mjs"))));
  }
}
for (const fenced of [true, false]) {
  const older = pathToFileURL(join(adapter, "src/index.mjs"));
  test(`an old fence resolves when an older writer supplies its client name, ${fenced ? "removed" : "control"}`,
    t => lateClue(t, { writer: "old", fenced }, older));
  test(`a late turn from an older writer in an old fenced session, ${fenced ? "removed" : "control"}`,
    t => lateTurn(t, { writer: "old", fenced }, older));
}
