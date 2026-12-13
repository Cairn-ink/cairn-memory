import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { createTerminal } from "../src/terminal.mjs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { fakeCloud, TOKEN } from "./cloud.mjs";
import { sdk, versions } from "./privacy-sdk.mjs";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/src/privacy.mjs") && ["node:sqlite", "node:process"].includes(specifier)) {
      return { url: new URL("./privacy-sdk.mjs", import.meta.url).href, shortCircuit: true };
    }
    if (["openclaw/plugin-sdk/device-bootstrap", "openclaw/plugin-sdk/memory-host-core"].includes(specifier)) {
      return { url: new URL("./privacy-sdk.mjs", import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { default: plugin } = await import("../src/index.mjs");
const { runtimeFailures, withSetupPermit, withToolPermit } = await import("../src/privacy.mjs");
const { requestJson, failure } = await import("../src/hosted.mjs");
const { withRecallPause } = await import("../src/pause.mjs");
const { onboard, runtimeConfig, runSetup, context, callGateway } = await import("./private-host.mjs");
const isolated = await import("../src/privacy.mjs?warning-limit");
hooks.deregister();

const secret = "fake-distinctive-check-value-29af";
const unreadable = () => { throw new Error(secret); };
const throwsOn = (obj, key) => Object.defineProperty(obj, key, { get: unreadable, enumerable: true });
const admin = { role: "operator", approvedScopes: ["operator.admin"] };
const denied = failure("cairn_agent_not_private");
const refused = { details: denied, content: [{ type: "text", text: JSON.stringify(denied) }] };
const settings = (config) => config.plugins.entries["cairn-memory"].config;
function host(cloud) {
  sdk.registration = () => ({ capability: { providerRuntime: {} } });
  sdk.devices = async () => ({ pending: [], paired: [admin] });
  const config = runtimeConfig(cloud), listeners = {};
  const reads = [], factories = {};
  const pairing = { async readAllowFromStore(input) { reads.push(input); return []; } };
  const api = { registerCli() {}, on(name, cb) { listeners[name] = cb; }, registerTool(factory, { name }) { factories[name] = factory; },
    runtime: { state: { resolveStateDir: () => cloud.root }, config: { current: () => config }, channel: { pairing } } };
  plugin.register(api);
  const ctx = { ...context(cloud), getRuntimeConfig: () => config };
  const factory = factories.cairn_recall_memory;
  return { config, ctx, api, listeners, pairing, reads, factories, factory, tool: factory.create(ctx) };
}

test("factory warns once per distinct set of failed checks", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud), lines = [];
  f.api.logger = { warn: (line) => lines.push(line) };
  f.ctx.messageChannel = "telegram";
  flag(f, t);
  const reasons = "N5: start the Gateway without --ambient-channels, --dev-ambient-channels, --bind, --tailscale, --auth, --token or --password; " +
    "N9: use the terminal chat, the Control UI on this machine, or openclaw agent with the session key of a chat session";
  assert.equal(f.factory.create(f.ctx), null);
  assert.deepEqual(lines, ["Cairn is off: " + reasons]);
  assert.equal(f.factory.create(f.ctx), null);
  await refusedCall(cloud, f);
  assert.equal(lines.length, 1);
  f.config.channels = { telegram: {} };
  assert.equal(f.factory.create(f.ctx), null);
  assert.deepEqual(lines, ["Cairn is off: " + reasons,
    "Cairn is off: N2: remove channels and commands.ownerAllowFrom; " + reasons]);
});

test("a loaded module stops warning after 64 distinct failure sets", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud), lines = [];
  f.api.logger = { warn: (line) => lines.push(line) };
  replaceProcess(t, "env", { ...process.env });
  replaceProcess(t, "argv", []);
  // Combine six independent failures with a constant N9 failure.
  f.ctx.senderIsOwner = false;
  for (let mask = 0; mask < 64; mask++) {
    if (mask & 1) f.config.channels = { x: {} };
    else delete f.config.channels;
    process.env.TELEGRAM_X = mask & 2 ? secret : "";
    process.argv = mask & 4 ? ["--bind"] : [];
    f.config.plugins.entries.unknown = { enabled: Boolean(mask & 8) };
    f.config.gateway.bind = mask & 16 ? "lan" : "loopback";
    sdk.registration = () => mask & 32 ? undefined : { capability: { providerRuntime: {} } };
    assert.ok(isolated.factoryFailures(f.api, f.ctx).includes("N9"));
  }
  assert.equal(new Set(lines).size, 64);
  f.ctx.senderIsOwner = true;
  assert.ok(isolated.factoryFailures(f.api, f.ctx).length);
  assert.equal(lines.length, 64);
  assert.equal(cloud.requests.length, 0);
});

test("execute warns once before a request and stays silent on success", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud), lines = [];
  f.api.logger = { warn: (line) => lines.push(line) };
  const tool = f.factory.create(f.ctx);
  assert.equal((await tool.execute("local", { query: "preferences" })).details.ok, true);
  assert.deepEqual(lines, []);
  cloud.requests.length = 0;
  sdk.devices = async () => ({ paired: [{ role: "node", approvedScopes: [] }] });
  await refusedCall(cloud, f);
  await refusedCall(cloud, f);
  assert.deepEqual(lines, ["Cairn is off: N8: remove paired nodes and devices without operator.admin"]);
});

test("N4 warns with at most five names even when the variables change", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud), lines = [];
  f.api.logger = { warn: (line) => lines.push(line) };
  const vars = { ...process.env };
  for (let i = 1; i <= 7; i++) vars["TELEGRAM_" + i] = secret;
  replaceProcess(t, "env", vars);
  assert.equal(f.factory.create(f.ctx), null);
  delete vars.TELEGRAM_1;
  await refusedCall(cloud, f);
  assert.deepEqual(lines, ["Cairn is off: N4: remove channel variables from the Gateway's environment: " +
    "TELEGRAM_1, TELEGRAM_2, TELEGRAM_3, TELEGRAM_4, TELEGRAM_5 and others"]);
});

for (const [name, logger] of [["absent", undefined], ["invalid", { warn: true }], ["throwing", { warn: unreadable }]]) {
  test("factory and execute still refuse with " + name + " logger", async (t) => {
    const cloud = await fakeCloud(t), f = host(cloud);
    if (logger) f.api.logger = logger;
    f.ctx.senderIsOwner = false;
    assert.equal(f.factory.create(f.ctx), null);
    approval(f);
    await refusedCall(cloud, f);
  });
}

function reject(rule, name, change) {
  test(rule + " " + name, async (t) => {
    const cloud = await fakeCloud(t), fixture = host(cloud);
    const { api, ctx, factory, tool } = fixture;
    change(fixture, t);
    const created = factory.create(ctx);
    if (["N3", "N8"].includes(rule)) assert.ok(created);
    else assert.equal(created, null);
    assert.ok((await runtimeFailures(api, ctx)).includes(rule));
    assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
    assert.equal(cloud.requests.length, 0);
  });
}
for (const [name, reader] of [
  ["missing registration", () => undefined], ["legacy runtime", () => ({ capability: { runtime: {} } })],
  ["wrong provider type", () => ({ capability: { providerRuntime: true } })], ["registration throws", unreadable],
]) reject("N1", name, () => { sdk.registration = reader; });
for (const [name, device] of [
  ["node", { ...admin, role: "node" }], ["mixed roles", { ...admin, roles: ["operator", "node"] }],
  ["token role", { ...admin, tokens: { node: { role: "node" } } }], ["no roles", { approvedScopes: admin.approvedScopes }],
  ["missing scopes", { role: "operator" }], ["no admin", { ...admin, approvedScopes: ["operator.read"] }],
  ["bad roles", { ...admin, roles: "operator" }], ["non-string role", { ...admin, roles: [null] }],
  ["bad tokens", { ...admin, tokens: [] }], ["missing token role", { ...admin, tokens: { a: {} } }],
  ["bad scopes", { ...admin, approvedScopes: "operator.admin" }], ["bad device", null],
]) reject("N8", name, () => { sdk.devices = async () => ({ pending: [], paired: [admin, device] }); });
reject("N8", "rejection", () => { sdk.devices = async () => unreadable(); });
reject("N8", "reader throws", () => { sdk.devices = unreadable; });
reject("N8", "missing paired", () => { sdk.devices = async () => ({}); });
reject("N8", "non-array paired", () => { sdk.devices = async () => ({ paired: {} }); });
reject("N7", "absent bind", ({ config }) => { delete config.gateway.bind; });
for (const [name, value] of Object.entries({
  "gateway.auth.allowTailscale": true, "gateway.trustedProxies": ["proxy"],
  "gateway.bind": "lan", "gateway.tailscale.mode": "serve", "gateway.http.endpoints.chatCompletions.enabled": true,
  "gateway.http.endpoints.responses.enabled": true, "hooks.enabled": true, "channels.a2a": { dmPolicy: "disabled", groupPolicy: "disabled" },
  "plugins.entries.session-share.enabled": true, "plugins.entries.admin-http-rpc.enabled": true,
  "gateway.roles": {}, "gateway.auth.identityScopes": [], "gateway.openclawId.enabled": true,
  "gateway.http": [], "plugins.entries.session-share": { enabled: "false" },
})) reject("N7", name, ({ config }) => {
  const keys = name.split("."), key = keys.pop();
  keys.reduce((parent, key) => parent[key] ??= {}, config)[key] = value;
});
reject("N7", "reader throws", ({ config }) => throwsOn(config.gateway, "bind"));
for (const audience of [undefined, "owner-private", { kind: "conversation" }, { kind: "other" }]) {
  reject("N9", "recall helper audience " + JSON.stringify(audience), ({ ctx }) => { ctx.memoryAudience = audience; });
}
reject("N9", "reader throws", ({ ctx }) => throwsOn(ctx, "memoryAudience"));

test("second check withholds the Cairn response after a new approval", async (t) => {
  const cloud = await fakeCloud(t), { api, pairing, tool } = host(cloud), lines = [];
  api.logger = { warn: (line) => lines.push(line) };
  cloud.beforeReply = (op) => {
    if (op === "/api/memory/recall") pairing.readAllowFromStore = async () => ["private-id"];
  };
  assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
  assert.equal(cloud.requests.filter(({ op }) => op === "/api/memory/recall").length, 1);
  assert.deepEqual(lines, ["Cairn is off: N3: remove all channel pairing approvals and check pairing store access"]);
  const count = cloud.requests.length;
  assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
  assert.equal(cloud.requests.length, count);
  assert.equal(lines.length, 1);
});

test("requestJson rejects missing, forged and expired permits before fetch", async (t) => {
  const cloud = await fakeCloud(t), { api, ctx } = host(cloud);
  const finished = await withToolPermit(api, ctx, (permit) => permit, assert.fail);
  for (const permit of [undefined, {}, finished]) {
    await assert.rejects(requestJson({ permit, endpoint: cloud.endpoint, token: TOKEN, path: "/api/memory/recall" }),
      /cairn_agent_not_private/);
    assert.equal(cloud.requests.length, 0);
  }
});

test("pause observation also rejects expired permits without sending", async (t) => {
  const cloud = await fakeCloud(t), { api, ctx } = host(cloud);
  const permit = await withToolPermit(api, ctx, (value) => value, assert.fail);
  const result = await withRecallPause({ permit, endpoint: cloud.endpoint, root: cloud.root }, TOKEN, ctx, undefined, assert.fail);
  assert.equal(result.value.text, "");
  assert.equal(cloud.requests.length, 0);
});

test("only requestJson sends from plugin source", async () => {
  const dir = new URL("../src/", import.meta.url), sites = [];
  for (const file of (await readdir(dir)).filter((name) => name.endsWith(".mjs"))) {
    const source = await readFile(new URL(file, dir), "utf8");
    source.split("\n").forEach((line, i) => {
      for (const _ of line.matchAll(/\bfetch\s*\(/g)) sites.push(file + ":" + (i + 1));
    });
    assert.doesNotMatch(source, /\b(?:https?\s*\.\s*request|XMLHttpRequest|WebSocket)\b/);
  }
  assert.deepEqual(sites, ["hosted.mjs:27"]);
});

for (const reason of ["all", "unreadable", "slot type", "slot missing", "slot throws", "pairing", "device"]) {
  test("setup refuses before prompting or writing: " + reason, async (t) => {
    const cloud = await fakeCloud(t), { api, config, pairing } = host(cloud);
    delete config.commands;
    if (reason === "all") {
      config.commands = { ownerAllowFrom: ["*"] };
      config.channels = { x: {} };
      config.plugins.slots.memory = "memory-core";
      config.plugins.entries.imap = { enabled: true };
      config.gateway.bind = "lan";
    }
    if (reason === "unreadable") api.runtime.config.current = unreadable;
    if (reason === "slot type") config.plugins.slots.memory = [];
    if (reason === "slot missing") delete config.plugins.slots;
    if (["pairing", "all"].includes(reason)) pairing.readAllowFromStore = async () => ["private-id"];
    if (["device", "all"].includes(reason)) sdk.devices = unreadable;
    const bytes = JSON.stringify(config);
    if (reason === "slot throws") api.runtime.config.current = () => ({ ...config, plugins: throwsOn({}, "slots") });
    let prompts = 0, writes = 0;
    api.runtime.config.mutateConfigFile = () => { writes++; };
    const lines = [];
    assert.equal(await runSetup(api, { io: { ask() { prompts++; }, print(line) { lines.push(line); } } }), false);
    assert.equal(prompts, 0);
    assert.equal(writes, 0);
    assert.equal(cloud.requests.length, 0);
    assert.equal(JSON.stringify(config), bytes);
    assert.deepEqual(await readdir(cloud.root), []);
    assert.equal(lines[0], "Cairn was not set up: this Gateway has a messaging channel or another way in, or a setting does not show that it has none.");
    assert.equal(lines.at(-1), "Nothing saved.");
    assert.doesNotMatch(lines.join("\n"), /private-id|synthetic-memory-token/);
    if (reason === "all") assert.equal(lines[2], "- N2: remove channels and commands.ownerAllowFrom");
    if (reason === "all") assert.deepEqual(lines.slice(1, -3).map((line) => line.slice(2, 4)), ["N1", "N2", "N3", "N6", "N7", "N8"]);
  });
}

test("a privacy refusal preserves a previously stored synthetic token", async (t) => {
  const cloud = await fakeCloud(t), { api, config } = host(cloud);
  const dir = join(cloud.root, "cairn-secrets"), file = join(dir, "existing.token");
  await mkdir(dir, { mode: 0o700 });
  await writeFile(file, TOKEN, { mode: 0o600 });
  delete config.commands;
  config.gateway.bind = "lan";
  const lines = [];
  assert.equal(await runSetup(api, { io: { ask: assert.fail, print: (line) => lines.push(line) } }), false);
  assert.equal(await readFile(file, "utf8"), TOKEN);
  assert.deepEqual(await readdir(dir), ["existing.token"]);
  assert.equal(cloud.requests.length, 0);
  assert.equal(lines.at(-1), "Nothing saved.");
});

test("default setup without a CLI registration preserves Knowledge recall and prints the warning", async (t) => {
  const cloud = await fakeCloud(t), { api } = host(cloud), config = onboard();
  sdk.registration = () => undefined;
  api.runtime.config = { current: () => config, mutateConfigFile: ({ mutate }) => mutate(config) };
  const answers = ["", TOKEN, ""], lines = [];
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, options) => {
    assert.equal(url, "https://cairn.ink/api/cli-auth/v1/credential");
    return fetch(cloud.endpoint + "/api/cli-auth/v1/credential", options);
  });
  assert.equal(await runSetup(api, { io: { ask: () => answers.shift(), print: (line) => lines.push(line) } }), true);
  assert.deepEqual(config.plugins.entries["active-memory"].config.toolsAllow,
    ["knowledge_grep", "knowledge_lookup", "knowledge_record", "cairn_recall_memory"]);
  assert.equal(cloud.requests.length, 1);
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const warning = readme.split("\n\n").find((part) => part.startsWith("**Before anyone else"));
  assert.equal(lines.at(-2), warning.replaceAll("**", "").replaceAll("\n", " "));
  assert.equal(lines.at(-1), "Cairn turns itself off when it sees a messaging channel or another way in.");
});
function fakeTerminal() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = (value) => { input.isRaw = value; };
  let output = "";
  const io = createTerminal(input, { isTTY: true, write(value) { output += value; } });
  return { input, io, transcript: () => output };
}

for (const hidden of [false, true]) {
  test("terminal keeps Unicode and erases a whole astral character, hidden=" + hidden, async () => {
    const { input, io, transcript } = fakeTerminal();
    const answer = io.ask("Answer:", hidden);
    const bytes = Buffer.from("茶？🙂🚀\x7f\r");
    input.write(bytes.subarray(0, 1));
    input.write(bytes.subarray(1));
    assert.equal(await answer, "茶？🙂");
    assert.equal(input.isRaw, false);
    if (hidden) assert.equal(transcript(), "Answer: \n");
  });
}

test("terminal retains Tab and C1 without echoing either", async () => {
  const { input, io, transcript } = fakeTerminal();
  const answer = io.ask("Answer:");
  input.write("a\tb\u0085c\r");
  assert.equal(await answer, "a\tb\u0085c");
  assert.equal(transcript(), "Answer: abc\n");
});

test("terminal backspace removes a control without erasing visible text", async () => {
  const { input, io, transcript } = fakeTerminal();
  const answer = io.ask("Answer:");
  input.write("a\t\bb\r");
  assert.equal(await answer, "ab");
  assert.equal(transcript(), "Answer: ab\n");
});

test("terminal counts retained controls toward the input limit", async () => {
  const { input, io } = fakeTerminal();
  const answer = io.ask("Answer:");
  input.write("\0".repeat(16384) + "a\r");
  await assert.rejects(answer, /cairn_input_unavailable/);
  assert.equal(input.isRaw, false);
});

test("setup rejects a hidden token containing a control before sending it", async (t) => {
  const cloud = await fakeCloud(t), { api } = host(cloud);
  const { input, io, transcript } = fakeTerminal();
  const answers = [cloud.endpoint, TOKEN.slice(0, 4) + "\t" + TOKEN.slice(4)];
  const ask = io.ask;
  io.ask = (prompt, hidden) => {
    const result = ask(prompt, hidden);
    input.write(answers.length ? answers.shift() + "\r" : "\x03");
    return result;
  };
  assert.equal(await runSetup(api, { io }), false);
  assert.equal(cloud.requests.length, 0);
  assert.ok(transcript().endsWith("Memory-only token: \nInvalid or revoked token. Nothing saved.\n"));
  assert.deepEqual(await readdir(cloud.root), []);
});
test("owner list growth during recall withholds the response even without a pairing", async (t) => {
  const cloud = await fakeCloud(t), { config, tool } = host(cloud);
  cloud.beforeReply = (op) => {
    if (op === "/api/memory/recall") config.commands = { ownerAllowFrom: ["chat:new"] };
  };
  assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
  assert.equal(cloud.requests.filter(({ op }) => op === "/api/memory/recall").length, 1);
});

for (const [name, change, rules] of [
  ["ambient plus approval", (f, t) => { ambient(f, t); flag(f, t); approval(f); }, ["N3", "N4", "N5"]],
  ["environment only", ambient, ["N4"]],
  ["argument only", flag, ["N5"]],
  ["approval only", approval, ["N3"]],
  ["relay", ({ config }) => { config.plugins.entries["mcp-relay"] = { enabled: true }; }, ["N6"]],
  ["X", ({ config }) => { config.channels = { x: closed() }; }, ["N2"]],
  ["account spelling", ({ config }) => {
    config.channels = { telegram: { ...closed(), accounts: { "Work Phone": {} } } };
  }, ["N2"]],
]) test("regression " + name, async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  change(f, t);
  const created = f.factory.create(f.ctx);
  if (name === "approval only") assert.ok(created);
  else assert.equal(created, null);
  await refusedCall(cloud, f);
  assert.deepEqual(await runtimeFailures(f.api, f.ctx), rules);
  if (rules.some((r) => ["N2", "N3", "N6"].includes(r))) await refusedSetup(cloud, f, rules[0]);
  else await refusedSetup(cloud, f, "S1", (method) => method === "channels.status" ?
    { channelAccounts: { telegram: [{ running: false }] } } : callGateway(method));
});
function closed() { return { dmPolicy: "pairing", groupPolicy: "disabled" }; }
function ambient(f, t) { replaceProcess(t, "env", { ...process.env, TELEGRAM_BOT_TOKEN: secret }); }
function flag(f, t) { replaceProcess(t, "argv", [...process.argv, "--ambient-channels"]); }
function approval({ pairing }) {
  pairing.readAllowFromStore = async ({ channel, accountId }) =>
    channel === "telegram" && accountId === "default" ? [secret] : [];
}

function replaceProcess(t, key, value) {
  const original = process[key];
  t.after(() => { process[key] = original; });
  process[key] = value;
}
async function refusedCall(cloud, f) {
  assert.deepEqual(await f.tool.execute("local", { query: "preferences" }), refused);
  assert.equal(cloud.requests.length, 0);
}

async function refusedSetup(cloud, f, rule, call = callGateway) {
  const { io, transcript } = fakeTerminal();
  let prompts = 0, writes = 0;
  io.ask = () => { prompts++; throw new Error(secret); };
  f.api.runtime.config.mutateConfigFile = () => { writes++; };
  assert.equal(await runSetup(f.api, { io, callGateway: call }), false);
  assert.equal(transcript().includes(secret), false);
  assert.ok(transcript().includes("- " + rule + ":"));
  if (rule === "S1") assert.match(transcript(), /start the Gateway, then run setup again/);
  assert.deepEqual([prompts, writes, cloud.requests.length], [0, 0, 0]);
  assert.doesNotMatch(transcript(), /Prefer small|synthetic-memory-token/);
}

for (const channels of [{ defaults: {} }, { x: null }, { unknown: false }, { telegram: {} }, null, [], "bad"]) {
  reject("N2", JSON.stringify(channels), ({ config }) => { config.channels = channels; });
}
for (const ownerAllowFrom of [["me"], false, null, "bad"]) {
  reject("N2", "ownerAllowFrom " + JSON.stringify(ownerAllowFrom), ({ config }) => { config.commands = { ownerAllowFrom }; });
}
reject("N2", "unreadable", ({ config }) => throwsOn(config, "channels"));
reject("N2", "config throws", ({ ctx }) => { ctx.getRuntimeConfig = unreadable; });
for (const [name, read] of [["non-array", async () => ({})], ["throws", unreadable], ["rejects", async () => unreadable()],
  ["catalog", async ({ channel }) => channel === "zalouser" ? [secret] : []]]) {
  reject("N3", name, ({ pairing }) => { pairing.readAllowFromStore = read; });
}
for (const key of ["TELEGRAM_X", "X_FOO", "A2A_X", "REEF_TEST", "DISCORD_BOT_TOKEN", "SLACK_APP_TOKEN",
  "SLACK_BOT_TOKEN", "MATRIX_OPS_DEVICE_NAME", "QQBOT_CLIENT_SECRET", "MSTEAMS_AUTH_TYPE", "BUZZ_PRIVATE_KEY"]) {
  reject("N4", key, (_, t) => replaceProcess(t, "env", { ...process.env, [key]: " " }));
}
reject("N4", "throws", (_, t) => replaceProcess(t, "env", throwsOn({ ...process.env }, "TELEGRAM_X")));
reject("N4", "wrong type", (_, t) => replaceProcess(t, "env", { ...process.env, TELEGRAM_X: false }));
for (const flag of ["ambient-channels", "dev-ambient-channels", "bind", "tailscale", "auth", "token", "password"]) {
  for (const suffix of ["", "=val"]) reject("N5", flag + suffix, (_, t) => replaceProcess(t, "argv", ["--" + flag + suffix]));
}
reject("N5", "wrong type", (_, t) => replaceProcess(t, "argv", [null]));
reject("N5", "throws", (_, t) => replaceProcess(t, "argv", throwsOn([], 0)));
for (const id of ["unknown", "a2a", "reef", "telegram", "x", "mcp-relay", "mcp-events", "imap", "session-share",
  "admin-http-rpc", "beam", "openclaw-id-access", "workboard"]) {
  reject("N6", id, ({ config }) => { config.plugins.entries[id] = { enabled: true }; });
}
reject("N6", "unreadable", ({ api }) => { api.runtime.state.resolveStateDir = unreadable; });
reject("N6", "wrong type", ({ config }) => { config.plugins.entries.openai = { enabled: "true" }; });
reject("N6", "non-object entry", ({ config }) => { config.plugins.entries.codex = []; });
reject("N6", "explicit undefined", ({ config }) => { config.plugins.entries.codex = { enabled: undefined }; });
test("N6 Codex defaults pass but explicit enablement refuses", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  f.config.plugins.entries.codex = {};
  assert.ok(f.factory.create(f.ctx));
  assert.deepEqual(await runtimeFailures(f.api, f.ctx), []);
  f.config.plugins.entries.codex.enabled = true;
  assert.equal(f.factory.create(f.ctx), null);
  assert.ok((await runtimeFailures(f.api, f.ctx)).includes("N6"));
  await refusedCall(cloud, f);
  await refusedSetup(cloud, f, "N6");
});
reject("N6", "malformed paths", ({ config }) => { config.plugins.load = { paths: {} }; });
reject("N6", "paths", ({ config }) => { config.plugins.load = { paths: ["unknown"] }; });
reject("N6", "entries throws", ({ config }) => throwsOn(config.plugins, "entries"));
for (const mode of ["none", "trusted-proxy", "bad", null, true]) {
  reject("N7", "mode " + mode, ({ config }) => { config.gateway.auth.mode = mode; });
}
reject("N7", "proxy type", ({ config }) => { config.gateway.trustedProxies = {}; });
reject("N7", "allowTailscale type", ({ config }) => { config.gateway.auth.allowTailscale = "false"; });
for (const [name, messageChannel, senderIsOwner, kind] of [
  ["terminal chat", "webchat", true, "owner-private"],
  ["automatic recall helper", "webchat", undefined, "owner-private"],
  ["agent --session-key", undefined, true, "owner-private"],
  ["agent --agent main", undefined, true, undefined],
  ["Telegram sender", "telegram", false, "conversation"],
  ["Telegram recall helper", "telegram", undefined, "conversation"],
  ["webchat recall helper in conversation", "webchat", undefined, "conversation"],
]) {
  const setTurn = ({ ctx }) => Object.assign(ctx, { messageChannel, senderIsOwner,
    memoryAudience: kind ? { kind, agentId: "main" } : undefined });
  if (kind !== "owner-private") {
    reject("N9", name, setTurn);
    continue;
  }
  test("N9 " + name, async (t) => {
    const cloud = await fakeCloud(t), f = host(cloud);
    setTurn(f);
    const tool = f.factory.create(f.ctx);
    assert.ok(tool);
    const result = await tool.execute("automatic", { query: "preferences" });
    assert.match(result.content[0].text, /Prefer small/);
    assert.equal(cloud.requests.filter(({ op }) => op === "/api/memory/recall").length, 1);
  });
}
for (const messageChannel of ["telegram", "WebChat", "", null, false]) {
  reject("N9", "channel " + messageChannel, ({ ctx }) => { ctx.messageChannel = messageChannel; });
}
for (const sender of [false, null, 1, "true"]) {
  reject("N9", "sender " + sender, ({ ctx }) => { ctx.senderIsOwner = sender; });
}
reject("N9", "origin throws", ({ ctx }) => throwsOn(ctx, "messageChannel"));

const bundled = { id: "openai", origin: "bundled", installed: true, enabled: true };
function inventoryWith(row) {
  return (method) => method === "plugins.list" ? { plugins: [row, { ...bundled, id: "cairn-memory", origin: "global" }] } : callGateway(method);
}
test("S1 ignores unknown catalog offers and disabled bundled plugins", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  for (const row of [
    { id: "discord", origin: "official", installed: false, enabled: false },
    { ...bundled, id: "unknown", enabled: false },
    { ...bundled, id: "telegram", enabled: false, category: "channel", channelIds: ["telegram"] },
  ]) {
    assert.equal(await withSetupPermit(f.api, inventoryWith(row), () => true, () => false), true);
  }
  assert.equal(cloud.requests.length, 0);
});

for (const [name, call] of [
  ["unreachable", async () => unreadable()], ["throws", unreadable], ["missing", () => ({})],
  ["accounts type", () => ({ channelAccounts: [] })], ["account list type", () => ({ channelAccounts: { x: {} } })],
  ...["running", "stopped", "suppressed"].map((state) => [state, () => ({ channelAccounts: { telegram: [{ state }] } })]),
  ...[null, {}, [null]].map((plugins) => ["plugins " + JSON.stringify(plugins), (method) =>
    method === "plugins.list" ? { plugins } : callGateway(method)]),
  ...Object.entries({
    "enabled bundled channel": { id: "telegram", category: "channel" },
    "enabled bundled entrance": { id: "mcp-relay" },
    "enabled unknown bundled plugin": { id: "unknown" },
    "enabled external install": { id: "unknown", origin: "global" },
    "disabled external install": { id: "unknown", origin: "workspace", enabled: false },
    "external install with recognised id": { origin: "global" },
    "channel category on recognised id": { id: "knowledge", category: "channel" },
    "channel categories": { categories: ["channels"] },
    "declared channel ids": { channelIds: ["x"] },
    "invalid category": { category: {} },
    "invalid enabled": { enabled: "false" },
    "invalid installed": { installed: "false" },
    "invalid origin": { origin: null, id: "cairn-memory" },
    "invalid catalog id": { id: 42, installed: false },
    "missing catalog origin": { id: "discord", installed: false, origin: undefined },
  }).map(([name, fields]) => [name, inventoryWith({ ...bundled, ...fields })]),
]) test("S1 " + name, async (t) => {
  const cloud = await fakeCloud(t);
  await refusedSetup(cloud, host(cloud), "S1", call);
});

async function refusedPlugins(cloud, f) {
  assert.equal(f.factory.create(f.ctx), null);
  assert.ok((await runtimeFailures(f.api, f.ctx)).includes("N6"));
  await refusedCall(cloud, f);
  await refusedSetup(cloud, f, "N6");
}

for (const [name, change] of [
  ...["mcp-relay", "session-share", "unknown", false, null, undefined].map((value) =>
    ["contextEngine " + value, (p) => { p.slots.contextEngine = value; }]),
  ...["allow", "deny", "unknown"].map((key) => ["plugins " + key, (p) => { p[key] = []; }]),
  ["unknown slot", (p) => { p.slots.future = "legacy"; }],
  ["unknown load key", (p) => { p.load = { paths: [], other: true }; }],
  ["entries symbol", (p) => { p.entries[Symbol()] = {}; }],
  ["installs symbol", (p) => { p.installs = { [Symbol()]: {} }; }],
  ["hidden enabled entry", (p) => Object.defineProperty(p.entries, "unknown", { value: { enabled: true } })],
  ["missing paths", (p) => { p.load = {}; }],
  ["missing memory", (p) => { delete p.slots.memory; }],
  ["memory type", (p) => { p.slots.memory = 1; }],
  ["slot getter", (p) => throwsOn(p.slots, "contextEngine")],
  ["slots type", (p) => { p.slots = []; }],
  ["load type", (p) => { p.load = null; }],
  ...["plugins", "slots", "load"].flatMap((key) =>
    ["symbol", "prototype", "hidden"].map((kind) => [key + " " + kind, (p) => {
      p.load = { paths: [] };
      const section = key === "plugins" ? p : p[key];
      if (kind === "prototype") Object.setPrototypeOf(section, { other: true });
      else Object.defineProperty(section, kind === "symbol" ? Symbol() : "other", { value: true });
    }])),
]) test("N6 " + name, async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  change(f.config.plugins);
  await refusedPlugins(cloud, f);
});

for (const memory of ["mcp-relay", "memory-core", "unknown", ""]) {
  test("N6 memory slot " + JSON.stringify(memory), async (t) => {
    const cloud = await fakeCloud(t), f = host(cloud);
    f.config.plugins.slots.memory = memory;
    assert.deepEqual(await runtimeFailures(f.api, f.ctx), ["N6"]);
    await refusedPlugins(cloud, f);
  });
}

async function stateFile(cloud, sql = "CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT)") {
  await mkdir(join(cloud.root, "state"));
  const db = new DatabaseSync(join(cloud.root, "state", "openclaw.sqlite"));
  try { db.exec(sql); } finally { db.close(); }
}

test("N6 legacy, SQLite defaults and readable empty table pass", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  f.config.plugins.slots.contextEngine = "legacy";
  f.config.plugins.load = { paths: [] };
  f.config.database = { engine: "sqlite", families: { state: { engine: "sqlite" }, agent: { engine: "sqlite" } } };
  await stateFile(cloud);
  const before = sdk.opens;
  assert.ok(f.factory.create(f.ctx));
  assert.equal(sdk.opens, before + 1);
  assert.equal(await withSetupPermit(f.api, callGateway, () => true, assert.fail), true);
  assert.equal((await f.tool.execute("local", { query: "preferences" })).details.ok, true);
});

for (const [name, change] of [
  ...Object.entries({
    postgres: { engine: "postgres" }, family: { families: { state: { engine: "postgres" } } },
    otherFamily: { families: { agent: { engine: "postgres" } } },
    extra: { postgres: {} }, unknown: { future: true }, type: [], missing: undefined,
    badEngine: { engine: false }, badFamilies: { families: null }, badFamily: { families: { state: {} } },
    extraFamilyKey: { families: { state: { engine: "sqlite", path: secret } } },
    unknownFamily: { families: { other: { engine: "sqlite" } } },
    symbol: { [Symbol()]: true }, inherited: Object.create({ engine: "sqlite" }), getter: throwsOn({}, "engine"),
  }).map(([name, value]) => ["database " + name, (f) => { f.config.database = value; }]),
  ["state type", (_, t) => replaceProcess(t, "env", { ...process.env, OPENCLAW_STATE_DIR: false })],
  ["Bun", (_, t) => { versions.bun = "1.0"; t.after(() => { delete versions.bun; }); }],
]) test("N6 never opens on " + name, async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  await stateFile(cloud);
  change(f, t);
  const before = sdk.opens;
  const created = f.factory.create(f.ctx);
  assert.equal(sdk.opens, before);
  assert.equal(created, null);
  await refusedPlugins(cloud, f);
  assert.equal(sdk.opens, before);
});

for (const [name, change] of [
  ["state getter", (_, t) => replaceProcess(t, "env", throwsOn({ ...process.env }, "OPENCLAW_HOME"))],
  ...["OPENCLAW_STATE_DIR", "OPENCLAW_HOME", "OPENCLAW_PROFILE"].map((key) =>
    [key, (_, t) => replaceProcess(t, "env", { ...process.env, [key]: "other" })]),
  ...["--profile", "--profile=other", "--dev"].map((arg) => [arg, (_, t) => replaceProcess(t, "argv", arg === "--profile" ? [arg, "other"] : [arg])]),
]) test("N6 uses the host state directory with " + name, async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  await stateFile(cloud);
  change(f, t);
  const before = sdk.opens;
  assert.deepEqual(await runtimeFailures(f.api, f.ctx), []);
  assert.equal(sdk.opens, before + 1);
  assert.equal(sdk.lastPath, join(cloud.root, "state", "openclaw.sqlite"));
});

test("N6 refuses a third-party install in relocated state", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  replaceProcess(t, "env", { ...process.env, OPENCLAW_STATE_DIR: cloud.root });
  await stateFile(cloud, `CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT);
    INSERT INTO config_machine_state VALUES ('plugins.installedIndex', '{"index":{"installRecords":{"third-party":{"source":"npm"}}}}')`);
  await refusedPlugins(cloud, f);
  assert.equal(sdk.lastPath, join(cloud.root, "state", "openclaw.sqlite"));
});

test("N6 a slot change during a request withholds the response", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  cloud.beforeReply = () => { f.config.plugins.slots.contextEngine = "mcp-relay"; };
  assert.deepEqual(await f.tool.execute("local", { query: "preferences" }), refused);
  assert.equal(cloud.requests.length, 1);
  cloud.requests.length = 0;
  await refusedPlugins(cloud, f);
});

test("N6 missing table refuses", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  await stateFile(cloud, "CREATE TABLE unrelated (id TEXT)");
  await refusedPlugins(cloud, f);
});

test("N6 malformed install JSON stays private", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud), lines = [];
  const planted = "row-only-distinctive-372ac";
  await stateFile(cloud, `CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT);
    INSERT INTO config_machine_state VALUES ('plugins.installedIndex', '${planted}{')`);
  f.api.logger = { warn: (...args) => lines.push(args) };
  for (const stream of [process.stdout, process.stderr]) t.mock.method(stream, "write", (text) => {
    lines.push(String(text));
    return true;
  });
  try {
    assert.deepEqual(await runtimeFailures(f.api, f.ctx), ["N6"]);
    await refusedPlugins(cloud, f);
    assert.equal(await runSetup(f.api, { io: { ask: assert.fail, print: (line) => lines.push(line) } }), false);
    assert.equal(cloud.requests.length, 0);
  } catch (error) {
    assert.equal(String(error).includes(planted), false);
    throw error;
  }
  assert.ok(lines.some(([line]) => line.startsWith("Cairn is off: N6")));
  assert.equal(JSON.stringify(lines).includes(planted), false);
});

for (const [method, field, values] of [
  ...["channels.status", "plugins.list"].map((method) => [method, "partial", [true, null, 0, undefined]]),
  ...["channelOrder", "channelMeta", "warnings", "statusIssues"].map((key) => ["channels.status", key, [["x"], {}, null]]),
  ...["channels", "channelLabels", "channelDetailLabels", "channelSystemImages", "channelDefaultAccountId"]
    .map((key) => ["channels.status", key, [{ x: {} }, [], null, Object.create({ x: true }), { [Symbol()]: true }]]),
  ["plugins.list", "plugins", [[], [bundled], [{ ...bundled, id: "cairn-memory", installed: false }]]],
]) for (const [index, value] of [...values, unreadable].entries()) {
  test(`S1 ${method} ${field} variant ${index}`, async (t) => {
    const cloud = await fakeCloud(t);
    await refusedSetup(cloud, host(cloud), "S1", async (rpc) => {
      const result = await callGateway(rpc);
      if (rpc !== method) return result;
      return value === unreadable ? throwsOn(result, field) : { ...result, [field]: value };
    });
  });
}

for (const [index, diagnostics] of [[{ level: "error" }], {}, null, unreadable].entries()) {
  test(`S1 ignores plugins.list diagnostics variant ${index}`, async (t) => {
    const cloud = await fakeCloud(t), f = host(cloud);
    const inventory = async (rpc) => {
      const result = await callGateway(rpc);
      if (rpc !== "plugins.list") return result;
      return diagnostics === unreadable ? throwsOn(result, "diagnostics") : { ...result, diagnostics };
    };
    assert.equal(await withSetupPermit(f.api, inventory, () => true, assert.fail), true);
    assert.equal(cloud.requests.length, 0);
  });
}

test("S1 explicit complete replies pass", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  const complete = async (rpc) => ({ ...await callGateway(rpc), partial: false });
  assert.equal(await withSetupPermit(f.api, complete, () => true, assert.fail), true);
  assert.equal(cloud.requests.length, 0);
});

test("no value leaks", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  ambient(f, t);
  f.config.gateway.auth.mode = secret;
  const lines = [];
  f.api.logger = { warn: (...args) => lines.push(args) };
  const messages = [];
  for (const stream of [process.stdout, process.stderr]) t.mock.method(stream, "write", (text) => { messages.push(String(text)); return true; });
  try {
    await refusedCall(cloud, f);
    await refusedSetup(cloud, f, "N7", unreadable);
    assert.deepEqual(await runtimeFailures(f.api, f.ctx), ["N4", "N7"]);
  } catch (error) {
    assert.equal(String(error).includes(secret), false);
    throw error;
  }
  assert.equal(messages.join("").includes(secret), false);
  assert.equal(JSON.stringify(lines).includes(secret), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0][0], /^Cairn is off: N4: remove channel variables from the Gateway's environment: TELEGRAM_BOT_TOKEN; N7: /);
});

for (const records of [{ unknown: { source: "npm" } }, { telegram: { source: "path" } }, [], null, { openai: {} }, "invalid"]) {
  test("N6 persisted installs " + JSON.stringify(records), async (t) => {
    const cloud = await fakeCloud(t), f = host(cloud);
    f.config.plugins.entries.unknown = { enabled: false };
    await mkdir(join(cloud.root, "state"));
    const db = new DatabaseSync(join(cloud.root, "state", "openclaw.sqlite"));
    try {
      db.exec("CREATE TABLE config_machine_state (state_key TEXT PRIMARY KEY, value_json TEXT)");
      const put = db.prepare("INSERT OR REPLACE INTO config_machine_state VALUES ('plugins.installedIndex', ?)");
      put.run(JSON.stringify({ index: { installRecords: { "cairn-memory": { source: "clawhub" } } } }));
      assert.ok(f.factory.create(f.ctx));
      put.run(records === "invalid" ? "{" : JSON.stringify({ index: { installRecords: records } }));
    } finally { db.close(); }
    assert.equal(f.factory.create(f.ctx), null);
    await refusedCall(cloud, f);
    await refusedSetup(cloud, f, "N6");
  });
}

test("N6 managed npm recovery", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  const project = join(cloud.root, "npm", "projects", "example");
  const dir = join(project, "node_modules", "example");
  await mkdir(dir, { recursive: true });
  await writeFile(join(project, "package.json"), JSON.stringify({ dependencies: { example: "1" } }));
  for (const id of ["cairn-memory", "unknown"]) {
    await writeFile(join(dir, "openclaw.plugin.json"), JSON.stringify({ id }));
    assert.equal(Boolean(f.factory.create(f.ctx)), id === "cairn-memory");
  }
  await refusedCall(cloud, f);
  await refusedSetup(cloud, f, "N6");
});

test("N6 retired install store", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  await mkdir(join(cloud.root, "plugins"));
  await writeFile(join(cloud.root, "plugins", "installs.json"), "{}");
  assert.equal(f.factory.create(f.ctx), null);
  await refusedCall(cloud, f);
  await refusedSetup(cloud, f, "N6");
});

test("N6 unreadable install database", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  await mkdir(join(cloud.root, "state"));
  await writeFile(join(cloud.root, "state", "openclaw.sqlite"), secret);
  assert.equal(f.factory.create(f.ctx), null);
  await refusedCall(cloud, f);
  await refusedSetup(cloud, f, "N6");
});

test("N3 SDK channel ids unavailable", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  const blocker = registerHooks({ resolve(specifier, context, next) {
    if (specifier === "openclaw/plugin-sdk/chat-channel-ids") unreadable();
    return next(specifier, context);
  } });
  try {
    await refusedCall(cloud, f);
    await refusedSetup(cloud, f, "N3");
  } finally { blocker.deregister(); }
});

test("empty controls and password authentication pass", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  f.config.commands = { ownerAllowFrom: [] };
  f.config.channels = {};
  f.config.gateway.auth = { mode: "password", allowTailscale: false };
  f.config.gateway.trustedProxies = [];
  replaceProcess(t, "env", { ...process.env, REEF_EMPTY: "" });
  assert.deepEqual(await runtimeFailures(f.api, f.ctx), []);
  delete f.config.gateway.auth;
  assert.deepEqual(await runtimeFailures(f.api, f.ctx), []);
});

test("stock Gateway with Knowledge runs setup and serves local owner and helper", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  const config = onboard({ plugins: { entries: { anthropic: {}, codex: {},
    openai: { enabled: true }, "cairn-memory": { enabled: true } } } });
  f.api.runtime.config = { current: () => config, mutateConfigFile: ({ mutate }) => mutate(config) };
  const answers = ["", TOKEN, ""], fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, options) => fetch(url.replace("https://cairn.ink", cloud.endpoint), options));
  assert.equal(await runSetup(f.api, { io: { ask: () => answers.shift(), print() {} } }), true);
  assert.equal(answers.length, 0);
  settings(config).token = TOKEN;
  f.ctx.getRuntimeConfig = () => config;
  f.ctx.senderIsOwner = true;
  assert.deepEqual(await runtimeFailures(f.api, f.ctx), []);
  for (const factory of Object.values(f.factories)) assert.ok(factory.create(f.ctx));
  const ids = new Set(f.reads.map(({ channel }) => channel));
  const { BUNDLED_CHAT_CHANNEL_IDS } = await import("openclaw/plugin-sdk/chat-channel-ids");
  assert.deepEqual(ids, new Set([...BUNDLED_CHAT_CHANNEL_IDS,
    "a2a", "reef", "telegram", "x", "agentmail", "buzz", "clickclack", "discord", "feishu", "googlechat",
    "imessage", "irc", "line", "matrix", "mattermost", "msteams", "nextcloud-talk", "nostr", "openclaw-weixin",
    "openclaw-zaloclawbot", "qqbot", "raft", "signal", "slack", "sms", "synology-chat", "tlon", "twitch",
    "wecom", "whatsapp", "yuanbao", "zalo", "zalouser"]));
  assert.ok(f.reads.every(({ accountId }) => accountId === "default"));
  for (const owner of [true, false]) {
    if (!owner) delete f.ctx.senderIsOwner;
    const result = await f.factory.create(f.ctx).execute("local", { query: "preferences" });
    assert.match(result.content[0].text, /Prefer small/);
  }
});

test("new approval between pause checks stops further requests", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  cloud.beforeReply = () => approval(f);
  assert.deepEqual(await f.tool.execute("local", { query: "preferences" }), refused);
  assert.equal(cloud.requests.length, 1);
});

test("N10 conversation access only records ingress and pairing", async () => {
  const dir = new URL("../src/", import.meta.url);
  const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.contracts.conversationAccess, ["read"]);
  // OpenClaw 2026.12.7 docs/plugins/hooks.md:125-132.
  const otherHooks = /before_model_resolve|agent_turn_prepare|before_prompt_build|before_model_request|before_agent_reply|llm_input|llm_output|before_agent_finalize|agent_end|before_agent_run/;
  const sites = [];
  for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const source = await readFile(join(file.parentPath, file.name), "utf8");
    assert.doesNotMatch(source, otherHooks);
    const remaining = source.replace(/export function observeIngress\(api\) \{[\s\S]*?\n\}/g, (body) => {
      sites.push(file.name);
      assert.equal(body.replace(/\/\*[^*]*\*\//g, "").replace(/\s+/g, " "),
        'export function observeIngress(api) { for (const hook of ["before_channel_ingress", "channel_pairing_requested"]) { ' +
        'try { api.on(hook, () => { ingressSeen = true; }); } catch { } } }');
      return "";
    });
    assert.doesNotMatch(remaining, /\bapi\s*\.\s*on\b|before_channel_ingress|channel_pairing_requested/);
  }
  assert.deepEqual(sites, ["privacy.mjs"]);
});

test("N10 a denied ingress registration still attempts the pairing hook", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  const installed = [];
  f.api.on = (name) => { installed.push(name); throw new Error(secret); };
  plugin.register(f.api);
  assert.deepEqual(installed, ["before_channel_ingress", "channel_pairing_requested"]);
  assert.ok(f.factory.create(f.ctx));
});

test("N10 denied registration still loads", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  f.api.on = unreadable;
  plugin.register(f.api);
  assert.equal((await f.tool.execute("local", { query: "preferences" })).details.ok, true);
});
test("N10 ingress disables existing and later tools", async (t) => {
  const cloud = await fakeCloud(t), f = host(cloud);
  assert.equal((await f.tool.execute("local", { query: "preferences" })).details.ok, true);
  cloud.requests.length = 0;
  const lines = [];
  f.api.logger = { warn: (line) => lines.push(line) };
  for (const hook of ["before_channel_ingress", "channel_pairing_requested"]) {
    const keys = Reflect.ownKeys(process);
    f.listeners[hook](throwsOn({}, "event"));
    assert.deepEqual(Reflect.ownKeys(process), keys);
    assert.equal(f.factory.create(f.ctx), null);
    assert.deepEqual(await runtimeFailures(f.api, f.ctx), ["N10"]);
    await refusedCall(cloud, f);
    assert.deepEqual(lines, ["Cairn is off: N10: a channel delivered a message or asked for pairing; remove the channel and restart the Gateway"]);
    assert.equal(host(cloud).tool, null);
    const reloadApi = { ...f.api, logger: undefined };
    const reloaded = await import(`../src/privacy.mjs?reload=${hook}`);
    assert.ok(!reloaded.factoryFailures(reloadApi, f.ctx).includes("N10"));
    const listeners = {};
    reloaded.observeIngress({ on(name, cb) { listeners[name] = cb; } });
    listeners[hook]();
    assert.ok(reloaded.factoryFailures(reloadApi, f.ctx).includes("N10"));
  }
});
