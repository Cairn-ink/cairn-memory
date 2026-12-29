// /cairn-memory:pause, resume and status the way Claude Code runs them: the command that stands in
// the skill, from Bash, without the plugin's options. A test that hands those options over proves
// nothing: with them, pausing a memory that Claude Code shares with Codex always worked.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, chmod, mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTestWorkspace } from "../../../tools/testing/workspace.mjs";
import { readControlState } from "../lib/control-state.mjs";
import { completePairing, initializePairing, resolveClient } from "../lib/pairing.mjs";

const plugin = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const windows = process.platform === "win32" && "Codex cannot use Cairn on Windows yet";
const row = (type, id, text) => JSON.stringify({ type, uuid: id, promptId: id, promptSource: "typed",
  timestamp: new Date().toISOString(), message: { role: type, content: text } }) + "\n";

async function computer(t, kind) {
  const workspace = createTestWorkspace(t, { prefix: "shared-controls-" });
  const home = join(workspace.path, "home"), data = join(home, ".claude/plugins/data/cairn-memory-cairn-memory");
  await mkdir(home, { mode: 0o700 });
  await mkdir(data, { recursive: true, mode: 0o700 });
  const site = { paused: false, generation: 0, enforced: true }, requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/api/memory/pause-state") return response.end(JSON.stringify(site));
      requests.push({ url: request.url, body });
      response.end(JSON.stringify(request.url.endsWith("/recall") ? { memories: [] } : { duplicate: false, memoryCount: 1 }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  workspace.defer(() => new Promise((resolve) => server.close(resolve)));
  const bare = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR,
    SystemRoot: process.env.SystemRoot, NODE_OPTIONS: process.env.NODE_OPTIONS,
    CAIRN_TEST_REAL_HOME: process.env.CAIRN_TEST_REAL_HOME };
  let root = data, record;
  if (kind.startsWith("shared")) {
    // What setup does after the person has agreed that both tools use one memory.
    const consent = { claude: true, codex: true };
    const options = { home, temporary: workspace.path, env: { HOME: home, CLAUDE_PLUGIN_DATA: data }, hostsStopped: true,
      consent, standardClaudeOrigin: true, claudeProfileRoot: data, ...(kind.endsWith("folder") ? { root: data } : {}) };
    ({ root, pairingRecord: record } = await initializePairing(options));
    await completePairing({ ...options, configured: consent });
  }
  const codexRoot = join(home, ".codex/cairn-standalone");
  if (kind === "each its own") {
    await mkdir(join(home, ".codex"), { mode: 0o700 });
    const codex = await resolveClient({ client: "codex", home, usesClaude: false, initialize: true, env: { HOME: home },
      root: codexRoot, isolatedCodex: true });
    assert.equal(codex.enabled, true);
  }
  const hooks = { ...bare, CLAUDE_PLUGIN_DATA: data, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: "true",
    CLAUDE_PLUGIN_OPTION_API_TOKEN: "synthetic-token", CLAUDE_PLUGIN_OPTION_TELEMETRY: "false",
    CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    ...(record ? { CLAUDE_PLUGIN_OPTION_PAIRING_RECORD: record } : {}) };
  const run = (args, env, input) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, cwd: home, stdio: ["pipe", "pipe", "pipe"] });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => (text += part));
    child.stdin.on("error", () => {});
    child.stdin.end(input === undefined ? "" : JSON.stringify(input));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, text }));
  });
  const hook = (action, input) => run([join(plugin, "scripts/hook.mjs"), action], hooks, input);
  // The command of the skill itself. Claude Code fills in the two paths and nothing else.
  async function skill(action, ...nodeOptions) {
    const text = await readFile(join(plugin, "skills", action, "SKILL.md"), "utf8");
    const command = /Run `node ([^`]+)` with Bash/.exec(text)?.[1]
      .replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin).replaceAll("${CLAUDE_PLUGIN_DATA}", data);
    assert.ok(command && !command.includes("${"), "a value that Claude Code does not fill in");
    return run([...nodeOptions, ...[...command.matchAll(/"([^"]*)"|(\S+)/g)].map((part) => part[1] ?? part[2])], bare);
  }
  function conversation(name) {
    const transcript_path = join(home, `${name}.jsonl`), event = { session_id: name, cwd: home, transcript_path };
    return {
      async begin() {
        await writeFile(transcript_path, "");
        await hook("start-boundary", { ...event, source: "startup" });
        await hook("start", { ...event, source: "startup" });
      },
      async asks(id) {
        await hook("recall", { ...event, prompt: `question ${id}`, prompt_id: id });
        await appendFile(transcript_path, row("user", id, `question ${id}`));
      },
      async answered(id) {
        await appendFile(transcript_path, row("assistant", `answer-${id}`, `answer ${id}`));
        await hook("capture", { ...event, last_assistant_message: `answer ${id}` });
      },
      async turn(id) { await this.asks(id); await this.answered(id); },
    };
  }
  const sent = (id) => requests.filter(({ body }) => body.includes(`question ${id}`)).map(({ url }) => url.split("/").pop());
  return { home, data, root, codexRoot, record, site, requests, skill, conversation, sent };
}

for (const kind of ["Claude Code only", "each its own", "shared", "shared in the plugin's folder"]) {
  test(`the skills pause, tell and resume: ${kind}`, { skip: kind !== "Claude Code only" && windows }, async (t) => {
    const f = await computer(t, kind), one = f.conversation("one"), other = f.conversation("other");
    await one.begin();
    await other.begin();
    await one.turn("before");
    await other.turn("other-before");
    assert.deepEqual(f.sent("before").sort(), ["capture", "recall"]);
    assert.match((await f.skill("status")).text, /^Cairn automatic memory: active;/);

    await other.asks("running"); // this turn is still running when the person pauses
    const paused = await f.skill("pause"), count = f.requests.length;
    assert.deepEqual(paused, { code: 0, text: "Cairn automatic memory is paused.\n" });
    assert.equal((await readControlState(f.root)).paused, true);
    assert.match((await f.skill("status")).text, /^Cairn automatic memory: paused;/);
    await other.answered("running");
    await one.turn("during");
    assert.equal(f.requests.length, count, "nothing leaves the computer during the pause");
    if (kind === "each its own") assert.equal((await readControlState(f.codexRoot)).paused, false, "Codex keeps its own switch");

    assert.deepEqual(await f.skill("resume"), { code: 0, text: "Cairn automatic memory is active.\n" });
    assert.equal((await readControlState(f.root)).paused, false);
    assert.match((await f.skill("status")).text, /^Cairn automatic memory: active;/);
    for (const id of ["after", "later"]) { await one.turn(id); await other.turn(`other-${id}`); }
    assert.ok(f.sent("later").includes("capture") && f.sent("other-later").includes("capture"));
    assert.deepEqual(f.sent("during"), [], "words of the pause stay out");
    assert.equal(f.requests.some(({ url, body }) => url.endsWith("/capture") && /question running|answer running|answer during/.test(body)), false,
      "the turn that was running stays out");
  });
}

test("resuming a shared memory leaves a pause on the website, and a memory that is not paused, alone", { skip: windows }, async (t) => {
  const f = await computer(t, "shared"), one = f.conversation("one");
  await one.begin();
  await one.turn("before");
  await f.skill("pause");
  await f.skill("resume");
  // Another write here would make every open Codex conversation start again from its present end.
  const file = join(f.root, "control.json"), { ino } = await stat(file);
  assert.equal((await f.skill("resume")).code, 0);
  assert.equal((await stat(file)).ino, ino);
  Object.assign(f.site, { paused: true, generation: 1 });
  const count = f.requests.length;
  assert.equal((await f.skill("resume")).code, 0);
  await one.turn("website");
  assert.equal(f.requests.length, count);
});

const NOT = /^Cairn is NOT paused\. .*settings\/general.*npx @cairn-ink\/memory pause/;
const record = (f, change) => async () => {
  const text = await readFile(f.record, "utf8");
  await writeFile(f.record, JSON.stringify({ ...JSON.parse(text), ...change }), { mode: 0o600 });
};
for (const [what, spoil] of [
  ["can be written by others", (f) => () => chmod(f.record, 0o666)],
  ["is a link to another place", (f) => async () => { await rename(f.record, join(f.home, "elsewhere.json")); await symlink(join(f.home, "elsewhere.json"), f.record); }],
  ["names another folder", (f) => record(f, { root: join(f.home, "another") })],
  ["names another memory", (f) => record(f, { id: "00000000-0000-4000-8000-000000000000" })],
  ["cannot be read", (f) => () => writeFile(f.record, "{")],
]) test(`a shared record that ${what} is not used, and the pause says that it did not happen`, { skip: windows }, async (t) => {
  const f = await computer(t, "shared");
  await spoil(f)();
  const answer = await f.skill("pause");
  assert.equal(answer.code, 1);
  assert.match(answer.text, NOT);
  assert.doesNotMatch(answer.text, /is paused/);
  for (const root of [f.root, f.data]) assert.equal((await readControlState(root)).paused, false, "no other switch was moved");
});

for (const kind of ["Claude Code only", "shared"]) {
  test(`a pause that cannot be written, or is not kept, says so: ${kind}`, { skip: windows || process.getuid?.() === 0 }, async (t) => {
    const f = await computer(t, kind);
    // The disk says yes and keeps nothing.
    const lost = "data:text/javascript," + encodeURIComponent(`import fs from "node:fs/promises"; import { syncBuiltinESMExports } from "node:module";
      const { rename, writeFile } = fs;
      fs.rename = async (from, to) => String(to).endsWith("control.json") ? undefined : rename(from, to);
      fs.writeFile = async (path, ...rest) => String(path).endsWith("/paused") ? undefined : writeFile(path, ...rest);
      syncBuiltinESMExports();`);
    const unkept = await f.skill("pause", "--import", lost);
    assert.equal(unkept.code, 1);
    assert.match(unkept.text, NOT);
    await chmod(f.root, 0o500);
    const refused = await f.skill("pause");
    await chmod(f.root, 0o700);
    assert.equal(refused.code, 1);
    assert.match(refused.text, NOT);
    assert.equal((await readControlState(f.root)).paused, false);
  });
}
