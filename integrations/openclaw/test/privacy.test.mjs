import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { createTerminal } from "../src/terminal.mjs";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { fakeCloud, context, TOKEN } from "./cloud.mjs";
import { sdk } from "./privacy-sdk.mjs";

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (["openclaw/plugin-sdk/device-bootstrap", "openclaw/plugin-sdk/memory-host-core"].includes(specifier)) {
      return { url: new URL("./privacy-sdk.mjs", import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { default: plugin } = await import("../src/index.mjs");
const { configFailures, runtimeFailures, withToolPermit } = await import("../src/privacy.mjs");
const { requestJson, failure } = await import("../src/hosted.mjs");
const { withRecallPause } = await import("../src/pause.mjs");
const { runSetup } = await import("../src/setup.mjs");
const { onboard, runtimeConfig } = await import("./private-host.mjs");
hooks.deregister();

const unreadable = () => { throw new Error("private-id"); };
const throwsOn = (obj, key) => Object.defineProperty(obj, key, { get: unreadable, enumerable: true });
const admin = { role: "operator", approvedScopes: ["operator.admin"] };
const denied = failure("cairn_agent_not_private");
const refused = { details: denied, content: [{ type: "text", text: JSON.stringify(denied) }] };
const settings = (config) => config.plugins.entries["cairn-memory"].config;
function host(cloud) {
  sdk.registration = () => ({ capability: { providerRuntime: {} } });
  sdk.devices = async () => ({ pending: [], paired: [admin] });
  const config = runtimeConfig(cloud);
  settings(config).ownerAccounts = ["chat:me", "42"];
  config.commands = { ownerAllowFrom: ["Chat:Me", 42] };
  const root = { dmPolicy: "pairing", groupPolicy: "disabled", accounts: { second: {} } };
  config.channels = { chat: root };
  const reads = [], factories = {};
  const pairing = { async readAllowFromStore(input) { reads.push(input); return []; } };
  const api = { registerCli() {}, registerTool(factory, { name }) { factories[name] = factory; },
    runtime: { state: { resolveStateDir: () => cloud.root }, config: { current: () => config }, channel: { pairing } } };
  plugin.register(api);
  const ctx = { ...context(cloud), getRuntimeConfig: () => config };
  const factory = factories.cairn_recall_memory;
  return { config, ctx, api, root, pairing, reads, factory, tool: factory.create(ctx) };
}

test("fresh onboard requires only the Knowledge slot and explicit session visibility in addition to loopback", () => {
  assert.deepEqual(configFailures(onboard()), []);
  assert.deepEqual(configFailures(onboard({ tools: { profile: "full" } })), ["O7"]);
  const config = onboard();
  delete config.plugins;
  assert.deepEqual(configFailures(config), ["O1"]);
});

test("O1–O9 pass with scoped and bare owners, overrides, inherited policies and operator tokens", async (t) => {
  const cloud = await fakeCloud(t);
  const { config, root, pairing, reads, tool } = host(cloud);
  config.tools.sessions.visibility = "self";
  config.channels.defaults = { groupPolicy: "disabled" };
  Object.assign(root, { dmPolicy: "allowlist", allowFrom: [" CHAT:me ", "42"], groupPolicy: "allowlist",
    groups: {}, guilds: [], rooms: {}, channels: [], groupAllowFrom: [] });
  root.accounts.second = { dmPolicy: "disabled", allowFrom: [], groupPolicy: "disabled" };
  root.accounts.third = {};
  config.channels.other = { dmPolicy: "pairing", allowFrom: [42], groupPolicy: "disabled" };
  pairing.readAllowFromStore = async (input) => { reads.push(input); return input.channel === "chat" ? ["ME"] : [42]; };
  sdk.devices = async () => ({ pending: [{}], paired: [{ ...admin, roles: ["operator"], tokens: { a: { role: "operator" } } }] });
  const result = await tool.execute("owner", { query: "preferences" });
  assert.match(result.content[0].text, /Prefer small/);
  const expected = ["default", "second", "third"].map((accountId) => ({ channel: "chat", accountId }));
  expected.push({ channel: "other", accountId: "default" });
  assert.deepEqual(reads, [...expected, ...expected]);
});

function reject(rule, name, change) {
  test(rule + " " + name, async (t) => {
    const cloud = await fakeCloud(t), fixture = host(cloud);
    const { api, ctx, factory, tool } = fixture;
    change(fixture);
    const created = factory.create(ctx);
    if (["O4", "O6"].includes(rule)) assert.ok(created);
    else assert.equal(created, null);
    assert.ok((await runtimeFailures(api, ctx)).includes(rule));
    assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
    assert.equal(cloud.requests.length, 0);
  });
}
for (const [name, reader] of [
  ["missing registration", () => undefined], ["legacy runtime", () => ({ capability: { runtime: {} } })],
  ["wrong provider type", () => ({ capability: { providerRuntime: true } })], ["registration throws", unreadable],
]) reject("O1", name, () => { sdk.registration = reader; });
for (const owners of ["me", null, [""], ["   "], ["*"], [false], [Infinity], [{}], ["chat:"]]) {
  reject("O2", "owner list " + String(owners), ({ config }) => { config.commands.ownerAllowFrom = owners; });
}
reject("O2", "owner reader throws", ({ config }) => throwsOn(config.commands, "ownerAllowFrom"));
for (const [name, fields] of [
  ["undefined", { dmPolicy: undefined }], ["open", { dmPolicy: "open" }], ["unknown", { dmPolicy: "other" }],
  ["wrong type", { dmPolicy: [] }], ["allowlist absent", { dmPolicy: "allowlist" }],
  ["empty allowlist", { dmPolicy: "allowlist", allowFrom: [] }], ["wrong list", { allowFrom: "me" }],
  ["legacy policy", { dm: { policy: "disabled" } }], ["legacy allowFrom", { dm: { allowFrom: [] } }],
  ["disabled with stranger", { dmPolicy: "disabled", allowFrom: ["other"] }],
  ["allowlist with stranger", { dmPolicy: "allowlist", allowFrom: ["me", "other"] }],
]) reject("O3", name, ({ root }) => Object.assign(root, fields));
for (const value of ["*", "accessGroup:friends", "other", "else:me", "", {}, true, NaN]) {
  reject("O3", "pairing allowFrom " + String(value), ({ root }) => { root.accounts.second.allowFrom = [value]; });
}
reject("O3", "policy missing", ({ root }) => { delete root.dmPolicy; });
reject("O3", "account policy overrides root", ({ root }) => { root.accounts.second.dmPolicy = "open"; });
reject("O3", "account reader throws", ({ root }) => throwsOn(root.accounts, "second"));
reject("O3", "malformed accounts", ({ root }) => { root.accounts = []; });
reject("O3", "no owner list", ({ config, root }) => { delete config.commands; settings(config).ownerAccounts = []; root.allowFrom = [42]; });
reject("O3", "owner on another channel", ({ config, root }) => { config.commands.ownerAllowFrom = settings(config).ownerAccounts = ["other:me"]; root.allowFrom = ["me"]; });
reject("O4", "non-owner approval", ({ pairing }) => { pairing.readAllowFromStore = async ({ accountId }) => accountId === "second" ? ["other"] : []; });
reject("O4", "absent owners", ({ config, pairing }) => { delete config.commands; settings(config).ownerAccounts = []; pairing.readAllowFromStore = async () => [42]; });
reject("O4", "empty owners", ({ config, pairing }) => { config.commands.ownerAllowFrom = settings(config).ownerAccounts = []; pairing.readAllowFromStore = async () => [42]; });
for (const [name, reader] of [["rejection", async () => unreadable()], ["throws", unreadable], ["non-array", async () => ({})],
  ["invalid id", async () => [null]], ["wildcard", async () => ["*"]]]) {
  reject("O4", name, ({ pairing }) => { pairing.readAllowFromStore = reader; });
}
reject("O5", "malformed groupAllowFrom", ({ root }) => { root.groupAllowFrom = {}; });
reject("O5", "missing policy", ({ root }) => { delete root.groupPolicy; });
for (const policy of ["open", "other", false]) {
  reject("O5", "account " + policy, ({ root }) => { root.accounts.second.groupPolicy = policy; });
  reject("O5", "defaults " + policy, ({ config }) => { config.channels.defaults = { groupPolicy: policy }; });
}
for (const key of ["groups", "guilds", "channels", "rooms", "groupAllowFrom"]) {
  reject("O5", key, ({ root }) => { root.groupPolicy = "allowlist"; root.accounts.second[key] = ["target"]; });
}
reject("O5", "disabled with targets", ({ root }) => { root.groups = { room: {} }; });
reject("O5", "malformed targets", ({ root }) => { root.rooms = ""; });
reject("O5", "reader throws", ({ root }) => throwsOn(root, "groupPolicy"));
for (const [name, device] of [
  ["node", { ...admin, role: "node" }], ["mixed roles", { ...admin, roles: ["operator", "node"] }],
  ["token role", { ...admin, tokens: { node: { role: "node" } } }], ["no roles", { approvedScopes: admin.approvedScopes }],
  ["missing scopes", { role: "operator" }], ["no admin", { ...admin, approvedScopes: ["operator.read"] }],
  ["bad roles", { ...admin, roles: "operator" }], ["non-string role", { ...admin, roles: [null] }],
  ["bad tokens", { ...admin, tokens: [] }], ["missing token role", { ...admin, tokens: { a: {} } }],
  ["bad scopes", { ...admin, approvedScopes: "operator.admin" }], ["bad device", null],
]) reject("O6", name, () => { sdk.devices = async () => ({ pending: [], paired: [admin, device] }); });
reject("O6", "rejection", () => { sdk.devices = async () => unreadable(); });
reject("O6", "reader throws", () => { sdk.devices = unreadable; });
reject("O6", "missing paired", () => { sdk.devices = async () => ({}); });
reject("O6", "non-array paired", () => { sdk.devices = async () => ({ paired: {} }); });
reject("O7", "absent visibility", ({ config }) => { delete config.tools.sessions.visibility; });
for (const visibility of ["all", "agent", "unknown", false]) {
  reject("O7", String(visibility), ({ config }) => { config.tools.sessions.visibility = visibility; });
}
reject("O7", "send even when false", ({ config }) => { config.agents = { entries: { other: { tools: { agentToAgent: { send: false } } } } }; });
reject("O7", "config throws", ({ ctx }) => { ctx.getRuntimeConfig = unreadable; });
reject("O7", "malformed entries", ({ config }) => { config.agents = { entries: [] }; });
reject("O7", "reader throws", ({ config }) => throwsOn(config.tools, "sessions"));
reject("O8", "absent bind", ({ config }) => { delete config.gateway.bind; });
for (const [name, value] of Object.entries({
  "gateway.bind": "lan", "gateway.tailscale.mode": "serve", "gateway.http.endpoints.chatCompletions.enabled": true,
  "gateway.http.endpoints.responses.enabled": true, "hooks.enabled": true, "channels.a2a": { dmPolicy: "disabled", groupPolicy: "disabled" },
  "plugins.entries.session-share.enabled": true, "plugins.entries.admin-http-rpc.enabled": true,
  "gateway.roles": {}, "gateway.auth.identityScopes": [], "gateway.openclawId.enabled": true,
  "gateway.http": [], "plugins.entries.session-share": { enabled: "false" },
})) reject("O8", name, ({ config }) => {
  const keys = name.split("."), key = keys.pop();
  keys.reduce((parent, key) => parent[key] ??= {}, config)[key] = value;
});
reject("O8", "reader throws", ({ config }) => throwsOn(config.gateway, "bind"));
for (const audience of [undefined, "owner-private", { kind: "conversation" }, { kind: "other" }]) {
  reject("O9", "recall helper audience " + JSON.stringify(audience), ({ ctx }) => { ctx.memoryAudience = audience; });
}
reject("O9", "reader throws", ({ ctx }) => throwsOn(ctx, "memoryAudience"));

test("second check withholds the Cairn response after a new approval", async (t) => {
  const cloud = await fakeCloud(t), { pairing, tool } = host(cloud);
  cloud.beforeReply = (op) => {
    if (op === "/api/memory/recall") pairing.readAllowFromStore = async () => ["private-id"];
  };
  assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
  assert.equal(cloud.requests.filter(({ op }) => op === "/api/memory/recall").length, 1);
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
  assert.deepEqual(sites, ["hosted.mjs:26"]);
});

for (const reason of ["all", "unreadable", "slot type", "slot missing", "slot throws", "pairing", "device"]) {
  test("setup refuses before prompting or writing: " + reason, async (t) => {
    const cloud = await fakeCloud(t), { api, config, root, pairing } = host(cloud);
    delete config.commands;
    if (reason === "all") {
      config.commands = { ownerAllowFrom: ["*"] };
      root.dmPolicy = root.groupPolicy = "open";
      config.plugins.slots.memory = "memory-core";
      delete config.tools.sessions;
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
    assert.equal(lines[0], "Cairn was not set up: someone other than the owner could reach this agent, or a setting does not show that nobody can.");
    assert.equal(lines.at(-1), "Nothing saved.");
    assert.doesNotMatch(lines.join("\n"), /private-id|synthetic-memory-token/);
    if (reason === "all") assert.equal(lines[2], "- O2: the owner list changed since setup; run openclaw cairn setup again and confirm it");
    if (reason === "all") assert.deepEqual(lines.slice(1, -3).map((line) => line.slice(2, 4)), ["O1", "O2", "O3", "O4", "O5", "O6", "O7", "O8"]);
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
  assert.equal(lines.at(-1), "Cairn turns itself off when these settings no longer show that only you can reach this agent.");
});

reject("O2", "setup predates ownerAccounts", ({ config }) => { delete settings(config).ownerAccounts; });
reject("O2", "pinned list throws", ({ config }) => throwsOn(settings(config), "ownerAccounts"));
for (const [name, value] of [
  ["scalar", "me"], ["numeric", [42]], ["blank", [" "]], ["wildcard", ["*"]], ["empty id", ["chat:"]],
  ["too many", Array(65).fill("me")], ["too long", ["x".repeat(201)]],
]) reject("O2", "invalid pin " + name, ({ config }) => {
  delete config.commands;
  settings(config).ownerAccounts = value;
});
reject("O2", "channel owner expanded to bare id", ({ config }) => { config.commands.ownerAllowFrom = ["me"]; });
reject("O3", "allowFrom in host list alone", ({ config, root }) => {
  config.commands.ownerAllowFrom.push("chat:new");
  root.allowFrom = ["new"];
});

test("a shorter host list still uses pinned accounts for senders and pairings", async (t) => {
  const cloud = await fakeCloud(t), { config, root, pairing, factory, ctx } = host(cloud);
  config.commands.ownerAllowFrom = [" CHAT:ME "];
  root.allowFrom = [42];
  pairing.readAllowFromStore = async () => ["42"];
  assert.match((await factory.create(ctx).execute("owner", { query: "preferences" })).content[0].text, /Prefer small/);
});

const question = "Are all of these your own accounts? [y/N]";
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
  const answers = ["y", cloud.endpoint, TOKEN.slice(0, 4) + "\t" + TOKEN.slice(4)];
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

const accepted = ["y", " YeS ", " y\t"];
for (const answer of ["y？", "ｙ", "y \u00a0x", "yes！", "y\tes", "ye\x01s", "y\0", "y\u0085", ...accepted]) {
  test("terminal owner confirmation: " + JSON.stringify(answer).replace("\u0085", "\\u0085"), async (t) => {
    const cloud = await fakeCloud(t), { api, config } = host(cloud);
    const before = JSON.stringify(config);
    const { io, input, transcript } = fakeTerminal();
    const writes = t.mock.fn();
    api.runtime.config.mutateConfigFile = writes;
    const prompts = [];
    const ask = io.ask;
    io.ask = (prompt, hidden) => {
      prompts.push(prompt);
      const result = ask(prompt, hidden);
      input.write(prompts.length === 1 ? answer + "\r" : "\x03");
      return result;
    };
    const result = await runSetup(api, { io });
    if (accepted.includes(answer)) {
      assert.equal(prompts[0], question);
      assert.match(prompts[1], /^Cairn endpoint /);
    } else {
      assert.equal(result, false);
      assert.deepEqual(prompts, [question]);
      assert.equal(transcript(), ["OpenClaw treats these accounts as the owner:", "- Chat:Me", "- 42",
        question + " " + answer.replace(/[\t\x01\0\u0085]/g, ""), "Cairn was not set up: the owner list was not confirmed.", "Nothing saved.", ""].join("\n"));
    }
    assert.equal(cloud.requests.length, 0);
    assert.equal(writes.mock.callCount(), 0);
    assert.equal(JSON.stringify(config), before);
    assert.deepEqual(await readdir(cloud.root), []);
  });
}

for (const answer of ["n", "", "maybe", undefined, "non-interactive"]) {
  test("owner confirmation refuses before credentials: " + String(answer), async (t) => {
    const cloud = await fakeCloud(t), { api, config } = host(cloud);
    const bytes = JSON.stringify(config), lines = [], prompts = [];
    const path = join(cloud.root, "openclaw.json");
    await writeFile(path, bytes);
    let writes = 0;
    api.runtime.config.mutateConfigFile = async ({ mutate }) => {
      writes++;
      mutate(config);
      await writeFile(path, JSON.stringify(config));
    };
    const io = { print: (line) => lines.push(line), ask(prompt) { prompts.push(prompt); return answer; } };
    if (answer === "non-interactive") {
      assert.ok(!process.stdin.isTTY);
      t.mock.method(process.stderr, "write", (line) => { lines.push(line.trimEnd()); return true; });
      assert.equal(await runSetup(api), false);
    } else assert.equal(await runSetup(api, { io }), false);
    assert.deepEqual(prompts, answer === "non-interactive" ? [] : [question]);
    assert.deepEqual(lines, ["OpenClaw treats these accounts as the owner:", "- Chat:Me", "- 42",
      "Cairn was not set up: the owner list was not confirmed.", "Nothing saved."]);
    assert.equal(cloud.requests.length, 0);
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(config), bytes);
    assert.equal(await readFile(path, "utf8"), bytes);
    assert.deepEqual(await readdir(cloud.root), ["openclaw.json"]);
  });
}

test("first approved pairing cannot become an owner until setup confirms it", async (t) => {
  const cloud = await fakeCloud(t), { api, config, factory, ctx, pairing } = host(cloud);
  delete config.commands;
  delete config.plugins.entries;
  config.channels = { telegram: { dmPolicy: "pairing", groupPolicy: "disabled" } };
  api.runtime.config.mutateConfigFile = ({ mutate }) => mutate(config);
  async function setup(...confirmation) {
    const answers = [...confirmation, cloud.endpoint, TOKEN, "n"], lines = [];
    assert.equal(await runSetup(api, { io: { print: (line) => lines.push(line),
      ask(prompt) { lines.push(prompt); return answers.shift(); } } }), true);
    assert.equal(answers.length, 0);
    // Model the Gateway resolving the stored SecretRef for the tool.
    settings(config).token = TOKEN;
    return lines;
  }
  await setup();
  assert.deepEqual(settings(config).ownerAccounts, []);
  const tool = factory.create(ctx);
  assert.ok(tool);
  cloud.requests.length = 0;
  config.commands = { ownerAllowFrom: ["telegram:222"] };
  pairing.readAllowFromStore = async () => [222];
  assert.equal(factory.create(ctx), null);
  assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
  assert.equal(cloud.requests.length, 0);
  assert.deepEqual(await runtimeFailures(api, ctx), ["O2", "O4"]);

  const lines = await setup("y");
  assert.deepEqual(lines.slice(0, 3), ["OpenClaw treats these accounts as the owner:", "- telegram:222", question]);
  assert.match(lines[3], /^Cairn endpoint /);
  assert.deepEqual(settings(config).ownerAccounts, ["telegram:222"]);
  const result = await factory.create(ctx).execute("owner", { query: "preferences" });
  assert.match(result.content[0].text, /Prefer small/);
  config.commands.ownerAllowFrom = [222];
  await setup(" YeS ");
  assert.deepEqual(settings(config).ownerAccounts, ["222"]);
});

test("owner list growth during recall withholds the response even without a pairing", async (t) => {
  const cloud = await fakeCloud(t), { config, tool } = host(cloud);
  cloud.beforeReply = (op) => {
    if (op === "/api/memory/recall") config.commands.ownerAllowFrom.push("chat:new");
  };
  assert.deepEqual(await tool.execute("automatic", { query: "preferences" }), refused);
  assert.equal(cloud.requests.filter(({ op }) => op === "/api/memory/recall").length, 1);
});
