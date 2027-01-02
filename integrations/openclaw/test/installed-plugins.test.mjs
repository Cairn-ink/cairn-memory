import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import plugin from "../src/index.mjs";
import { fakeCloud, TOKEN } from "./cloud.mjs";
import { callGateway, channel, context, createHostedClient, runSetup, runtimeConfig } from "./private-host.mjs";

const save = "cairn_remember_memory";
const note = { content: "Synthetic note." };
const install = { source: "npm", acceptedSurface: { channels: [] } };

async function host(t) {
  const cloud = await fakeCloud(t);
  const config = runtimeConfig(cloud);
  const ctx = { ...context(cloud), getRuntimeConfig: () => config };
  const tools = new Map();
  const api = {
    on() {}, registerCli() {},
    registerTool(factory, options) { tools.set(options.name, { factory, options }); },
    runtime: { channel, state: { resolveStateDir: () => cloud.root },
      config: { current: () => config, async mutateConfigFile({ mutate }) { mutate(structuredClone(config)); } } },
  };
  plugin.register(api);
  async function setup(...rows) {
    const answers = [cloud.endpoint, TOKEN, "n"], lines = [];
    const ok = await runSetup(api, {
      io: { ask: async () => answers.shift(), print: (line) => lines.push(line) },
      callGateway: async (method) => {
        const reply = await callGateway(method);
        if (method === "plugins.list") reply.plugins.push(...rows);
        return reply;
      },
    });
    return { ok, output: lines.join("\n"), asked: answers.length < 3 };
  }
  return { api, config, cloud, setup, tools, create: () => tools.get(save).factory.create(ctx) };
}

async function putIndex(root, installRecords, plugins) {
  await mkdir(join(root, "state"), { recursive: true });
  const db = new DatabaseSync(join(root, "state", "openclaw.sqlite"));
  try {
    db.exec("CREATE TABLE IF NOT EXISTS config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT)");
    db.prepare("INSERT OR REPLACE INTO config_machine_state VALUES ('plugins.installedIndex', ?)")
      .run(JSON.stringify({ index: { installRecords, plugins } }));
  } finally { db.close(); }
}

async function managed(project, id) {
  const dir = join(project, "node_modules", "example");
  await mkdir(dir, { recursive: true });
  await writeFile(join(project, "package.json"), JSON.stringify({ dependencies: { example: "1" } }));
  await writeFile(join(dir, "openclaw.plugin.json"), JSON.stringify({ id }));
}

async function checkChange(f, change, reason) {
  assert.equal((await f.setup()).ok, true);
  const tool = f.create();
  assert.ok(tool);
  f.cloud.requests.length = 0;
  await change();
  const next = f.create();
  const result = await tool.execute("save", note);
  const setup = await f.setup();
  assert.deepEqual([next === null, result.details.error?.code, setup.ok, setup.asked, f.cloud.requests.length],
    [true, "cairn_agent_not_private", false, false, 0]);
  assert.match(setup.output, reason);
}

for (const [label, replace] of [
  ["config install", ({ config }, id) => { config.plugins.installs = { [id]: install }; }],
  ["persisted install alongside a bundled row", ({ cloud }, id) =>
    putIndex(cloud.root, { [id]: install }, [{ pluginId: "openai", origin: "bundled", enabled: true }])],
  ["disabled global index row", ({ cloud }, id) =>
    putIndex(cloud.root, {}, [{ pluginId: id, origin: "global", enabled: false }])],
  ["managed npm dependency", ({ cloud }, id) => managed(join(cloud.root, "npm"), id)],
  ["managed npm project", ({ cloud }, id) => managed(join(cloud.root, "npm", "projects", "example"), id)],
]) {
  test(label + " allows only Cairn at setup, creation and use", async (t) => {
    const f = await host(t);
    f.config.plugins.entries.openai = { enabled: true };
    f.config.plugins.entries.llmman = { enabled: false };
    await replace(f, "cairn-memory");
    await checkChange(f, () => replace(f, "llmman"), /- N6: .*uninstall/);
  });
}

test("a separate provider blocks access even with no channels, and Cairn cannot accept channels", async (t) => {
  const f = await host(t);
  for (const channels of [["example"], null, {}]) {
    f.config.plugins.installs = { "cairn-memory": { source: "path", acceptedSurface: { channels } } };
    assert.equal(f.create(), null);
  }
  f.config.plugins.installs = { openai: install };
  assert.equal(f.create(), null);
});

for (const phase of ["initialize", "tools/call"]) {
  test("a new install during " + phase + " stops the next request or withholds the result", async (t) => {
    const f = await host(t);
    const tool = f.create();
    f.cloud.beforeReply = (op) => {
      if (op === phase) f.config.plugins.installs = { openai: install };
    };
    const { details } = await tool.execute("save", note);
    // The caller cannot tell the two phases apart, so neither answer may read as "not saved".
    assert.equal(details.error?.code, "cairn_transport_failed");
    assert.deepEqual(f.cloud.requests.map(({ op }) => op),
      phase === "initialize" ? ["initialize"] : ["initialize", "tools/call"]);
  });
}

test("a refusal after a definite rejection, or for another tool, still says that Cairn is off", async (t) => {
  const f = await host(t);
  const tool = f.create();
  f.cloud.toolResult = { isError: true, structuredContent: { code: "memory_forgotten", saved: false } };
  f.cloud.beforeReply = (op) => { if (op !== "initialize") f.config.plugins.installs = { openai: install }; };
  assert.equal((await tool.execute("save", note)).details.error?.code, "cairn_agent_not_private");
  f.config.plugins.installs = {};
  const recall = f.tools.get("cairn_recall_memory").factory.create({ ...context(f.cloud), getRuntimeConfig: () => f.config });
  const { details, content } = await recall.execute("recall", { query: "examples" });
  assert.equal(details.error?.code, "cairn_agent_not_private");
  assert.doesNotMatch(content[0].text, /small examples/);
});

for (const [section, key, value] of [
  ["portals", "ingress", { domain: "preview.example.net", port: 18890 }],
  ["portals", "permanent", { notes: { port: 8080 } }],
  ["nodes", "ssh", { lab: { host: "lab.example.net", user: "operator", port: 22 } }],
]) {
  for (const setting of [value, {}]) {
    const path = `gateway.${section}.${key}`;
    test(path + (setting === value ? " configured" : " empty") + " blocks setup, creation and use", async (t) => {
      const f = await host(t);
      f.config.gateway.portals = {};
      f.config.gateway.nodes = { browser: { mode: "off" } };
      await checkChange(f, () => { f.config.gateway[section][key] = setting; }, new RegExp("- N7: .*" + path.replaceAll(".", "\\.")));
    });
  }
}

for (const source of ["save description", "prompt guidance"]) {
  test(source + " names every failure after which a note may be stored", async (t) => {
    const f = await host(t);
    const text = source === "save description" ? f.create().description : f.tools.get(save).options.promptGuidance;
    assert.match(text, /If it failed or was not called, say that it was not saved to Cairn\. For cairn_transport_failed, cairn_tool_failed or cairn_unavailable, say instead that you do not know whether it was saved\./);
  });
}

test("the save tool is for a request to save, not for every mention of Cairn", async (t) => {
  assert.match((await host(t)).create().description, /whenever the user says Cairn and asks to save or remember something\./);
});

test("package, HTTP and MCP identify the OpenClaw plugin as 0.1.2", async (t) => {
  const cloud = await fakeCloud(t);
  const client = createHostedClient({ endpoint: cloud.endpoint, token: TOKEN });
  assert.equal((await client.call(save, note, context(cloud))).ok, true);
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, "0.1.2");
  assert.deepEqual(cloud.requests[0].body.params.clientInfo, { name: "cairn-openclaw", version: "0.1.2" });
  assert.deepEqual(cloud.requests.map(({ headers }) => headers["user-agent"]), ["cairn-openclaw/0.1.2", "cairn-openclaw/0.1.2"]);
});
