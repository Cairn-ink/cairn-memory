import { getMemoryCapabilityRegistration } from "openclaw/plugin-sdk/memory-host-core";
import { listDevicePairing } from "openclaw/plugin-sdk/device-bootstrap";

import { PLUGIN_ID, configSchema } from "./config.mjs";

export const advice = {
  O1: 'set plugins.slots.memory to "knowledge" (OpenClaw 2026.12.7 or later)',
  O2: 'the owner list changed since setup; run openclaw cairn setup again and confirm it',
  O3: 'for every channel and account, write dmPolicy explicitly ("disabled", "allowlist" with only your own account in allowFrom, or "pairing") and remove any allowFrom entry that is not you',
  O4: "remove pairing approvals for anyone who is not you",
  O5: 'for every channel and account, write groupPolicy explicitly ("disabled", or "allowlist" with no groups) and remove group targets',
  O6: "remove paired devices and nodes that do not have operator.admin",
  O7: 'set tools.sessions.visibility to "self" or "tree" and remove agentToAgent.send',
  O8: "keep the Gateway on loopback with HTTP endpoints, hooks, A2A, session sharing, roles and identity scopes off",
};

const permits = new WeakSet();
export function requirePermit(permit) {
  if (!permits.has(permit)) throw new Error("cairn_agent_not_private");
}

function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new TypeError();
  return value;
}
function section(parent, key) {
  return Object.hasOwn(record(parent), key) ? record(parent[key]) : {};
}
function list(value) {
  if (!Array.isArray(value)) throw new TypeError();
  return [...value];
}
function id(value) {
  const text = Number.isFinite(value) ? String(value) : typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!text || text === "*") throw new TypeError();
  return text;
}
function hostOwners(config) {
  const commands = section(config, "commands");
  if (!Object.hasOwn(commands, "ownerAllowFrom")) return [];
  return list(commands.ownerAllowFrom).map((value) => Number.isFinite(value) ? String(value) : value);
}
function ownerEntry(value) {
  if (typeof value !== "string") throw new TypeError();
  const text = id(value), colon = text.indexOf(":");
  return colon < 0 ? { name: text } : { channel: id(text.slice(0, colon)), name: id(text.slice(colon + 1)) };
}
function pinnedOwners(values) {
  const schema = configSchema.properties.ownerAccounts;
  const entries = list(values);
  if (entries.length > schema.maxItems) throw new TypeError();
  return entries.map((value) => {
    const entry = ownerEntry(value);
    if ([...value].length > schema.items.maxLength) throw new TypeError();
    return entry;
  });
}
function setupOwners(config) {
  try {
    const entries = hostOwners(config);
    pinnedOwners(entries);
    return entries;
  } catch { return undefined; }
}
function owned(owners, channel, value) {
  const key = channel.toLowerCase(), text = id(value);
  if (text.startsWith("accessgroup:")) return false;
  const name = text.startsWith(key + ":") ? id(text.slice(key.length + 1)) : text;
  return !name.startsWith("accessgroup:") && owners.some((owner) =>
    (!owner.channel || owner.channel === key) && owner.name === name);
}

function directMessages({ channel, root, account }, owners) {
  const dm = section(account, "dm");
  if (Object.hasOwn(dm, "policy") || Object.hasOwn(dm, "allowFrom")) return false;
  const policy = (Object.hasOwn(account, "dmPolicy") ? account : root).dmPolicy;
  const source = Object.hasOwn(account, "allowFrom") ? account : root;
  const allowed = Object.hasOwn(source, "allowFrom") ? list(source.allowFrom) : [];
  return (policy === "disabled" || policy === "pairing" || (policy === "allowlist" && allowed.length > 0)) &&
    allowed.every((entry) => owned(owners, channel, entry));
}
function groups({ root, account }) {
  // The root is checked separately, so any inherited target already fails there.
  const policy = (Object.hasOwn(account, "groupPolicy") ? account : root).groupPolicy;
  if (policy !== "disabled" && policy !== "allowlist") return false;
  if (Object.hasOwn(account, "groupAllowFrom") && list(account.groupAllowFrom).length) return false;
  return ["groups", "guilds", "channels", "rooms"].every((key) => {
    if (!Object.hasOwn(account, key)) return true;
    const targets = account[key];
    return Array.isArray(targets) ? !targets.length : !Object.keys(record(targets)).length;
  });
}
function sessions(config) {
  const visibility = record(record(config.tools).sessions).visibility;
  return ["self", "tree"].includes(visibility) &&
    Object.values(section(section(config, "agents"), "entries")).every((agent) =>
      !Object.hasOwn(section(section(agent, "tools"), "agentToAgent"), "send"));
}
function off(parent, key) {
  const entry = section(parent, key);
  return !Object.hasOwn(entry, "enabled") || entry.enabled === false;
}
function ingress(config) {
  const gateway = section(config, "gateway"), tailscale = section(gateway, "tailscale");
  const endpoints = section(section(gateway, "http"), "endpoints");
  const plugins = section(section(config, "plugins"), "entries");
  return gateway.bind === "loopback" && (!Object.hasOwn(tailscale, "mode") || tailscale.mode === "off") &&
    off(endpoints, "chatCompletions") && off(endpoints, "responses") && off(config, "hooks") &&
    !Object.hasOwn(section(config, "channels"), "a2a") && off(plugins, "session-share") &&
    off(plugins, "admin-http-rpc") && !Object.hasOwn(gateway, "roles") &&
    !Object.hasOwn(section(gateway, "auth"), "identityScopes") && off(gateway, "openclawId");
}

function nativeProvider() {
  const registration = record(getMemoryCapabilityRegistration());
  const capability = record(registration.capability);
  return record(capability.providerRuntime);
}

function inspect(readConfig, turn, candidate) {
  const failed = new Set(), accounts = [];
  function check(rule, validate) {
    try { if (validate()) return; } catch {}
    failed.add(rule);
  }
  let config, owners = [];
  if (turn) check("O9", () => record(turn.context.memoryAudience).kind === "owner-private");
  try { config = record(readConfig()); } catch {}
  check("O1", () => turn ? nativeProvider() :
    section(section(config, "plugins"), "slots").memory === "knowledge");
  check("O2", () => {
    if (!turn) {
      owners = pinnedOwners(candidate);
      return true;
    }
    const entries = section(section(config, "plugins"), "entries");
    const plugin = section(section(entries, PLUGIN_ID), "config");
    if (!Object.hasOwn(plugin, "ownerAccounts")) return false;
    owners = pinnedOwners(plugin.ownerAccounts);
    return hostOwners(config).map(ownerEntry).every(({ channel, name }) =>
      owners.some((owner) => owner.channel === channel && owner.name === name));
  });
  check("O5", () => {
    const defaults = section(section(config, "channels"), "defaults");
    return !Object.hasOwn(defaults, "groupPolicy") || ["disabled", "allowlist"].includes(defaults.groupPolicy);
  });
  try {
    for (const [channel, root] of Object.entries(section(config, "channels"))) {
      if (channel === "defaults") continue;
      const visit = (accountId, account) => {
        const item = { channel, accountId, account: record(account), root };
        accounts.push(item);
        check("O3", () => directMessages(item, owners));
        check("O5", () => groups(item));
      };
      visit("default", root);
      for (const [key, account] of Object.entries(section(root, "accounts"))) visit(key, account);
    }
  } catch { failed.add("O3"); failed.add("O5"); }
  check("O7", () => sessions(config));
  check("O8", () => ingress(config));
  return { failed, accounts, owners, config };
}
export const configFailures = (config) => [...inspect(() => config, undefined, setupOwners(config)).failed].sort();
const inspectTurn = (context) => inspect(() => context.getRuntimeConfig(), { context });
export const factoryFailures = (context) => [...inspectTurn(context).failed].sort();

function operator(device) {
  const roles = [];
  if (Object.hasOwn(record(device), "role")) roles.push(device.role);
  if (Object.hasOwn(device, "roles")) roles.push(...list(device.roles));
  for (const token of Object.values(section(device, "tokens"))) roles.push(record(token).role);
  const scopes = list(device.approvedScopes);
  return roles.length > 0 && roles.every((role) => role === "operator") &&
    scopes.every((scope) => typeof scope === "string") && scopes.includes("operator.admin");
}
async function complete(api, inspection) {
  const { accounts, owners, failed } = inspection;
  for (const { channel, accountId } of accounts) {
    try {
      const approvals = await api.runtime.channel.pairing.readAllowFromStore({ channel, accountId });
      if (!list(approvals).every((entry) => owned(owners, channel, entry))) failed.add("O4");
    } catch { failed.add("O4"); }
  }
  try {
    const devices = record(await listDevicePairing());
    if (!list(devices.paired).every(operator)) failed.add("O6");
  } catch { failed.add("O6"); }
  return [...failed].sort();
}
export const runtimeFailures = (api, context) => complete(api, inspectTurn(context));

async function authorize(api, inspection, run, refuse) {
  const failures = await complete(api, inspection);
  if (failures.length) return refuse(failures);
  const permit = {};
  permits.add(permit);
  try { return await run(permit, inspection.config); }
  finally { permits.delete(permit); }
}
export async function withSetupPermit(api, confirm, run, refuse) {
  let config;
  try { config = api.runtime.config.current(); } catch {}
  const candidate = setupOwners(config);
  if (candidate?.length && !await confirm(candidate)) return false;
  return authorize(api, inspect(() => config, undefined, candidate),
    (permit) => run(permit, config, candidate), refuse);
}
export const withToolPermit = (api, context, run, refuse) =>
  authorize(api, inspectTurn(context), run, refuse);
