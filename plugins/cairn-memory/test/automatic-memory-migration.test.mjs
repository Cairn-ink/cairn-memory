import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const hook = fileURLToPath(new URL("../scripts/hook.mjs", import.meta.url));

function run(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout }));
    child.stdin.end(input);
  });
}

// A stand-in for the claude CLI: it keeps the plugin's saved options in a
// JSON file, logs every call, and fails when FAKE_CLAUDE_FAIL is set.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const dir = path.dirname(process.argv[1]);
const args = process.argv.slice(2);
const input = fs.readFileSync(0, "utf8");
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify({ args, input }) + "\\n");
if (process.env.FAKE_CLAUDE_FAIL) process.exit(1);
const store = path.join(dir, "options.json");
const options = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : {};
if (args[1] === "list") {
  const listed = path.join(dir, "plugins.json");
  console.log(fs.existsSync(listed) ? fs.readFileSync(listed, "utf8") : "[]");
} else if (args.includes("--json")) {
  console.log(JSON.stringify({ configured: Object.keys(options) }));
} else if (args.includes("--values-stdin")) {
  const values = JSON.parse(input);
  if (Object.values(values).some((value) => typeof value !== "string")) process.exit(1);
  fs.writeFileSync(store, JSON.stringify({ ...options, ...values }));
}
`;

async function fixture(t, savedOptions = { api_token: "synthetic-token" }) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.writeHead(500).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const root = await mkdtemp(join(tmpdir(), "cairn-migration-"));
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "claude"), FAKE_CLAUDE);
  await chmod(join(bin, "claude"), 0o755);
  await writeFile(join(bin, "options.json"), JSON.stringify(savedOptions));
  const data = join(root, "data");
  const env = {
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    HOME: root,
    CLAUDE_PLUGIN_DATA: data,
    CLAUDE_PLUGIN_OPTION_API_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    CLAUDE_PLUGIN_OPTION_TELEMETRY: "false",
  };
  if (savedOptions.api_token) env.CLAUDE_PLUGIN_OPTION_API_TOKEN = savedOptions.api_token;
  const input = JSON.stringify({ session_id: "s1", transcript_path: join(root, "t.jsonl"), cwd: root, prompt: "what do I prefer?" });
  const calls = async () => {
    const log = join(bin, "calls.log");
    return existsSync(log) ? (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) : [];
  };
  const options = async () => JSON.parse(await readFile(join(bin, "options.json"), "utf8"));
  const listPlugins = (plugins) => writeFile(join(bin, "plugins.json"), JSON.stringify(plugins));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
  return { root, env, data, input, requests, calls, options, listPlugins, settle };
}

test("an install from before 0.3.13 with a token keeps automatic memory on", async (t) => {
  const f = await fixture(t);
  assert.equal((await run(["start"], f.env, f.input)).code, 0);
  assert.equal((await f.options()).automatic_memory, "true");
  assert.equal((await f.calls()).filter((call) => call.args.includes("--values-stdin")).length, 1);
  assert.equal((await f.calls()).some((call) => call.input.includes("synthetic-token")), false);

  // The saved option applies after a restart; this session already recalls.
  await run(["recall"], f.env, f.input);
  await f.settle();
  assert.ok(f.requests.length > 0);

  // After the restart the option itself keeps it on, and it still recalls.
  f.requests.length = 0;
  const restarted = { ...f.env, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: "true" };
  await run(["start"], restarted, f.input);
  assert.equal(existsSync(join(f.data, "automatic-memory-migrating")), false);
  await run(["recall"], restarted, f.input);
  await f.settle();
  assert.ok(f.requests.length > 0);
});

test("the migration runs only once", async (t) => {
  const f = await fixture(t);
  await run(["start"], f.env, f.input);
  await run(["start"], f.env, f.input);
  await run(["start"], f.env, f.input);
  assert.equal((await f.calls()).filter((call) => call.args.includes("--values-stdin")).length, 1);
});

test("turning automatic memory off after the migration keeps it off", async (t) => {
  const f = await fixture(t);
  await run(["start"], f.env, f.input);
  const off = { ...f.env, CLAUDE_PLUGIN_OPTION_AUTOMATIC_MEMORY: "false" };
  await run(["start"], off, f.input);
  f.requests.length = 0;
  await run(["recall"], off, f.input);
  await f.settle();
  assert.deepEqual(f.requests, []);
  assert.equal((await f.calls()).filter((call) => call.args.includes("--values-stdin")).length, 1);
  const status = await run(["status", "--plugin-data", f.data], { PATH: f.env.PATH, HOME: f.env.HOME }, "");
  assert.match(status.stdout, /automatic memory is off/);
});

test("a user who already chose a value is not moved", async (t) => {
  const f = await fixture(t, { api_token: "synthetic-token", automatic_memory: "false" });
  await run(["start"], f.env, f.input);
  assert.equal((await f.options()).automatic_memory, "false");
  await run(["recall"], f.env, f.input);
  await f.settle();
  assert.deepEqual(f.requests, []);
});

test("a new install stays off, even after a token is added later", async (t) => {
  const f = await fixture(t, {});
  await run(["start"], f.env, f.input);
  assert.deepEqual(await f.calls(), []);
  const withToken = { ...f.env, CLAUDE_PLUGIN_OPTION_API_TOKEN: "synthetic-token" };
  await run(["start"], withToken, f.input);
  await run(["recall"], withToken, f.input);
  await f.settle();
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.calls(), []);
});

test("a failed save is tried again at the next start", async (t) => {
  const f = await fixture(t);
  await run(["start"], { ...f.env, FAKE_CLAUDE_FAIL: "1" }, f.input);
  assert.equal((await f.options()).automatic_memory, undefined);
  await run(["recall"], f.env, f.input);
  await f.settle();
  assert.deepEqual(f.requests, []);
  await run(["start"], f.env, f.input);
  assert.equal((await f.options()).automatic_memory, "true");
});

test("a plugin run from a local folder marketplace saves the option under its own id", async (t) => {
  const f = await fixture(t);
  const folder = join(f.root, "checkout", "plugins", "cairn-memory");
  await mkdir(folder, { recursive: true });
  await f.listPlugins([
    { id: "other@somewhere", installPath: join(f.root, "elsewhere") },
    { id: "cairn-memory@checkout", installPath: join(f.root, "cache", "checkout", "cairn-memory", "0.3.13"), readFromFolder: folder },
  ]);
  const env = { ...f.env, CLAUDE_PLUGIN_ROOT: folder };
  assert.equal((await run(["start"], env, f.input)).code, 0);
  const configureIds = (await f.calls()).filter((call) => call.args[1] === "configure").map((call) => call.args[2]);
  assert.deepEqual(configureIds, ["cairn-memory@checkout", "cairn-memory@checkout"]);
  assert.equal((await f.options()).automatic_memory, "true");
  assert.ok(existsSync(join(f.data, "automatic-memory-migrated")));
});

test("the plugin id falls back to cairn-memory@cairn-memory when no installed plugin matches", async (t) => {
  const f = await fixture(t);
  await f.listPlugins([{ id: "plugins@checkout", readFromFolder: join(f.root, "not-this-one") }]);
  const env = { ...f.env, CLAUDE_PLUGIN_ROOT: join(f.root, "cache", "cairn-memory", "cairn-memory", "0.3.13") };
  assert.equal((await run(["start"], env, f.input)).code, 0);
  const configureIds = (await f.calls()).filter((call) => call.args[1] === "configure").map((call) => call.args[2]);
  assert.deepEqual(configureIds, ["cairn-memory@cairn-memory", "cairn-memory@cairn-memory"]);
});
