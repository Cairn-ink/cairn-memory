// Checks the packaged local CLI argument boundary, MCP save and correction
// calls and hook input to wire identity. Legacy addresses may pass cutover.
// Check literal module edges to both copies of the SQLite planner in JS
// sources, including re-exports, dynamic imports and require. Computed paths
// and third-party dependencies are outside this check. In the shared core and
// both deferred adapters reject literal reserved addresses without a proven
// MCP client and correction calls supplying options. Dynamic addresses passed
// directly by third-party service callers are outside this boundary.
// This does not run an installer, a provider, or the cloud repository. Check
// the cloud's own callers manually before every engine repin. Low-level
// adapter ports intentionally accept arbitrary addresses for compatibility.
// Deferral premise: no path moves receipts from a local SQLite store into
// Postgres or the cloud; local and cloud modes never migrate data between
// each other. If such a path is ever added, the Postgres and memory adapters
// can receive this data and their deferred cases stop being safe to defer.
// Scope: local entry points only. The plugin hook forwards host session ids
// unchanged, so a host-chosen reserved session reaches these callers as-is.
// Hosted forwarding is checked in the cloud repository, not here; hosted
// deployments recount their reserved-session callers before an engine repin.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { explicitSaveAlias } from "@cairn-ink/core/routing";
import { parse } from "../../../tools/testing/vendor/acorn/acorn.mjs";
import { callTool } from "../../../packaging/core-local/wire-tools.mjs";
import { hookSelection } from "../../../packaging/core-local/capture-input.mjs";
import { loadIdentity } from "../../../packaging/core-local/capture-state.mjs";

const root = new URL("../../../", import.meta.url);
const sessionId = "mcp-save:manual", client = "codex";
const scope = { owner: "local", namespace: null };
function check(address) {
  assert.notEqual(explicitSaveAlias(address), "mcp", "reserved address accepted for " + address.client);
}
for (const cmd of [[], ["import"], ["capture"], ["raw", "import"], ["raw", "capture"]]) {
  test("local CLI rejects a reserved session with " + (cmd.join(" ") || "stdio"), () => {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("packaging/core-local/cli.mjs", root)),
      ...cmd, "--session", sessionId, "--client", client], { encoding: "utf8" });
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/);
  });
}
for (const name of ["remember_memory", "correct_memory"]) {
  test(name + " assigns local provenance", async () => {
    let captured;
    const invoke = async (...args) => { captured = args.at(-1).receipt; return { status: "paused" }; };
    await callTool({ save: invoke, correct: invoke }, scope, {}, name,
      { client, sessionId, memoryId: "note", expectedRevision: 1, content: "A note." });
    assert.ok(captured);
    check(captured);
  });
}
for (const client of ["codex", "claude-code"]) {
  test(client + " hook writes a derived wire ID", async t => {
    const stateRoot = mkdtempSync(join(tmpdir(), "wire-"));
    t.after(() => rmSync(stateRoot, { recursive: true, force: true }));
    const identityKeyPath = join(stateRoot, "fixture");
    writeFileSync(identityKeyPath, "a".repeat(64), { mode: 0o600 });
    const input = hookSelection({ hook_event_name: "Stop", session_id: sessionId,
      transcript_path: join(stateRoot, "synthetic") }, "Stop", client);
    const identity = await loadIdentity({ stateRoot, identityKeyPath, authority: { ...scope, client } }, input, { check() {} });
    check({ client, sessionId: identity.wireSessionId });
  });
}
test("only SQLite migration modules import the legacy planner", () => {
  const migration = "packages/adapter-sqlite/src/migrate/";
  const roots = [migration, "packages/setup/runtime/cutover/files/" + migration];
  const importers = new Set();
  function inspect(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (/held|sealed|untouched|withheld|a89|credential|^\.|^node_modules$/i.test(entry.name)) continue;
      const url = new URL(entry.name, dir);
      if (entry.isDirectory()) inspect(new URL(url.href + "/"));
      if (!entry.isFile() || !/\.[cm]?js$/.test(entry.name)) continue;
      const source = readFileSync(url, "utf8");
      if (!source.includes("plan.mjs") && !source.includes("planMigration")) continue;
      walk(parse(source, { sourceType: "module", ecmaVersion: "latest" }), node => {
        const arg = node.type === "CallExpression" && node.callee.name === "require"
          ? node.arguments[0] : node.source;
        const spec = arg?.type === "Literal" ? arg.value : arg?.quasis?.length === 1 && arg.quasis[0].value.cooked;
        if (typeof spec !== "string" || !new URL(spec, url).pathname.endsWith("/" + migration + "plan.mjs")) return;
        importers.add(url.href.slice(root.href.length));
      });
    }
  }
  inspect(root);
  assert.deepEqual([...importers].sort(), roots.flatMap(dir => [dir + "index.mjs", dir + "placement.mjs"]).sort());
});

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  visit(node);
  for (const value of Object.values(node)) walk(value, visit);
}
function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (/held|sealed|untouched|withheld|a89|credential|^\.env/i.test(entry.name)) continue;
    const url = new URL(entry.name, dir);
    if (entry.isDirectory()) scan(new URL(url.href + "/"));
    if (!entry.name.endsWith(".mjs")) continue;
    const ast = parse(readFileSync(url, "utf8"), { sourceType: "module", ecmaVersion: "latest" });
    const names = new Set(["correct"]);
    walk(ast, n => {
      if (n.type === "Property" && n.key.name === "correct" && n.value.type === "Identifier") names.add(n.value.name);
      if (n.type === "VariableDeclarator" && n.init?.property?.name === "correct") names.add(n.id.name);
    });
    walk(ast, n => {
      if (n.type === "ObjectExpression") {
        const field = key => n.properties.find(p => (p.key?.name ?? p.key?.value) === key)?.value;
        const session = field("sessionId") ?? field("session_id");
        const id = session?.type === "Literal" ? session.value : session?.quasis?.[0]?.value.cooked;
        if (typeof id === "string") check({ client: field("client")?.value, sessionId: id });
      }
      if (n.type !== "CallExpression") return;
      const method = n.callee.property?.name ?? n.callee.property?.value ?? n.callee.name;
      if (names.has(method)) assert.ok(n.arguments.length < 6 && !n.arguments.some(a => a.type === "SpreadElement"),
        "Review correction options in " + url.pathname);
    });
  }
}
test("hosted engine avoids reserved non-MCP addresses and correction receipts", () => {
  for (const dir of ["packages/adapter-postgres/src/", "packages/adapter-memory/src/", "packages/core/src/"]) scan(new URL(dir, root));
});
