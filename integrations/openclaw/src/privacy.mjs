import { getMemoryCapabilityRegistration } from "openclaw/plugin-sdk/memory-host-core";
import { listDevicePairing } from "openclaw/plugin-sdk/device-bootstrap";

import { versions } from "node:process";
import { DatabaseSync } from "node:sqlite";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfigDir } from "openclaw/plugin-sdk/text-utility-runtime";
import { listDirectoryTreeStrictSync, readRegularFileSync, statRegularFileSync } from "openclaw/plugin-sdk/file-access-runtime";
import { bundledPlugins, channelIds, channelVariable } from "./catalog.mjs";
import { PLUGIN_ID } from "./config.mjs";

// Ids of the plugins the running Gateway reported and setup refused. Nothing else from a report is ever shown.
// Reading the advice takes them, so a later refusal for another reason does not repeat them.
let unrecognized = [];
export const advice = {
  get S1() {
    const names = unrecognized.slice(0, 5).join(", ") + (unrecognized.length > 5 ? " and others" : "");
    unrecognized = [];
    return "remove channel accounts and unrecognised plugins, start the Gateway, then run setup again" +
      (names ? ` (not recognised: ${names})` : "");
  },
  N1: 'set plugins.slots.memory to "knowledge" (OpenClaw 2026.12.7 or later)',
  N2: "remove channels and commands.ownerAllowFrom",
  N3: "remove all channel pairing approvals and check pairing store access",
  N4: "remove channel variables from the Gateway's environment",
  N5: "start the Gateway without --ambient-channels, --dev-ambient-channels, --bind, --tailscale, --auth, --token or --password",
  N6: "remove unrecognised plugins from plugins.entries and plugins.load.paths, and uninstall any separately installed plugin except Cairn",
  N7: "use loopback and token or password authentication, disable proxies, Tailscale, HTTP endpoints, hooks, sharing, roles and identity scopes, and remove gateway.portals.ingress, gateway.portals.permanent and gateway.nodes.ssh",
  N8: "remove paired nodes and devices without operator.admin",
  N9: "use the terminal chat, the Control UI on this machine, or openclaw agent with the session key of a chat session",
  N10: "a channel delivered a message or asked for pairing; remove the channel and restart the Gateway",
};

const loggedFailures = new Set();
function warnFailures(api, failures, names) {
  if (!failures.length || loggedFailures.size >= 64) return;
  const key = [...failures].sort().join(",");
  if (loggedFailures.has(key)) return;
  try {
    const logger = api.logger;
    if (typeof logger?.warn !== "function") return;
    const reasons = failures.map((id) => {
      const detail = id === "N4" && names.length
        ? ": " + names.slice(0, 5).join(", ") + (names.length > 5 ? " and others" : "") : "";
      return id + ": " + advice[id] + detail;
    });
    loggedFailures.add(key);
    logger.warn("Cairn is off: " + reasons.join("; "));
  } catch { /* A host logging failure must leave the refusal intact. */ }
}

let ingressSeen = false;
export function observeIngress(api) {
  for (const hook of ["before_channel_ingress", "channel_pairing_requested"]) {
    try { api.on(hook, () => { ingressSeen = true; }); }
    catch { /* Hook access depends on the host's capability grant. */ }
  }
}

const permits = new WeakMap();
export async function refreshPermit(permit) {
  requirePermit(permit);
  const check = permits.get(permit);
  if (check && (await check()).length) permits.delete(permit);
  requirePermit(permit);
}
export function requirePermit(permit) {
  if (!permits.has(permit) || (permits.get(permit) && ingressSeen)) throw new Error("cairn_agent_not_private");
}

function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new TypeError();
  return value;
}
function onlyKeys(value, keys) {
  return Reflect.ownKeys(record(value)).every((key) => keys.includes(key));
}
function section(parent, key) {
  return Object.hasOwn(record(parent), key) ? record(parent[key]) : {};
}
function list(value) {
  if (!Array.isArray(value)) throw new TypeError();
  return [...value];
}
function off(parent, key) {
  const entry = section(parent, key);
  return !Object.hasOwn(entry, "enabled") || entry.enabled === false;
}
function ingress(config) {
  const gateway = section(config, "gateway"), tailscale = section(gateway, "tailscale");
  const endpoints = section(section(gateway, "http"), "endpoints");
  const plugins = section(section(config, "plugins"), "entries");
  const auth = section(gateway, "auth"), portals = section(gateway, "portals");
  return (!Object.hasOwn(auth, "mode") || ["token", "password"].includes(auth.mode)) &&
    (!Object.hasOwn(auth, "allowTailscale") || auth.allowTailscale === false) &&
    emptyList(gateway, "trustedProxies") && gateway.bind === "loopback" && (!Object.hasOwn(tailscale, "mode") || tailscale.mode === "off") &&
    off(endpoints, "chatCompletions") && off(endpoints, "responses") && off(config, "hooks") &&
    !Object.hasOwn(section(config, "channels"), "a2a") && off(plugins, "session-share") &&
    off(plugins, "admin-http-rpc") && !Object.hasOwn(gateway, "roles") &&
    !Object.hasOwn(portals, "ingress") && !Object.hasOwn(portals, "permanent") &&
    !Object.hasOwn(section(gateway, "nodes"), "ssh") &&
    !Object.hasOwn(auth, "identityScopes") && off(gateway, "openclawId");
}

function nativeProvider() {
  const registration = record(getMemoryCapabilityRegistration());
  const capability = record(registration.capability);
  return record(capability.providerRuntime);
}

function operator(device) {
  const roles = [];
  if (Object.hasOwn(record(device), "role")) roles.push(device.role);
  if (Object.hasOwn(device, "roles")) roles.push(...list(device.roles));
  for (const token of Object.values(section(device, "tokens"))) roles.push(record(token).role);
  const scopes = list(device.approvedScopes);
  return roles.length > 0 && roles.every((role) => role === "operator") &&
    scopes.every((scope) => typeof scope === "string") && scopes.includes("operator.admin");
}

function emptyList(parent, key) {
  return !Object.hasOwn(parent, key) || list(parent[key]).length === 0;
}

function namedEntries(value) {
  return Reflect.ownKeys(record(value)).map((key) => {
    if (typeof key !== "string") throw new TypeError();
    return [key, value[key]];
  });
}

function approvedInstalls(records) {
  return namedEntries(records).every(([id, entry]) =>
    id === PLUGIN_ID && ["npm", "archive", "path", "clawhub", "git", "marketplace"].includes(record(entry).source) &&
    (!Object.hasOwn(entry, "acceptedSurface") || list(record(entry.acceptedSurface).channels).length === 0));
}

function manifest(path) {
  const { buffer } = readRegularFileSync({ filePath: path, maxBytes: 2 ** 20 });
  return record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)));
}

// The host also recovers managed npm installs from project dependencies
// (2026.12.7 installed-plugin-index-record-reader.ts).
function managedPackages(root) {
  const projects = join(root, "projects");
  let children;
  try { children = listDirectoryTreeStrictSync(projects, { skipDirectory: () => true }); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    children = [];
  }
  const roots = [];
  if (!statRegularFileSync(join(root, "package.json")).missing) roots.push(root);
  for (const { dirent, relativePath } of children) {
    if (dirent.isSymbolicLink()) return false;
    if (dirent.isDirectory()) roots.push(join(projects, relativePath));
  }
  for (const project of roots) {
    const pkg = manifest(join(project, "package.json"));
    for (const name of Object.keys(section(pkg, "dependencies"))) {
      if (!/^(?:@[a-z0-9_-]+\/)?[a-z0-9_-][a-z0-9_.-]*$/i.test(name)) return false;
      const dir = join(project, "node_modules", name);
      if (manifest(join(dir, "openclaw.plugin.json")).id !== PLUGIN_ID) return false;
    }
  }
  return true;
}

// 2026.12.7 installed-plugin-index-record-state.ts reads index.installRecords.
// The adjacent index.plugins also lists bundled code available without installation.
function installed(api) {
  const root = api.runtime.state.resolveStateDir();
  if (!isAbsolute(root) || !statRegularFileSync(join(root, "plugins", "installs.json")).missing) return false;
  for (const dir of new Set([root, resolveConfigDir()])) {
    if (!isAbsolute(dir) || !managedPackages(join(dir, "npm"))) return false;
  }
  const path = join(root, "state", "openclaw.sqlite");
  if (statRegularFileSync(path).missing) return true;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?").get("plugins.installedIndex");
    if (!row) return true;
    const index = record(JSON.parse(row.value_json).index);
    return approvedInstalls(index.installRecords) && (!Object.hasOwn(index, "plugins") ||
      list(index.plugins).every((item) => record(item).origin === "bundled" || item.pluginId === PLUGIN_ID));
  } finally { db.close(); }
}

function recognizedPath(path) {
  if (!isAbsolute(path) || path.split(/[\\/]/).includes("..")) return false;
  const target = resolve(path);
  const id = manifest(join(target, "openclaw.plugin.json")).id;
  if (id === PLUGIN_ID) return target === resolve(fileURLToPath(new URL("../", import.meta.url)));
  const extensions = fileURLToPath(new URL("../extensions/", import.meta.resolve("openclaw/plugin-sdk/plugin-entry")));
  return bundledPlugins.includes(id) && target === join(extensions, id);
}

// OpenClaw 2026.12.7 docs/reference/database-engines.md and docs/help/environment.md.
function sqliteStateStore(config) {
  if (Object.hasOwn(versions, "bun") || typeof versions.node !== "string") return false;
  const database = section(config, "database");
  const families = section(database, "families");
  return onlyKeys(database, ["engine", "families"]) &&
    (!Object.hasOwn(database, "engine") || database.engine === "sqlite") &&
    onlyKeys(families, ["state", "agent", "workboard", "logbook", "team-reports"]) &&
    Reflect.ownKeys(families).every((id) => {
      const family = record(families[id]);
      return onlyKeys(family, ["engine"]) && Object.hasOwn(family, "engine") && family.engine === "sqlite";
    });
}

function pluginsAllowed(api, config) {
  const plugins = section(config, "plugins"), load = section(plugins, "load");
  const slots = section(plugins, "slots");
  if (!onlyKeys(plugins, ["entries", "load", "installs", "slots"]) ||
      !onlyKeys(slots, ["memory", "contextEngine"]) ||
      !Object.hasOwn(slots, "memory") || slots.memory !== "knowledge" ||
      (Object.hasOwn(slots, "contextEngine") && slots.contextEngine !== "legacy")) return false;
  if (Object.hasOwn(plugins, "load") && (!onlyKeys(load, ["paths"]) ||
      !Object.hasOwn(load, "paths") || !list(load.paths).every(recognizedPath))) return false;
  return namedEntries(section(plugins, "entries")).every(([id, entry]) => {
    record(entry);
    if (!Object.hasOwn(entry, "enabled")) return true;
    const enabled = entry.enabled;
    return enabled === false || (enabled === true && (id === PLUGIN_ID || bundledPlugins.includes(id)));
  }) && approvedInstalls(section(plugins, "installs")) && sqliteStateStore(config) && installed(api);
}

const overrides = new Set(["--ambient-channels", "--dev-ambient-channels", "--bind", "--tailscale",
  "--auth", "--token", "--password"]);

function inspect(api, readConfig, turn) {
  const failed = new Set();
  function check(rule, validate) {
    try { if (validate()) return; } catch {}
    failed.add(rule);
  }
  let config;
  try { config = record(readConfig()); } catch {}
  check("N1", () => turn ? nativeProvider() : section(section(config, "plugins"), "slots").memory === "knowledge");
  check("N2", () => Reflect.ownKeys(section(config, "channels")).length === 0 &&
    emptyList(section(config, "commands"), "ownerAllowFrom"));
  if (turn) {
    check("N4", () => {
      const env = process.env;
      if (!env || typeof env !== "object" || Array.isArray(env)) return false;
      for (const key of Object.keys(env)) {
        if (!channelVariable(key) || env[key] === "") continue;
        turn.names.push(key.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "?"));
        if (turn.names.length === 6) break;
      }
      return turn.names.length === 0;
    });
    check("N5", () => list(process.argv).every((arg) => typeof arg === "string" && !overrides.has(arg.split("=", 1)[0])));
  }
  check("N6", () => pluginsAllowed(api, config));
  check("N7", () => ingress(config));
  if (turn) {
    check("N9", () => {
      const { memoryAudience, messageChannel, senderIsOwner } = turn.context;
      return record(memoryAudience).kind === "owner-private" &&
        (messageChannel === undefined || messageChannel === "webchat") &&
        (senderIsOwner === undefined || senderIsOwner === true);
    });
    check("N10", () => !ingressSeen);
  }
  return { failed, config, turn };
}
const inspectTurn = (api, context) => inspect(api, () => context.getRuntimeConfig(), { context, names: [] });
export function factoryFailures(api, context) {
  const { failed, turn } = inspectTurn(api, context);
  const failures = [...failed];
  warnFailures(api, failures, turn.names);
  return failures;
}

async function noApprovals(api) {
  const { BUNDLED_CHAT_CHANNEL_IDS } = await import("openclaw/plugin-sdk/chat-channel-ids");
  const bundled = list(BUNDLED_CHAT_CHANNEL_IDS);
  if (!bundled.length) return false;
  for (const channel of new Set([...channelIds, ...bundled])) {
    if (typeof channel !== "string" || !channel.trim()) return false;
    const approvals = await api.runtime.channel.pairing.readAllowFromStore({ channel, accountId: "default" });
    if (list(approvals).length) return false;
  }
  return true;
}

async function complete(api, { failed, turn }) {
  try { if (!await noApprovals(api)) failed.add("N3"); } catch { failed.add("N3"); }
  try {
    const devices = record(await listDevicePairing());
    if (!list(devices.paired).every(operator)) failed.add("N8");
  } catch { failed.add("N8"); }
  if (turn && ingressSeen) failed.add("N10");
  const failures = [...failed].sort();
  if (turn) warnFailures(api, failures, turn.names);
  return failures;
}
export const runtimeFailures = (api, context) => complete(api, inspectTurn(api, context));

async function authorize(api, inspection, run, refuse) {
  const failures = await complete(api, inspection);
  if (failures.length) return refuse(failures);
  const permit = {};
  const { turn } = inspection;
  permits.set(permit, turn && (() => runtimeFailures(api, turn.context)));
  try {
    const result = await run(permit, inspection.config);
    return permits.has(permit) && !(turn && ingressSeen) ? result : refuse();
  } catch (error) {
    if (!permits.has(permit) || (turn && ingressSeen)) return refuse();
    throw error;
  } finally { permits.delete(permit); }
}

// Called through every(): the first call judges all rows, each exactly once, so a refusal can name them all.
function livePlugin(_, index, plugins) {
  if (index > 0) return true;
  unrecognized = [];
  const refused = [];
  for (const plugin of plugins) {
    const { id } = record(plugin);
    if (!acceptedPlugin(plugin, id)) {
      refused.push(typeof id === "string" && /^[a-z0-9@][a-z0-9@/_.-]{0,63}$/i.test(id) ? id : "?");
    }
  }
  unrecognized = refused;
  return refused.length === 0;
}
function acceptedPlugin(plugin, id) {
  const { installed, enabled, origin } = plugin;
  if (typeof id !== "string" || typeof installed !== "boolean" ||
      typeof enabled !== "boolean" || typeof origin !== "string") return false;
  if (!installed) return true;
  if (origin !== "bundled") return id === "cairn-memory";
  if (!enabled) return true;
  if (!bundledPlugins.includes(id)) return false;
  const categories = Object.hasOwn(plugin, "categories") ? list(plugin.categories) : [];
  if (Object.hasOwn(plugin, "category")) categories.push(plugin.category);
  const channels = Object.hasOwn(plugin, "channelIds") ? list(plugin.channelIds) : [];
  return [...categories, ...channels].every((value) => typeof value === "string" && value.length) &&
    !channels.length && !categories.includes("channel") && !categories.includes("channels");
}
async function liveGateway(call) {
  call ??= (await import("openclaw/plugin-sdk/gateway-runtime")).callGatewayFromCli;
  const status = record(await call("channels.status", { json: true }, {}));
  const inventory = record(await call("plugins.list", { json: true }, {}));
  const plugins = list(inventory.plugins);
  const accounts = record(status.channelAccounts);
  return [status, inventory].every((reply) => !Object.hasOwn(reply, "partial") || reply.partial === false) &&
    ["channelOrder", "channelMeta", "warnings", "statusIssues"].every((key) => emptyList(status, key)) &&
    ["channels", "channelLabels", "channelDetailLabels", "channelSystemImages", "channelDefaultAccountId"]
      .every((key) => onlyKeys(section(status, key), [])) &&
    Reflect.ownKeys(accounts).every((key) => typeof key === "string" && !list(accounts[key]).length) &&
    plugins.length > 0 && plugins.every(livePlugin) &&
    plugins.some((row) => row.id === "cairn-memory" && row.installed === true);
}
export async function withSetupPermit(api, call, run, refuse) {
  let live = false;
  try { live = await liveGateway(call); } catch {}
  const inspection = inspect(api, () => api.runtime.config.current());
  if (!live) inspection.failed.add("S1");
  return authorize(api, inspection, run, refuse);
}
export const withToolPermit = (api, context, run, refuse) =>
  authorize(api, inspectTurn(api, context), run, refuse);
