import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, readFile, chmod, lstat, symlink, unlink, rm, appendFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createTestWorkspace } from "../../../tools/testing/workspace.mjs";
import { harness as portableHarness, row as transcriptRow } from '../../../plugins/cairn-memory/test/capture-window-harness.mjs';
import { privateWrite } from "../private-state.mjs";
import {
  probeClaudeFacts,
  resolveClaudeBinding,
  initializePairing,
  completePairing,
  resetIdentity,
} from "../pairing.mjs";
import { setPaused, readControlState } from "../control-state.mjs";

const plan = await readFile(
  new URL("../../../docs/plans/codex-client.md", import.meta.url),
  "utf8",
);
const section = plan
  .split("<!-- claude-resolution-table:start -->")[1]
  .split("<!-- claude-resolution-table:end -->")[0];
const defaultsEnd = section.indexOf("}", section.indexOf("{")) + 1;
const defaults = JSON.parse(section.slice(section.indexOf("{"), defaultsEnd));
const rows = section
  .split("\n")
  .filter((line) => line.startsWith("|"))
  .slice(2)
  .map((line) => {
    const [id, parity, rule, facts, expect, golden] = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const read = (value) => JSON.parse(value.slice(1, -1));
    assert.ok(["yes", "no"].includes(parity), `${id}: invalid parity`);
    return {
      id,
      parity: parity === "yes",
      rule,
      facts: read(facts),
      expect: read(expect),
      golden: golden === "—" ? undefined : golden.slice(1, -1),
    };
  });
const schema = {
  creator: ["claude", "codex", "invalid", "unreadable"],
  home: ["usable", "dev-null", "file", "unsearchable"],
  coord: [
    "absent",
    "readable",
    "degraded",
    "foreign",
    "empty-unsafe",
    "file",
    "missing-parent",
    "unlistable",
  ],
  registration: ["none", "self-active", "self-retired", "other", "other-retired"],
  shared: ["none", "ready", "pending"],
  delivery: ["none", "wrong", "match"],
  profile: ["default"],
  profileMode: [755],
  markerState: ["unknown"],
  keyState: ["unknown"],
  pluginData: ["absolute", "trailing", "relative", "empty", "relative-pair-root"],
  default: [
    "empty",
    "key",
    "legacy",
    "retired",
    "file",
    "unreadable",
    "marker-directory",
    "missing-parent",
  ],
  defaultKey: ["valid", "garbage", "directory"],
  localMarker: ["absent", "valid", "invalid", "permissions"],
  bound: ["shared", "reset", "default"],
  bindingHistory: ["valid", "invalid", "permissions", "mismatch"],
  registeredFingerprint: ["mismatch"],
  durableRootHistory: [true, false, "invalid"],
  resetKind: ["claude-default", "codex-default", "claude-custom", "codex-custom"],
  platform: ["linux", "win32"],
  ...Object.fromEntries(
    [
      "profileKey",
      "profileRetired",
      "boundKey",
      "boundRetired",
      "codex",
      "codexSame",
      "paused",
      "resetPending",
      "boundPermissions",
      "boundInvalid",
      "recordMismatch",
      "stateMismatch",
      "argumentConflict",
      "codexDefault",
      "sharedMarker",
      "resetDestination",
      "recordedPairRoot",
      "recordedClientFingerprint",
      "profileAliasRepoint",
    ].map((name) => [name, [true, false]]),
  ),
};
function validateFacts(facts) {
  for (const [key, value] of Object.entries(facts)) {
    assert.ok(Object.hasOwn(schema, key), `unknown fact: ${key}`);
    assert.ok(schema[key].includes(value), `invalid fact: ${key}=${value}`);
  }
}
validateFacts(defaults);
const goldenFixture = JSON.parse(
  await readFile(new URL("./fixtures/claude-hosted-3a1c17d9.json", import.meta.url), "utf8"),
);
assert.ok(rows.length > 0);
assert.equal(new Set(rows.map((row) => row.id)).size, rows.length);
for (const row of rows) {
  validateFacts(row.facts);
  if (row.parity) {
    assert.ok(row.golden, `${row.id}: parity needs a golden link`);
    assert.deepEqual(
      goldenFixture.standalone
        .filter((v) => v.mode === row.golden)
        .map((v) => v.entry)
        .sort(),
      ["hook", "launch-capture"],
      `${row.id}: golden link`,
    );
  } else assert.equal(row.golden, undefined);
}
test("decision table schema rejects unknown facts and invalid values", () => {
  assert.throws(() => validateFacts({ pasued: true }), /unknown fact/);
  assert.throws(() => validateFacts({ paused: "true" }), /invalid fact/);
  assert.throws(() => validateFacts({ localMarker: "vaild" }), /invalid fact/);
});
const table = { defaults, rows };
const hook = fileURLToPath(
  new URL("../../../plugins/cairn-memory/scripts/hook.mjs", import.meta.url),
);
const exists = async (path) => {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
};
async function seed(root, digit) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(
    join(root, "project-key"),
    `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}\n`,
    { mode: 0o600 },
  );
}
for (const row of table.rows) {
  test(`decision table ${row.id}: ${row.rule}`, async (t) => {
    const f = { ...table.defaults, ...row.facts };
    const workspace = createTestWorkspace(t, { prefix: "cx2-table-" });
    let home = join(workspace.path, "home");
    if (f.home === "dev-null") home = "/dev/null";
    else if (f.home === "file") await writeFile(home, "synthetic HOME file");
    else {
      await mkdir(home, { mode: 0o700 });
      if (f.home === "unsearchable") {
        workspace.defer(() => chmod(home, 0o700));
        await chmod(home, 0);
      }
    }
    const defaultRoot = join(home, ".cairn-memory");
    const profile =
      f.profile === "default" || f.pluginData === "relative-pair-root"
        ? defaultRoot
        : f.pluginData === "empty"
          ? workspace.path
          : join(workspace.path, "profile");
    const pluginData =
      f.pluginData === "relative-pair-root"
        ? "missing/../home/.cairn-memory"
        : f.pluginData === "relative"
          ? "profile"
          : f.pluginData === "empty"
            ? ""
            : f.pluginData === "trailing"
              ? profile + "/"
              : profile;
    if (f.profileMode) await mkdir(profile, { mode: parseInt(String(f.profileMode), 8) });
    const bound = f.bound === "default" ? defaultRoot : join(home, f.bound);
    const roots = { profile, default: defaultRoot, bound };
    if (f.profileKey) await seed(profile, "1");
    if (f.profileRetired) await privateWrite(join(profile, "retired"), "{}");
    if (["key", "legacy", "retired"].includes(f.default)) await seed(defaultRoot, "2");
    if (["legacy", "retired"].includes(f.default))
      await privateWrite(join(defaultRoot, "sessions", "a".repeat(64) + ".json"), '{"offset":1}');
    if (f.defaultKey !== "valid") {
      await rm(join(defaultRoot, "project-key"));
      if (f.defaultKey === "garbage") await writeFile(join(defaultRoot, "project-key"), "garbage");
      else await mkdir(join(defaultRoot, "project-key"));
    }
    if (f.resetDestination) await setPaused(defaultRoot, true);
    if (f.sharedMarker) await privateWrite(join(defaultRoot, "paired-root"), "{}");
    if (f.default === "retired") await privateWrite(join(defaultRoot, "retired"), "{}");
    if (f.default === "file") await writeFile(defaultRoot, "unrelated file");
    if (f.default === "unreadable") {
      await mkdir(defaultRoot);
      workspace.defer(() => chmod(defaultRoot, 0o700));
      await chmod(defaultRoot, 0);
    }
    if (f.default === "marker-directory")
      await mkdir(join(defaultRoot, "retired"), { recursive: true });
    if (f.default === "missing-parent")
      await symlink(join(workspace.path, "missing", "root"), defaultRoot);
    if (f.localMarker !== "absent")
      await privateWrite(
        join(profile, ".cairn-memory-profile", "legacy.json"),
        ["valid", "permissions"].includes(f.localMarker)
          ? JSON.stringify({
              version: 1,
              profileRoot: profile,
              root: defaultRoot,
            })
          : "{",
      );
    if (f.localMarker === "permissions") {
      const directory = join(profile, ".cairn-memory-profile");
      workspace.defer(() => chmod(directory, 0o700));
      await chmod(directory, 0);
    }
    const coordination = join(home, ".cairn-memory-clients");
    if (f.durableRootHistory)
      await privateWrite(
        join(home, ".cairn-memory-profile/binding.json"),
        f.durableRootHistory === "invalid"
          ? "{"
          : JSON.stringify({
              version: 1,
              profileRoot: home,
              root: defaultRoot,
              fingerprint: "a".repeat(64),
              roots: [{ root: defaultRoot, fingerprint: "a".repeat(64) }],
            }),
      );
    const install = { version: 1, clients: {} };
    if (f.registration !== "none") {
      const binding = {
        root: bound,
        profileRoot: f.registration.startsWith("other")
          ? join(workspace.path, "other-profile")
          : profile,
        state: "established",
      };
      if (f.registration.endsWith("retired")) install.retired = [{ claude: binding }];
      else install.clients.claude = binding;
      if (f.boundKey) await seed(bound, "3");
      if (f.boundPermissions) await chmod(bound, 0o755);
      if (f.boundInvalid) await writeFile(join(bound, "project-key"), "invalid");
      if (f.boundRetired) await privateWrite(join(bound, "retired"), "{}");
    }
    if (f.codex)
      install.clients.codex = {
        root: f.codexSame ? profile : f.codexDefault ? defaultRoot : join(home, "codex"),
        state: "established",
      };
    const creatorRoot =
      f.creator === "claude" || f.creator === "invalid"
        ? profile
        : f.codex
          ? install.clients.codex.root
          : defaultRoot;
    if (f.creator || f.codex) {
      if (!(await exists(join(creatorRoot, "project-key")))) await seed(creatorRoot, "4");
      const creatorKey = (await readFile(join(creatorRoot, "project-key"), "utf8")).trim();
      await privateWrite(
        join(creatorRoot, "created-by"),
        f.creator === "invalid"
          ? "{"
          : JSON.stringify({
              version: 1,
              client: f.creator === "unreadable" ? "codex" : f.creator ?? "codex",
              fingerprint: createHmac("sha256", creatorKey)
                .update("cairn-memory:binding:v1")
                .digest("hex"),
            }),
      );
    }
    if (f.creator === "unreadable") await chmod(join(creatorRoot, "created-by"), 0o644);
    if (f.resetPending) install.resetPending = { root: bound, client: "claude" };
    if (f.shared !== "none") {
      install.shared = {
        id: "synthetic",
        root: bound,
        policy: "initialize-shared",
        initialized: true,
        ready: f.shared === "ready",
      };
      install.clients.codex = { root: bound, state: "established" };
    }
    if (f.recordedClientFingerprint) install.clients.claude.fingerprint = "a".repeat(64);
    if (f.registeredFingerprint)
      install.clients.claude.fingerprint = createHmac("sha256", "different synthetic key")
        .update("cairn-memory:binding:v1")
        .digest("hex");
    if (["readable", "degraded", "foreign"].includes(f.coord)) {
      await privateWrite(join(coordination, "install.json"), JSON.stringify(install));
      if (f.shared !== "none")
        await privateWrite(
          join(coordination, "pairing.json"),
          JSON.stringify({
            version: 1,
            id: f.recordMismatch ? "mismatch" : "synthetic",
            root: bound,
            policy: "initialize-shared",
            participants: ["claude", "codex"],
          }),
        );
      if (f.coord === "degraded") await chmod(coordination, 0o755);
    }
    if (f.coord === "unlistable") {
      await mkdir(coordination, { mode: 0o700 });
      workspace.defer(() => chmod(coordination, 0o700));
      await chmod(coordination, 0);
    }
    if (f.coord === "empty-unsafe") await mkdir(coordination, { mode: 0o755 });
    if (f.coord === "file") await writeFile(coordination, "not Cairn coordination");
    if (f.coord === "missing-parent")
      await symlink(join(workspace.path, "missing", "coordination"), coordination);
    if (f.resetKind) {
      await rm(coordination, { recursive: true, force: true });
      const destination = f.resetKind.endsWith("default") ? defaultRoot : bound;
      const setup = {
        home,
        root: join(home, "old-pair"),
        env: { HOME: home, CLAUDE_PLUGIN_DATA: profile },
        temporary: workspace.path,
        hostsStopped: true,
        standardClaudeOrigin: true,
        consent: { claude: true, codex: true },
        configured: { claude: true, codex: true },
      };
      await initializePairing(setup);
      await completePairing(setup);
      await resetIdentity({
        ...setup,
        root: destination,
        primaryClient: f.resetKind.split("-")[0],
        confirmIdentityReset: true,
      });
      await rm(coordination, { recursive: true, force: true });
      if (f.coord === "readable") await mkdir(coordination, { mode: 0o700 });
      if (f.coord === "file") await writeFile(coordination, "unrelated");
    } else if (f.bindingHistory) {
      if (!(await exists(join(bound, "project-key")))) await seed(bound, "3");
      const key = (await readFile(join(bound, "project-key"), "utf8")).trim();
      const fingerprint = createHmac("sha256", key).update("cairn-memory:binding:v1").digest("hex");
      const directory = join(profile, ".cairn-memory-profile");
      await privateWrite(
        join(directory, "binding.json"),
        f.bindingHistory === "invalid"
          ? "{"
          : JSON.stringify({
              version: 1,
              profileRoot: profile,
              root: bound,
              fingerprint: f.bindingHistory === "mismatch" ? "f".repeat(64) : fingerprint,
            }),
      );
      if (f.bindingHistory === "permissions") {
        workspace.defer(() => chmod(directory, 0o700));
        await chmod(directory, 0);
      }
    }
    let switchedAlias;
    if (f.profileAliasRepoint) {
      await rm(coordination, { recursive: true, force: true });
      const oldProfile = join(workspace.path, "old-profile");
      await mkdir(oldProfile, { mode: 0o700 });
      switchedAlias = join(workspace.path, "host-profile");
      await symlink(oldProfile, switchedAlias);
      const setup = {
        home,
        root: bound,
        claudeProfileRoot: switchedAlias,
        env: { HOME: home, CLAUDE_PLUGIN_DATA: switchedAlias },
        standardClaudeOrigin: true,
        hostsStopped: true,
        consent: { claude: true, codex: true },
        configured: { claude: true, codex: true },
        adopt: true,
      };
      await initializePairing(setup);
      await completePairing(setup);
      await unlink(switchedAlias);
      await symlink(profile, switchedAlias);
      roots.profile = switchedAlias;
    }
    const selected = row.expect.root && roots[row.expect.root];
    if (f.paused) await setPaused(selected || defaultRoot, true);
    const preservedPause = f.resetDestination && (await readControlState(defaultRoot));
    const requests = [];
    const server = createServer((req, res) => {
      if (req.url === "/api/memory/pause-state") {
        req.resume(); res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ paused: false, generation: 0, enforced: true })); return;
      }
      let bytes = "";
      req.on("data", (chunk) => (bytes += chunk));
      req.on("end", () => {
        requests.push(JSON.parse(bytes));
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"memories":[]}');
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    workspace.defer(() => new Promise((resolve) => server.close(resolve)));
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
      CAIRN_TEST_REAL_HOME: process.env.CAIRN_TEST_REAL_HOME,
      CLAUDE_PLUGIN_DATA: switchedAlias ?? (f.profile === "default" ? undefined : pluginData),
      CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: "true", CLAUDE_PLUGIN_OPTION_API_TOKEN: "synthetic",
      CLAUDE_PLUGIN_OPTION_TELEMETRY: "false",
      CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    };
    if (f.delivery !== "none")
      env.CLAUDE_PLUGIN_OPTION_PAIRING_RECORD =
        f.delivery === "wrong" ? join(workspace.path, "wrong") : join(coordination, "pairing.json");
    if (f.stateMismatch) env.CAIRN_MEMORY_STATE_DIR = join(workspace.path, "wrong-state");
    if (f.platform === "win32" || f.coord === "foreign") {
      const preload = join(workspace.path, "platform.mjs");
      await writeFile(
        preload,
        f.platform === "win32"
          ? 'Object.defineProperty(process, "platform", { value: "win32" }); process.getuid = undefined;'
          : "const uid = process.getuid(); process.getuid = () => uid + 1;",
      );
      env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --import=${JSON.stringify(preload)}`;
    }
    if (f.markerState === "unknown") {
      await mkdir(profile, { recursive: true, mode: 0o700 });
      workspace.defer(() => chmod(profile, 0o700));
      await chmod(profile, 0);
    }
    if (f.keyState === "unknown") {
      await seed(profile, "1");
      await chmod(join(profile, "project-key"), 0);
      // A stat alone is present, but reading is unknown.
    }
    const uid = process.getuid;
    let facts;
    const previousCwd = process.cwd();
    try {
      process.chdir(workspace.path);
      if (f.coord === "foreign") process.getuid = () => uid() + 1;
      facts = await probeClaudeFacts({
        home,
        temporary: workspace.path,
        env,
        pairingRecord: f.argumentConflict ? join(workspace.path, "argument") : undefined,
        ...(f.platform === "win32" ? { liveness: { platform: "win32" } } : {}),
      });
    } finally {
      process.getuid = uid;
      process.chdir(previousCwd);
    }
    if (f.recordedPairRoot) assert.equal(facts.profileIsRecordedPairRoot, true);
    const beforeFacts = structuredClone(facts);
    const decision = resolveClaudeBinding(facts);
    assert.deepEqual(facts, beforeFacts, "pure decision does not mutate facts");
    assert.equal(
      decision.root,
      row.expect.root === "profile" &&
        ["relative", "empty", "relative-pair-root"].includes(f.pluginData)
        ? pluginData
        : selected || undefined,
    );
    assert.equal(
      facts.pluginRootAbsolute,
      !["relative", "empty", "relative-pair-root"].includes(f.pluginData),
    );
    if (!facts.pluginRootAbsolute) assert.notEqual(decision.register, true);
    if (Object.hasOwn(row.expect, "register"))
      assert.equal(!!decision.register, row.expect.register, `${row.id} registration effect`);
    for (const key of ["enabled", "createKey", "status", "detail"])
      assert.equal(decision[key], row.expect[key], `${row.id} ${key}`);
    const keys = [...new Set(Object.values(roots))].map((root) => join(root, "project-key"));
    const beforeKeys = await Promise.all(keys.map(exists));
    const installBefore = await readFile(join(coordination, "install.json"), "utf8").catch(
      () => undefined,
    );
    const run = (action) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            hook,
            action,
            ...(f.argumentConflict ? ["--pairing-record", join(workspace.path, "argument")] : []),
          ],
          {
            env,
            cwd: workspace.path,
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let stdout = "",
          stderr = "";
        child.stdout.on("data", (data) => (stdout += data));
        child.stderr.on("data", (data) => (stderr += data));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(
          JSON.stringify({
            cwd: "/synthetic/table",
            prompt: "synthetic recall",
          }),
        );
      });
    // Windows uses validated process-local observations; POSIX still requires
    // a verified PID namespace and owner for the shared pause-publication lock.
    const hostedAvailable = f.coord !== "foreign";
    const expectedRequests = hostedAvailable ? row.expect.requests : 0;
    assert.equal((await run("recall")).code, 0);
    assert.equal(requests.length, expectedRequests, "exact request count");
    if (preservedPause) assert.deepEqual(await readControlState(defaultRoot), preservedPause);
    const afterKeys = await Promise.all(keys.map(exists));
    assert.equal(
      afterKeys.filter((value, i) => value && !beforeKeys[i]).length,
      hostedAvailable && row.expect.mint ? 1 : 0,
      "exact number of minted project keys",
    );
    const status = await run("status");
    assert.equal(status.code, 0);
    assert.match(
      status.stdout,
      new RegExp(
        ["single", "paired"].includes(row.expect.status)
          ? f.paused
            ? "paused"
            : "active"
          : row.expect.status,
      ),
    );
    assert.equal((await run("pause")).code, row.expect.enabled ? 0 : 1);
    await run("recall");
    assert.equal(requests.length, expectedRequests, "pause or disabled gate suppresses recall");
    assert.equal((await run("resume")).code, row.expect.enabled ? 0 : 1);
    await run("recall");
    assert.equal(
      requests.length,
      hostedAvailable ? row.expect.requests + (row.expect.resumeRequests ?? (row.expect.enabled ? 1 : 0)) : 0,
    );
    if (row.expect.enabled && requests.length) {
      const key = (await readFile(join(selected, "project-key"), "utf8")).trim();
      const id = createHmac("sha256", key).update("/synthetic/table").digest("hex");
      assert.ok(requests.every((request) => request.project_id === id));
    } else if (f.paused) assert.equal((await readControlState(defaultRoot)).paused, true);
    if (row.expect.register === false)
      assert.equal(
        await readFile(join(coordination, "install.json"), "utf8").catch(() => undefined),
        installBefore,
        "sharing/refusal never writes install metadata",
      );
  });
}

const portableActive = { paused: false, generation: 0, enforced: true };
for (const [name, observation] of [
  ['paused', { ...portableActive, paused: true, generation: 1 }],
  ['invalid', { ...portableActive, generation: -1 }],
  ['unenforced', { ...portableActive, enforced: false }],
  ['unavailable', {}],
]) test(`native Windows ${name} observation permits only its GET and keeps local identity private`, async t => {
  const keyExists = [];
  for (const portable of [true, false]) {
    const mode = portable ? 'Windows' : 'POSIX';
    const f = await portableHarness(t, { portable, pauseState: () => observation });
    await f.write('');
    await f.run('start-boundary');
    await f.run('recall');
    assert.deepEqual(f.requests.map(({ method, url }) => [method, url]),
      [['GET', '/api/memory/pause-state']],
      `${mode}: denied observation permits only its own GET; no other network requests`);
    if (portable) {
      const state = await f.state();
      assert.equal(Object.hasOwn(state, 'hostedGeneration'), false);
      assert.equal(Object.hasOwn(state, 'hostedTarget'), false);
    }
    const keyPath = join(f.dataDir, 'project-key');
    keyExists.push(await exists(keyPath));
    if (keyExists.at(-1)) {
      const key = (await readFile(keyPath, 'utf8')).trim();
      assert.match(key, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
      const identities = [key, createHash('sha256').update(key).digest('hex'),
        createHmac('sha256', key).update('/synthetic/project').digest('hex')];
      for (const request of f.requests) {
        const received = JSON.stringify(request);
        for (const identity of identities)
          assert.equal(received.includes(identity), false,
            `${mode}: denied observation transmits no project key or derived identity in URL, headers or body`);
      }
    }
  }
  assert.equal(keyExists[0], keyExists[1], 'Windows local project-key existence matches POSIX hosted mode');
});

test('native Windows first-prompt authority covers only bytes after the prompt snapshot', async t => {
  let observations = 0;
  const f = await portableHarness(t, { portable: true,
    pauseState: () => { observations++; return portableActive; } });
  await f.write(''); await f.run('start-boundary');
  const prefix = transcriptRow('before-first-prompt');
  await appendFile(f.transcript, prefix);
  await f.run('recall');
  assert.equal(observations, 1, 'recall takes its own fresh observation');
  assert.equal(f.recalls.length, 1, 'valid active Windows recall dispatches');
  const state = await f.state();
  assert.equal(state.hostedGeneration, 0);
  assert.match(state.hostedTarget, /^[a-f0-9]{64}$/u);
  assert.equal(state.offset, Buffer.byteLength(prefix), 'first-prompt byte fence');
  await appendFile(f.transcript, transcriptRow('after-first-prompt'));
  await f.run('capture');
  assert.equal(f.captures.length, 1, 'first turn actually captured');
  assert.deepEqual(f.captures[0].messages.map(message => message.id), ['after-first-prompt']);
});
