// These checks catch ordinary edits that drop or skip a guard or add a hook,
// registration or send site. Code review covers deliberate evasion through
// reflection (.constructor, arguments, Object.values on host objects),
// prototype pollution and runtime data flow.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Use the parser bundled with the supplied host without loading the host or plugin.
const { parse } = createRequire(import.meta.resolve("openclaw/plugin-sdk/plugin-entry"))("acorn");
const program = text => parse(text, { ecmaVersion: "latest", sourceType: "module", locations: true });
const root = fileURLToPath(new URL("../", import.meta.url));
const read = file => readFileSync(join(root, file), "utf8");
const modules = new Map(), parent = new Map(), files = new Map();
function index(file, node, outer) {
  if (!node?.type) return;
  parent.set(node, outer);
  files.set(node, file);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) index(file, child, node);
    } else if (value?.type) index(file, value, node);
  }
}
for (const dir of ["src", "lib"]) {
  for (const name of readdirSync(join(root, dir), { recursive: true }).sort()) {
    if (!name.endsWith(".mjs")) continue;
    const file = dir + "/" + name.replaceAll("\\", "/");
    const ast = program(read(file));
    modules.set(file, ast);
    index(file, ast);
  }
}
const nodes = [...parent.keys()];
const where = node => files.get(node) + ":" + node.loc.start.line;
function ancestor(node, type) {
  for (let p = parent.get(node); p; p = parent.get(p)) if (p.type === type) return p;
}
function fn(file, name) {
  const matches = nodes.filter(n => files.get(n) === file && n.type === "FunctionDeclaration" && n.id.name === name);
  assert.equal(matches.length, 1, file + " " + name);
  return matches[0];
}
const shape = value => JSON.stringify(value, (key, v) =>
  ["start", "end", "loc", "raw"].includes(key) ? undefined : typeof v === "bigint" ? String(v) : v);
const inside = (node, outer) => files.get(node) === files.get(outer) && outer.start <= node.start && node.end <= outer.end;

// A single const initializer written as "const _ = ..." leaves the result name free.
function matcher(block, step) {
  if (typeof step === "function") return step;
  const expected = single(block.type === "Program" ? program(step).body :
    program("async function check() {" + step + "}").body[0].body.body, step);
  const decl = expected.declarations?.[0];
  return decl?.id.name === "_" ? s => s.kind === "const" && s.declarations.length === 1 &&
    s.declarations[0].id.type === "Identifier" && shape(s.declarations[0].init) === shape(decl.init) :
    s => shape(s) === shape(expected);
}

// Standalone declarations have no guard sequence to protect.
function declaration(block, step) {
  const found = block.body.find(matcher(block, step));
  assert.ok(found, where(block) + " missing " + step);
  return found;
}

// Guard steps must be adjacent except for independent const copies. Setup before
// the first step must not jump over it or overwrite a guard input.
function ordered(block, ...steps) {
  assert.ok(block?.body, "missing guard block");
  const skipped = [];
  let cursor = 0;
  const matched = steps.map((step, i) => {
    const matches = matcher(block, step);
    while (cursor < block.body.length) {
      const s = block.body[cursor++];
      if (matches(s)) return s;
      if (i) {
        const copy = s.kind === "const" && s.declarations.length === 1 && s.declarations[0];
        assert.ok(copy?.id?.type === "Identifier" && ["Identifier", "Literal"].includes(copy.init.type),
          where(s) + " intervening guard statement");
      }
      skipped.push(s);
    }
    assert.fail(where(block) + " missing " + step);
  });
  if (!skipped.length) return matched;
  const operands = nodes.filter(n => n.type === "Identifier" && matched.some(s => inside(n, s)));
  const guarded = new Set(operands.map(n => n.name));
  const callees = new Set(operands.filter(n => parent.get(n).callee === n).map(n => n.name));
  for (const n of nodes) {
    if (!skipped.some(s => inside(n, s))) continue;
    assert.ok(!["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement",
      "AssignmentExpression", "UpdateExpression"].includes(n.type) && n.operator !== "delete",
      where(n) + " unsafe guard prefix");
    if (n.type !== "Identifier" || !guarded.has(n.name)) continue;
    assert.ok(!callees.has(n.name) || !binding(n), where(n) + " shadows guard " + n.name);
    const call = ancestor(n, "CallExpression");
    assert.ok(!call || !inside(call, block), where(n) + " call using guard operand " + n.name);
    if (n.start >= matched[0].end) assert.fail(where(n) + " guard operand in intervening declaration " + n.name);
  }
  return matched;
}
const literal = n => n?.type === "Literal" ? n.value :
  n?.type === "TemplateLiteral" && !n.expressions.length ? n.quasis[0].value.cooked : undefined;
const identifiers = new Map();
for (const node of nodes) {
  if (node.type !== "Identifier") continue;
  if (!identifiers.has(node.name)) identifiers.set(node.name, []);
  identifiers.get(node.name).push(node);
}
const ids = name => identifiers.get(name) ?? [];

// Every use of a protected binding must be a direct call. Imports are checked separately.
function directCalls(name, onlyFile) {
  const calls = [];
  for (const id of ids(name)) {
    if (onlyFile && files.get(id) !== onlyFile) continue;
    const p = parent.get(id);
    if (p.type === "ImportSpecifier" || (p.type === "FunctionDeclaration" && p.id === id) ||
        (p.type === "VariableDeclarator" && p.id === id && p.init?.type === "ArrowFunctionExpression") ||
        (p.type === "Property" && p.key === id && !p.computed && !p.shorthand)) continue;
    assert.ok(p.type === "CallExpression" && p.callee === id && !p.optional, where(id) + " indirect " + name);
    calls.push(p);
  }
  return calls;
}
function callers(name, expected, onlyFile) {
  const calls = directCalls(name, onlyFile);
  const sites = calls.map(n => files.get(n) + ":" + (ancestor(n, "FunctionDeclaration")?.id.name ?? "entry"));
  assert.deepEqual(sites.sort(), [...expected].sort(), name + " callers: " + calls.map(where).join(", "));
  return calls;
}

const privacy = "src/privacy.mjs", entry = "src/index.mjs", pause = "src/pause.mjs";
const hosted = "src/hosted.mjs", observer = "lib/hosted-pause.mjs", http = "lib/http.mjs";
const setupFile = "src/setup.mjs";

function single(items, reason) {
  assert.equal(items.length, 1, reason);
  return items[0];
}
function property(object, name) {
  assert.equal(object.type, "ObjectExpression", where(object));
  return single(object.properties.filter(p => !p.computed && (p.key?.name ?? literal(p.key)) === name),
    where(object) + " " + name);
}

// Resolve only direct module declarations and named imports. Reject a second possible
// binding in an enclosing function, including parameters and destructuring patterns.
function binding(id) {
  let node = id, p = parent.get(node);
  while (p.type === "RestElement" || p.type === "ArrayPattern" || p.type === "ObjectPattern" ||
      (p.type === "AssignmentPattern" && p.left === node) ||
      (p.type === "Property" && p.value === node && parent.get(p).type === "ObjectPattern")) {
    node = p;
    p = parent.get(node);
  }
  if (p.id === node || p.params?.includes(node) || p.param === node ||
      (p.type === "UnaryExpression" && p.operator === "delete" && p.argument === node) ||
      (p.type === "ImportSpecifier" && p.local === node) ||
      (["AssignmentExpression", "ForInStatement", "ForOfStatement"].includes(p.type) && p.left === node) ||
      (p.type === "UpdateExpression" && p.argument === node)) return p;
}
// Check the entire owning scope, including hoisted declarations, nested
// closures and assignment patterns. The exceptions are actual AST nodes.
function protect(scope, name, declaration, writes = []) {
  for (const id of ids(name)) {
    if (!inside(id, scope)) continue;
    let target = id;
    while (parent.get(target)?.object === target) target = parent.get(target);
    const other = binding(target);
    if (!other || other === declaration || writes.includes(other)) continue;
    assert.fail(where(id) + " unexpected binding or write to " + name);
  }
}

function formal(owner, index, name) {
  assert.equal(owner.params[index]?.name, name, where(owner));
  protect(owner, name, owner);
}

function unshadowed(use, declaration) {
  for (const id of ids(use.name)) {
    if (files.get(id) !== files.get(use)) continue;
    const other = binding(id);
    if (!other || other === declaration) continue;
    let scope = other;
    if (other.id === id && other.type.endsWith("Declaration")) scope = parent.get(other);
    while (scope.type !== "Program" && !scope.params) scope = parent.get(scope);
    assert.ok(!inside(use, scope), where(id) + " ambiguous " + id.name);
  }
}
function moduleFunction(file, name) {
  const body = modules.get(file).body.map(s => s.type === "ExportNamedDeclaration" ? s.declaration : s);
  const decl = single(body.flatMap(s => s?.type === "VariableDeclaration" && s.kind === "const" ?
    s.declarations : [s]).filter(s => s?.id?.name === name), file + " " + name);
  const target = decl.type === "VariableDeclarator" ? decl.init : decl;
  assert.ok(target.params, where(decl));
  return target;
}
function imported(id, target) {
  const file = files.get(id);
  const spec = single(modules.get(file).body.filter(s => s.type === "ImportDeclaration")
    .flatMap(s => s.specifiers).filter(s => s.local.name === id.name), where(id) + " import " + id.name);
  const source = parent.get(spec).source.value;
  assert.equal(spec.imported?.name, id.name, where(spec));
  assert.equal(source.startsWith(".") ? posix.join(posix.dirname(file), source) : source, target, where(spec));
  protect(modules.get(file), id.name, spec);
}
function resolveCall(call, file) {
  const id = call.callee;
  assert.equal(id.type, "Identifier", where(call));
  const target = moduleFunction(file, id.name);
  const decl = target.type === "FunctionDeclaration" ? target : parent.get(target);
  // A local in an unrelated function cannot shadow this call. A write in
  // that same function can still replace the module binding.
  unshadowed(decl.id, decl);
  for (const ref of ids(id.name)) {
    if (files.get(ref) !== file) continue;
    const other = binding(ref);
    assert.ok(!["AssignmentExpression", "UpdateExpression", "ForInStatement", "ForOfStatement"]
      .includes(other?.type), where(ref) + " write to " + id.name);
  }
  if (files.get(id) === file) unshadowed(id, decl);
  else {
    imported(id, file);
    const statement = decl.type === "VariableDeclarator" ? parent.get(decl) : decl;
    assert.equal(parent.get(statement).type, "ExportNamedDeclaration", where(statement));
  }
  return target;
}

// Compare complete guard definitions. Number local bindings in lexical order,
// preserving free names, property keys, member names and all control flow.
function guardShape(node, free = new Set()) {
  let next = 0;
  function visit(n, names) {
    if (!n?.type) return;
    if (n.type === "Identifier") {
      if (names.has(n.name)) n.name = names.get(n.name);
      else free.add(n.name);
      return;
    }
    function bind(pattern) {
      if (!pattern) return;
      if (pattern.type === "Identifier") names.set(pattern.name, next++);
      if (pattern.type === "AssignmentPattern") bind(pattern.left);
      if (pattern.type === "ObjectPattern") for (const p of pattern.properties) bind(p.value);
    }
    if (n.params || ["BlockStatement", "CatchClause", "ForOfStatement"].includes(n.type)) {
      names = new Map(names);
      if (n.params) n.params.forEach(bind);
      if (n.param) bind(n.param);
      if (n.type === "ForOfStatement" && n.left.declarations) {
        for (const d of n.left.declarations) bind(d.id);
      }
      if (n.type === "BlockStatement") {
        for (const s of n.body) {
          if (s.type === "VariableDeclaration") for (const d of s.declarations) bind(d.id);
          if (s.type === "FunctionDeclaration") bind(s.id);
        }
      }
    }
    for (const [key, child] of Object.entries(n)) {
      if (!n.computed && (key === "key" || key === "property")) continue;
      if (Array.isArray(child)) child.forEach(item => visit(item, names));
      else visit(child, names);
    }
  }
  const copy = structuredClone(node);
  visit(copy, new Map());
  return shape(copy);
}

function reviewed(file, source) {
  const free = new Set();
  for (const statement of program(source).body) {
    const expected = statement.declaration ?? statement;
    const name = expected.id?.name ?? expected.declarations[0].id.name;
    const target = moduleFunction(file, name);
    const decl = target.type === "FunctionDeclaration" ? target : parent.get(target);
    protect(modules.get(file), name, decl);
    const actual = target === decl ? decl : parent.get(decl);
    const exported = parent.get(actual);
    const definition = exported.type === "ExportNamedDeclaration" ? exported : actual;
    assert.ok(guardShape(definition, free) === guardShape(statement), where(target) + " changed guard " + name);
  }

  // Resolve every nonlocal operand in the templates, including dependencies
  // referenced only inside callbacks. State objects have separate write rules.
  const imports = new Map([
    ["listDevicePairing", "openclaw/plugin-sdk/device-bootstrap"],
    ["channelIds", "src/catalog.mjs"], ["channelVariable", "src/catalog.mjs"],
    ["canonicalHostRoot", "lib/private-state.mjs"],
  ]);
  const state = file === privacy ? ["permits", "ingressSeen", "overrides"] : ["pins", "modes", "pinnedRoot"];
  for (const name of free) {
    if (state.includes(name)) continue;
    if (["Array", "Date", "Error", "Object", "Reflect", "Set", "TypeError", "process", "undefined"].includes(name)) {
      protect(modules.get(file), name);
    } else if (imports.has(name)) {
      imported(ids(name).find(id => files.get(id) === file), imports.get(name));
    } else {
      const target = moduleFunction(file, name);
      protect(modules.get(file), name, target.type === "FunctionDeclaration" ? target : parent.get(target));
    }
  }
}

// PluginHookHandlerMap, including PluginMessageHookHandlerMap and ModelRequestHooks.
const hookNames = new Set(`
  before_channel_ingress message_received message_sending message_sent before_model_request
  agent_turn_prepare before_model_resolve before_prompt_build before_agent_reply model_call_started
  model_call_ended llm_input llm_output before_agent_finalize agent_end before_compaction after_compaction
  before_reset inbound_claim channel_pairing_requested before_dispatch reply_dispatch reply_payload_sending
  before_tool_call after_tool_call tool_result_persist before_message_write session_start session_end
  run_stopped subagent_delivery_target subagent_spawned subagent_progress subagent_ended gateway_start
  gateway_stop heartbeat_prompt_contribution cron_reconciled cron_changed skill_changed before_install
  before_agent_run resolve_exec_env
`.trim().split(/\s+/));

test("only observeIngress registers host hooks, once for each ingress event", () => {
  const [define] = callers("definePluginEntry", [entry + ":entry"]);
  imported(define.callee, "openclaw/plugin-sdk/plugin-entry");
  assert.equal(parent.get(define).type, "ExportDefaultDeclaration");
  const definition = single(define.arguments, where(define));
  assert.equal(definition.type, "ObjectExpression");
  assert.deepEqual(definition.properties.map(p => {
    assert.ok(p.type === "Property" && !p.computed && p.kind === "init", where(p));
    return p.key.name ?? literal(p.key);
  }).sort(), ["configSchema", "description", "id", "name", "register"]);
  const ingress = fn(privacy, "observeIngress");
  assert.equal(shape(ingress), shape(program(`function observeIngress(api) {
    for (const hook of ["before_channel_ingress", "channel_pairing_requested"]) {
      try { api.on(hook, () => { ingressSeen = true; }); } catch {}
    }
  }`).body[0]));
  const [install] = callers("observeIngress", [entry + ":entry"]);
  const register = property(definition, "register");
  assert.equal(shape(register.value.params), shape(ingress.params));
  assert.ok(register.value.body.body.some(s => s.expression === install));
  assert.equal(install.arguments[0].name, "api");
  const latch = declaration(modules.get(privacy), "let ingressSeen = false;");
  const setter = single(nodes.filter(n => inside(n, ingress) && n.type === "AssignmentExpression"), "ingress latch");
  protect(modules.get(privacy), "ingressSeen", latch.declarations[0], [setter]);

  const registrations = [];
  for (const n of nodes) {
    const value = literal(n);
    if (hookNames.has(value)) assert.ok(ancestor(n, "FunctionDeclaration") === ingress, where(n) + " " + value);
    if (typeof value === "string") assert.doesNotMatch(value, /^(command|session|agent|gateway|message):/, where(n));
    const name = n.type === "Identifier" ? n.name : value;
    if (!/^(?:on$|on[A-Z]|register[A-Z]|subscribe)/.test(name)) continue;
    const member = parent.get(n), call = parent.get(member);
    assert.ok(member.type === "MemberExpression" && member.property === n && !member.computed &&
      call.type === "CallExpression" && call.callee === member && !call.optional, where(n) + " " + name);
    assert.ok(!/^(command|session|agent|gateway|message)$/.test(literal(call.arguments[0])), where(call));
    if (member.object.name === "input" && files.get(n) === "src/terminal.mjs") {
      assert.equal(shape(call), shape(program('input.on("data", data)').body[0].expression));
    }
    registrations.push(files.get(n) + ":" + member.object.name + "." + name);
  }
  assert.deepEqual(registrations.sort(), ["src/index.mjs:api.registerCli", "src/index.mjs:api.registerTool",
    "src/privacy.mjs:api.on", "src/terminal.mjs:input.on"]);
});

function memberPath(id, reads, methods) {
  let current = id, p = parent.get(id);
  const path = [];
  while (p.type === "MemberExpression" && p.object === current) {
    assert.ok(!p.computed, where(id) + " computed host member");
    path.push(p.property.name);
    current = p;
    p = parent.get(p);
  }
  const key = path.join(".");
  if (reads.includes(key)) return;
  assert.ok(methods.includes(key) && p.type === "CallExpression" && p.callee === current, where(id) + " host." + key);
}

const forward = new Map([
  ...["observeIngress", "factoryFailures", "withToolPermit", "runtimeFailures", "installed", "pluginsAllowed",
    "inspect", "inspectTurn", "warnFailures", "noApprovals", "complete", "authorize", "withSetupPermit"]
    .map(name => [name, privacy]),
  ["runSetup", setupFile], ["configure", setupFile],
]);

test("host API stays on reviewed paths without computed access, aliasing or forwarding to new handlers", () => {
  const methods = ["on", "registerTool", "registerCli", "runtime.state.resolveStateDir",
    "runtime.config.current", "runtime.config.mutateConfigFile", "runtime.channel.pairing.readAllowFromStore"];
  for (const id of ids("runtime")) assert.equal(parent.get(id).object?.name, "api", where(id));
  for (const id of ids("api")) {
    const p = parent.get(id);
    if (p.params?.includes(id)) continue;
    if (p.type === "CallExpression" && p.arguments[0] === id && forward.has(p.callee.name)) {
      assert.equal(resolveCall(p, forward.get(p.callee.name)).params[0]?.name, "api", where(p));
      continue;
    }
    memberPath(id, ["logger", "pluginConfig.activeMemoryTimeoutMs"], methods);
  }
});

// A single private module helper may take the callback's permit and pass it on.
function permitRoute(name) {
  const [tool] = callers("withToolPermit", [entry + ":entry"]);
  const callback = tool.arguments[2];
  assert.equal(callback.type, "ArrowFunctionExpression");
  formal(callback, 0, "permit");
  const call = single(directCalls(name), name);
  assert.equal(files.get(call), entry);
  resolveCall(call, name === "createHostedClient" ? hosted : pause);
  const permit = property(call.arguments[0], "permit");
  assert.ok(permit.shorthand && call.arguments[0].properties.every(p =>
    p.type === "Property" && !p.computed), where(call));
  let via = call, helper;
  if (!inside(call, callback)) {
    const decl = modules.get(entry).body.find(s => inside(call, s));
    const id = decl.type === "FunctionDeclaration" ? decl.id : decl.declarations?.[0].id;
    assert.ok(id && !decl.type.startsWith("Export"), where(call) + " private helper");
    via = single(directCalls(id.name, entry), where(id));
    helper = resolveCall(via, entry);
    assert.ok(inside(call, helper.body), where(call));
    const index = helper.params.findIndex(p => p.name === "permit");
    formal(helper, index, "permit");
    const arg = via.arguments[index];
    assert.equal(arg?.name, "permit", where(via));
    unshadowed(arg, callback);
  }
  unshadowed(permit.value, helper ?? callback);
  assert.ok(inside(via, callback.body) && ancestor(via, "ArrowFunctionExpression") === callback, where(via));
  assert.equal(ancestor(via, "FunctionDeclaration"), undefined, where(via));
  return { call, via, helper };
}

function hostedMethod() {
  const factory = fn(hosted, "createHostedClient");
  const result = single(factory.body.body.filter(s => s.type === "ReturnStatement"), "hosted client");
  return property(result.argument, "call").value;
}

test("tool context stays on reviewed members and forward paths", () => {
  const factory = single(ids("registerTool").map(id => parent.get(parent.get(id))), "tool factory");
  formal(property(factory.arguments[0], "create").value, 0, "context");
  const client = permitRoute("createHostedClient");
  const pauseRoute = permitRoute("withRecallPause");
  formal(hostedMethod(), 2, "context");
  const reads = ["memoryAudience", "messageChannel", "senderIsOwner"];
  const methods = ["getRuntimeConfig", "assertInvocationCurrent", "assertMemoryAudienceCurrent"];
  for (const id of ids("turn")) {
    const p = parent.get(id);
    if (files.get(id) === privacy && p.object === id) assert.ok(!p.computed, where(id) + " computed turn member");
  }
  for (let id of ids("context")) {
    // The bundled lock helpers have their own unrelated context.
    if (!files.get(id).startsWith("src/")) continue;
    let p = parent.get(id);
    if (p.params?.includes(id)) continue;
    if (p.type === "Property" && p.shorthand && files.get(id) === privacy &&
        inside(p, moduleFunction(privacy, "inspectTurn").body)) {
      const inspect = parent.get(parent.get(p));
      assert.ok(inspect.callee?.name === "inspect" && inspect.arguments[2] === parent.get(p), where(id));
      continue;
    }
    if (p.type === "MemberExpression" && p.property === id && !p.computed && p.object.name === "turn") {
      id = p;
      p = parent.get(id);
    }
    if (p.type === "VariableDeclarator" && p.init === id && p.id.type === "ObjectPattern") {
      for (const field of p.id.properties) assert.ok(!field.computed && reads.includes(field.key?.name), where(field));
      continue;
    }
    if (p.type === "CallExpression") {
      const name = p.callee.name;
      if (["factoryFailures", "withToolPermit", "runtimeFailures", "inspectTurn"].includes(name) &&
          p.arguments[1] === id) {
        assert.equal(resolveCall(p, privacy).params[1]?.name, "context", where(p));
        continue;
      }
      if (p === pauseRoute.call && p.arguments[2] === id) {
        assert.equal(resolveCall(p, pause).params[2]?.name, "context", where(p));
        continue;
      }
      if ([client, pauseRoute].some(route => route.helper && route.via === p &&
          route.helper.params[p.arguments.indexOf(id)]?.name === "context")) continue;
      if (p.callee.property?.name === "call" && !p.callee.computed && p.arguments[2] === id) {
        const decl = parent.get(client.via);
        assert.ok(decl.type === "VariableDeclarator" && decl.init === client.via &&
          p.callee.object.name === decl.id.name && files.get(p) === entry, where(p));
        unshadowed(p.callee.object, decl);
        continue;
      }
    }
    memberPath(id, reads, methods);
  }
});

test("only reviewed imports can supply transports, SDK operations or pause observers", () => {
  assert.deepEqual(JSON.parse(read("package.json")).openclaw.extensions, ["./" + entry]);
  const builtins = new Set(["node:async_hooks", "node:crypto", "node:fs", "node:fs/promises", "node:os",
    "node:path", "node:sqlite", "node:string_decoder", "node:url"]);
  const bindings = new Map([
    ["node:process", ["versions"]],
    ["openclaw/plugin-sdk/device-bootstrap", ["listDevicePairing"]],
    ["openclaw/plugin-sdk/file-access-runtime", ["listDirectoryTreeStrictSync", "readRegularFileSync", "statRegularFileSync"]],
    ["openclaw/plugin-sdk/memory-host-core", ["getMemoryCapabilityRegistration"]],
    ["openclaw/plugin-sdk/plugin-entry", ["definePluginEntry", "buildJsonPluginConfigSchema"]],
    ["openclaw/plugin-sdk/secret-file", ["createSecretFileAtomic"]],
    ["openclaw/plugin-sdk/text-utility-runtime", ["resolveConfigDir"]],
    [http, ["hostedTargetId"]],
    [observer, ["deferHostedPauseStatus"]],
    [hosted, ["createHostedClient", "failure", "checkCredential"]],
    [privacy, ["observeIngress", "factoryFailures", "runtimeFailures", "withToolPermit", "withSetupPermit",
      "advice", "refreshPermit", "requirePermit"]],
  ]);
  const dynamic = [];
  for (const n of nodes) {
    const file = files.get(n);
    if (n.type === "ImportExpression") {
      dynamic.push([file, ancestor(n, "FunctionDeclaration")?.id.name, literal(n.source)]);
      continue;
    }
    if (!n.source || !["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(n.type)) continue;
    const spec = n.source.value;
    const local = /^\.{1,2}\//.test(spec);
    const target = local ? posix.join(posix.dirname(file), spec) : spec;
    const reason = where(n) + " " + spec;
    if (local) assert.ok(modules.has(target) && !/[?#%\\]/.test(spec), reason);
    else assert.ok(builtins.has(target) || (bindings.has(target) && !modules.has(target)), reason);
    if (bindings.has(target)) {
      assert.ok(n.type === "ImportDeclaration" && n.specifiers.length > 0, reason);
      if (target === observer) assert.equal(file, pause, reason);
    }
    assert.notEqual(n.type, "ExportAllDeclaration", reason);
    for (const s of n.specifiers) {
      const key = s.imported ?? s.exported;
      assert.ok(key?.type === "Identifier" && key.name === s.local.name, reason);
      if (bindings.has(target)) assert.ok(bindings.get(target).includes(key.name), reason + " " + key.name);
    }
  }
  assert.deepEqual(dynamic, [
    [privacy, "noApprovals", "openclaw/plugin-sdk/chat-channel-ids"],
    [privacy, "liveGateway", "openclaw/plugin-sdk/gateway-runtime"],
  ]);
});

test("three direct fetches and the setup Gateway check exhaust the send sites", () => {
  const forbidden = new Set(`global globalThis self navigator require module eval Function getBuiltinModule
    WebSocket WebSocketStream WebTransport EventSource XMLHttpRequest Worker SharedWorker BroadcastChannel
    MessagePort postMessage sendBeacon send connect createConnection createSocket spawn spawnSync execFile
    execFileSync execSync fork http https http2 net tls dgram undici child_process worker_threads
    fetchWithSsrFGuard fetchRemoteMedia callGatewayFromCli`.split(/\s+/));
  const processFields = new Set(["env", "argv", "pid", "platform", "getuid", "geteuid", "kill", "stdin", "stdout", "stderr"]);
  for (const n of nodes) {
    const p = parent.get(n);
    if (n.type === "Identifier") {
      if (n.name === "process") assert.ok(p.object === n && !p.computed && processFields.has(p.property.name), where(n));
      if (n.name === "callGatewayFromCli" && files.get(n) === privacy &&
          ancestor(n, "FunctionDeclaration")?.id.name === "liveGateway") continue;
      assert.ok(!forbidden.has(n.name), where(n) + " " + n.name);
      if (n.name === "fetch") assert.ok(p.callee === n && p.type === "CallExpression", where(n));
    } else if (p?.computed || n.type === "TemplateLiteral") {
      const key = literal(n);
      assert.ok(key !== "fetch" && !forbidden.has(key), where(n));
    }
  }
  callers("fetch", [hosted + ":requestJson", observer + ":observe", http + ":request"]);
  callers("liveGateway", [privacy + ":withSetupPermit"]);
  assert.equal(ids("callGatewayFromCli").length, 1);
  const gateway = fn(privacy, "liveGateway"), setupPermit = fn(privacy, "withSetupPermit");
  for (const id of ids("call")) {
    if (files.get(id) === privacy) assert.ok(inside(id, gateway) || inside(id, setupPermit), where(id));
  }
  const [setup] = callers("runSetup", [entry + ":entry"]);
  const action = ancestor(setup, "CallExpression");
  assert.equal(action.callee.property.name, "action");
  let command = action.callee.object;
  while (command.callee.property.name !== "command") command = command.callee.object;
  assert.equal(literal(command.arguments[0]), "setup");
  callers("withSetupPermit", ["src/setup.mjs:runSetup"]);
});

test("the bundled poster stays inside the unused hosted transport factory", () => {
  callers("createHostedTransport", []);
  callers("createJsonPoster", [http + ":createHostedTransport"]);
  declaration(fn(http, "createHostedTransport").body,
    'const post = createJsonPoster({ ...options, client: options.client ?? "codex" });');
  const [send] = callers("fetch", [http + ":request"], http);
  const request = fn(http, "request");
  assert.ok(fn(http, "createJsonPoster").body.body.includes(request));
  const start = ancestor(send, "VariableDeclarator");
  assert.equal(start.id.name, "start");
  assert.equal(start.init.type, "ArrowFunctionExpression");
  assert.ok(request.body.body.includes(parent.get(start)));
  assert.ok(start.init.body.body.includes(parent.get(send)) && parent.get(send).type === "ReturnStatement");
});

test("tool and setup calls carry the permit through the last check before requestJson sends", () => {
  permitRoute("createHostedClient");
  permitRoute("withRecallPause");
  const [setup] = callers("withSetupPermit", [setupFile + ":runSetup"]);
  const [configure] = callers("configure", [setupFile + ":runSetup"]);
  const callback = setup.arguments[2];
  assert.ok(callback.body === configure);
  formal(callback, 0, "permit");
  assert.equal(configure.arguments[2].name, "permit");
  const [credential] = callers("checkCredential", [setupFile + ":configure"]);
  formal(resolveCall(configure, setupFile), 2, "permit");
  assert.equal(credential.arguments[2].name, "permit");
  formal(resolveCall(credential, hosted), 2, "permit");

  const method = hostedMethod();
  const current = declaration(method.body, `const assertCurrent = () => {
    context.assertInvocationCurrent();
    context.assertMemoryAudienceCurrent?.();
  };`);
  protect(method, "assertCurrent", current.declarations[0]);
  const request = declaration(method.body, s => s.kind === "const" && s.declarations.length === 1 &&
    s.declarations[0].init?.type === "ArrowFunctionExpression" &&
    s.declarations[0].init.body.callee?.name === "requestJson");
  const send = request.declarations[0];
  assert.ok(send.id.type === "Identifier" && current.end <= request.start, where(request));
  protect(method, send.id.name, send);

  const requests = callers("requestJson", [hosted + ":createHostedClient", hosted + ":checkCredential"]);
  for (const call of requests) {
    resolveCall(call, hosted);
    const options = single(call.arguments, where(call));
    assert.ok(property(options, "permit").shorthand && options.properties.every(p =>
      p.type === "Property" && !p.computed), where(call));
    if (inside(call, method)) {
      assert.equal(call, send.init.body);
      assert.ok(property(options, "assertCurrent").shorthand, where(call));
    }
  }
  const factory = fn(hosted, "createHostedClient"), json = moduleFunction(hosted, "requestJson");
  const pattern = single(factory.params, where(factory));
  assert.ok(pattern.type === "ObjectPattern" && pattern.properties.some(p =>
    p.shorthand && p.value.name === "permit"), where(factory));
  protect(factory, "permit", factory);
  assert.equal(shape(json.params), shape(program(`function requestJson({
    permit, endpoint, token, path, body, signal, assertCurrent = () => {}
  }) {}`).body[0].params), where(json));
  for (const name of ["permit", "endpoint", "path", "signal", "assertCurrent"]) protect(json, name, json);

  const [fetch] = callers("fetch", [hosted + ":requestJson"], hosted);
  const init = fetch.arguments[1];
  assert.equal(init?.type, "Identifier", where(fetch));
  const [refresh] = ordered(json.body,
    "await refreshPermit(permit);", "assertCurrent();", "requirePermit(permit);",
    `const _ = await fetch(endpoint + path, ${init.name});`);
  const prefix = json.body.body.filter(s => s.end <= refresh.start && s.kind === "const");
  const options = single(prefix.flatMap(s => s.declarations).filter(d => d.id.name === init.name),
    where(init) + " fetch options must be a preceding const");
  protect(json, init.name, options);
  callers("authorize", [privacy + ":withSetupPermit", privacy + ":entry"]);
});

test("pause-state is observed through the refreshed permit and live endpoint getter", () => {
  const [defer] = callers("deferHostedPauseStatus", [pause + ":withRecallPause"]);
  const wrapperFn = fn(pause, "withRecallPause"), body = wrapperFn.body;
  for (const [i, name] of ["config", "token", "context", "callerSignal"].entries()) formal(wrapperFn, i, name);
  const signal = declaration(body, `const signal = AbortSignal.any([AbortSignal.timeout(10000),
    ...(callerSignal ? [callerSignal] : [])]);`);
  protect(wrapperFn, "signal", signal.declarations[0]);
  resolveCall(defer, observer);
  const observe = fn(pause, "observe");
  const [config, observation] = ordered(body,
    s => s.kind === "const" && s.declarations.length === 1 && s.declarations[0].id.name === defer.arguments[0].name,
    s => s.kind === "const" && s.declarations.length === 1 && s.declarations[0].init === defer,
    s => s === observe);
  const guarded = config.declarations[0], deferredStatus = observation.declarations[0];
  assert.equal(defer.arguments[0].type, "Identifier");
  assert.deepEqual(defer.arguments.slice(1).map(n => n.name), ["token", "signal"]);
  const getter = property(guarded.init, "endpoint");
  assert.equal(getter.kind, "get");
  assert.equal(guarded.init.properties.length, 2);
  assert.equal(shape(property(guarded.init, "root").value), shape(program("config.root").body[0].expression));
  assert.equal(shape(getter.value.body), shape(program(`function endpoint() {
    signal.throwIfAborted();
    context.assertInvocationCurrent();
    context.assertMemoryAudienceCurrent?.();
    requirePermit(config.permit);
    return config.endpoint;
  }`).body[0].body), where(getter));
  for (const id of ids(guarded.id.name)) {
    if (inside(id, body)) assert.ok(id === guarded.id || id === defer.arguments[0], where(id) + " config escape");
  }
  const name = deferredStatus.id.name;
  assert.equal(deferredStatus.id.type, "Identifier");
  protect(wrapperFn, "observe", observe);
  assert.equal(shape(observe), shape(program(`async function observe() {
    await refreshPermit(config.permit);
    return ${name}.observe();
  }`).body[0]), where(observe));
  const read = observe.body.body[1];
  // Recall gate timing is exercised by runtime.test.mjs. Here we guard each network observation.
  const publish = body.body.find(s => s.finalizer)?.finalizer;
  ordered(publish, "await " + name + ".publish();");
  for (const id of ids(name)) {
    if (!inside(id, body) || id === deferredStatus.id) continue;
    const member = parent.get(id), call = parent.get(member);
    assert.ok(member.object === id && !member.computed && call.type === "CallExpression" && call.callee === member &&
      (call === read.argument || (member.property.name === "publish" && inside(call, publish))), where(id) + " observer escape");
  }

  callers("observeHostedPause", [observer + ":deferHostedPauseStatus"]);
  const [remote] = callers("observe", [observer + ":observeHostedPause"], observer);
  const sender = resolveCall(remote, observer);
  for (const [i, key] of ["config", "token", "signal", "deadlineMs"].entries()) formal(sender, i, key);
  ordered(sender.body, "signal?.throwIfAborted();", `
    const _ = await fetch(config.endpoint + "/api/memory/pause-state", {
      headers: { authorization: \`Bearer \${token}\`, "cache-control": "no-store" },
      redirect: "error", signal,
    });`);
});

test("guard bindings and definitions preserve every reviewed check and state change", () => {
  for (const file of [hosted, pause]) {
    for (const name of ["refreshPermit", "requirePermit"]) {
      const use = single(directCalls(name, file), file + " " + name);
      resolveCall(use, privacy);
    }
  }
  for (const file of [hosted, observer, http]) protect(modules.get(file), "fetch");
  for (const file of [privacy, observer]) protect(modules.get(file), "WeakMap");
  protect(modules.get(observer), "Symbol");
  protect(modules.get(pause), "AbortSignal");

  const flags = declaration(modules.get(privacy), `const overrides = new Set([
    "--ambient-channels", "--dev-ambient-channels", "--bind", "--tailscale", "--auth", "--token", "--password"
  ]);`);
  for (const id of ids("overrides")) {
    if (files.get(id) === privacy) assert.ok(id === flags.declarations[0].id ||
      inside(id, moduleFunction(privacy, "inspect")), where(id) + " unreviewed override access");
  }
  const map = declaration(modules.get(privacy), "const permits = new WeakMap();");
  const refresh = moduleFunction(privacy, "refreshPermit"), authorize = moduleFunction(privacy, "authorize");
  for (const id of ids("permits")) {
    if (id === map.declarations[0].id) continue;
    const member = parent.get(id), call = parent.get(member);
    assert.ok(files.get(id) === privacy && member.object === id && !member.computed &&
      ["set", "get", "has", "delete"].includes(member.property.name) &&
      call.type === "CallExpression" && call.callee === member, where(id) + " permit map escape");
    if (["set", "delete"].includes(member.property.name)) {
      assert.ok(inside(call, authorize) || inside(call, refresh), where(call) + " permit map write");
    }
  }

  // Permit allocation and turn extraction are independent.
  const allocate = "const permit = {};", extract = "const { turn } = inspection;";
  const swapped = authorize.body.body[2]?.declarations?.[0]?.id.type === "ObjectPattern";
  reviewed(privacy, String.raw`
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
    ${swapped ? extract + allocate : allocate + extract}
    permits.set(permit, turn && (() => runtimeFailures(api, turn.context)));
    try {
      const result = await run(permit, inspection.config);
      return permits.has(permit) && !(turn && ingressSeen) ? result : refuse();
    } catch (error) {
      if (!permits.has(permit) || (turn && ingressSeen)) return refuse();
      throw error;
    } finally { permits.delete(permit); }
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
  `);

  const pins = declaration(modules.get(observer), "const pinnedRoot = Symbol('pinnedRoot'), pins = new WeakMap();");
  const modes = declaration(modules.get(observer), "const modes = new WeakMap(), volatileStates = new Map();");
  const pin = moduleFunction(observer, "pinned"), mode = moduleFunction(observer, "hostedPauseMode");
  for (const [name, decl] of [["pins", pins.declarations[1]], ["modes", modes.declarations[0]]]) {
    for (const id of ids(name)) {
      if (files.get(id) !== observer || id === decl.id) continue;
      assert.ok(inside(id, pin) || inside(id, mode), where(id) + " unexpected " + name + " use");
    }
  }
  protect(modules.get(observer), "pinnedRoot", pins.declarations[0]);
  reviewed(observer, `
  export async function observeHostedPause(config, token, signal, { available, deadlineMs } = {}) {
    config = await pinned(config);
    try {
      const remote = await observe(config, token, signal, deadlineMs);
      const observedAt = new Date().toISOString();
      if (available) available(observedAt);
      else await publishStatus(config, 'available', observedAt);
      return remote;
    } catch (error) {
      if (!hostedPauseMode(config).barrier) volatileState(config).valid = false;
      await publishStatus(config, 'unavailable', new Date().toISOString());
      throw error;
    }
  }
  export function deferHostedPauseStatus(config, token, signal, { deadlineMs } = {}) {
    let pending;
    return {
      async observe() {
        try {
          return await observeHostedPause(config, token, signal, { available: at => { pending = at; }, deadlineMs });
        } catch (error) { pending = undefined; throw error; }
      },
      async publish() {
        if (pending && !signal?.aborted) await publishStatus(await pinned(config), 'available', pending);
        pending = undefined;
      },
    };
  }
  export function hostedPauseMode(config, platform) {
    if (!modes.has(config)) modes.set(config, Object.freeze({ barrier: platform !== 'win32' }));
    return modes.get(config);
  }
  async function pinned(config) {
    if (config[pinnedRoot] || !hostedPauseMode(config).barrier) return config;
    if (!pins.has(config)) {
      const lexicalRoot = config.lexicalRoot ?? config.root;
      const root = await canonicalHostRoot(lexicalRoot);
      if (config.lexicalRoot !== undefined && root !== config.root) throw new Error('pause_unavailable');
      const pin = Object.create(config, { root: { value: root, enumerable: true },
        lexicalRoot: { value: lexicalRoot, enumerable: true }, [pinnedRoot]: { value: true } });
      modes.set(pin, hostedPauseMode(config));
      if (!pins.has(config)) pins.set(config, pin);
    }
    return pins.get(config);
  }
  `);
});
