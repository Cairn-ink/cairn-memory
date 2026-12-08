import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";
import { coreDigest } from "../../core/src/privacy/fingerprint.mjs";
import { createRawFactVerdict } from "../src/raw-visibility.mjs";

const visibility = "raw-visibility.mjs";
const judgment = "masked-judgment.mjs";
const hostHooks = "host-write-hooks.mjs";
const cardVisibility = "document-card-visibility.mjs";
const factories = {
  // Read entry: masking always on, never deferred. Exported from index.mjs.
  createRawVisibility: [
    "raw-read.mjs:createPostgresRawReads",
    "raw-read.mjs:createRawAppliedRefReader",
    "raw-read.mjs:createRawRefReader",
  ],
  // The card source reader is the only consumer of the deferred masked queue.
  createDeferredRawVisibility: [`${cardVisibility}:createCardVisibility`],
  // Write admission (captureSources, 07 R3) is the only caller without the masked lane.
  createOriginalRawVisibility: ["host-write-hooks.mjs:createPostgresHostWriteHookPort"],
  rawVisibilityReader: [
    "raw-visibility.mjs:createDeferredRawVisibility",
    "raw-visibility.mjs:createOriginalRawVisibility",
    "raw-visibility.mjs:createRawVisibility",
  ],
  createRawFactVerdict: [
    "raw-purge.mjs:forgottenSourceFilter",
    "raw-purge.mjs:refusedImportSourceFilter",
    "raw-visibility.mjs:rawVisibilityReader",
  ],
};
// Each entry may be imported only by its classified file, and none of them may be re-exported.
const entryImporters = {
  createRawVisibility: ["raw-read.mjs", "index.mjs"],
  createDeferredRawVisibility: [cardVisibility],
  createOriginalRawVisibility: [hostHooks],
  rawVisibilityReader: [],
};
const entryModes = {
  createRawVisibility: ["READ", "masked: true, deferrable: false"],
  createDeferredRawVisibility: ["DEFERRED_READ", "masked: true, deferrable: true"],
  createOriginalRawVisibility: ["ORIGINAL_ONLY", "masked: false, deferrable: false"],
};
const readerOptions = ["fingerprintKeys", "hashSessionKey", "lineageSecret", "onLineageOverflow"];
const protectedFiles = [
  "raw-purge.mjs", "raw-import.mjs", "raw.mjs", "document-cards.mjs", hostHooks,
  "suppression-store.mjs", "reconcile-forgotten-sources.mjs", "capture.mjs",
];
const eraseFunctions = [
  "raw-purge.mjs:forgottenSourceFilter", "raw-purge.mjs:refusedImportSourceFilter",
  "raw-purge.mjs:prepareRawTextMatcher", "raw-purge.mjs:purgeRawText",
  "raw-import.mjs:createImportTextFilter",
];
const protectedFunctions = ["erasedMemoryText", "actionTextWithheld", "preparedTextMatcher", "purgeCards"];
const maskWiring = /\b(?:maskedRead|createMaskedRawRead|createMaskedTextJudgment|createMaskedFactCheck|queueMaskCheck|cardMaskKeys|createDeferredRawVisibility|maskedClear)\b/u;
const maskErasureWiring = new RegExp(maskWiring.source +
  "|\\b(?:maskedTextKeys|maskedForRequest|sourceDisposition|sourceDispositionFor|hasMarkedCardFacts)\\b", "u");
const coreMasked = /\b(?:readTime(?:Masked)?(?:Passage|Text)Withholding|maskedComparisonTexts)\b|mask-evidence/u;
const nameOf = node => node?.escapedText ?? node?.text;
const calleeOf = node => nameOf(node.expression.name ?? node.expression);
const memberPath = (file, from) => from.startsWith(".") ? normalize(join(dirname(file), from)) : from;
const option = (call, key) => call.node.arguments.at(-1)?.properties?.find(property => nameOf(property.name) === key);

test("masked comparison is restricted to reads and the classified Raw callers", async () => {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const files = (await readdir(dir, { recursive: true })).filter(file => /\.(?:mjs|mts)$/u.test(file));
  const sources = new Map(await Promise.all(files.map(async file => [file, await readFile(join(dir, file), "utf8")])));
  const js = files.filter(file => file.endsWith(".mjs"));
  const api = new API();
  try {
    const snapshot = api.updateSnapshot({ openFiles: files.map(file => join(dir, file)) });
    const modules = new Map();
    const calls = [];
    const rawInvocations = [];
    const queues = [];
    const queueArguments = [];
    const functions = new Map();
    const checkedBodies = new Set();
    for (const [file, content] of sources) {
      const path = join(dir, file);
      const ast = snapshot.getDefaultProjectForFile(path)?.program.getSourceFile(path);
      assert.ok(ast, file);
      const imports = new Map();
      const exports = new Map();
      const stars = [];
      modules.set(file, { imports, exports, stars });
      if (protectedFiles.includes(file)) assert.doesNotMatch(content, maskWiring, file);
      if (file === judgment) assert.doesNotMatch(content, /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/iu);
      function scan(node, caller = "") {
        const kind = node.kind;
        const name = nameOf(node.name);
        if (kind === SyntaxKind.FunctionDeclaration || kind === SyntaxKind.MethodDeclaration) {
          caller = name ?? caller;
          if (name) functions.set(`${file}:${name}`, node);
          if (protectedFunctions.includes(name)) {
            checkedBodies.add(name);
            assert.doesNotMatch(content.slice(node.body.pos, node.body.end), maskErasureWiring, name);
          }
        }
        if (kind === SyntaxKind.ImportDeclaration || kind === SyntaxKind.ExportDeclaration) {
          const from = nameOf(node.moduleSpecifier);
          const clause = node.importClause?.namedBindings ?? node.exportClause;
          const bindings = clause?.elements ?? [];
          const names = bindings.flatMap(binding => [nameOf(binding.name), nameOf(binding.propertyName)]).filter(Boolean);
          if (coreMasked.test([from, ...names].join(" "))) assert.equal(file, judgment);
          if (from) {
            const target = memberPath(file, from);
            const table = kind === SyntaxKind.ImportDeclaration ? imports : exports;
            for (const entry of bindings) table.set(nameOf(entry.name), [target, nameOf(entry.propertyName ?? entry.name)]);
            if (clause?.kind === SyntaxKind.NamespaceImport) imports.set(nameOf(clause.name), [target, "*"]);
            if (kind === SyntaxKind.ExportDeclaration && !clause) stars.push(target);
          } else if (kind === SyntaxKind.ExportDeclaration) {
            for (const entry of bindings) exports.set(nameOf(entry.name), [file, nameOf(entry.propertyName ?? entry.name)]);
          }
        }
        if ((kind === SyntaxKind.PropertyAssignment || kind === SyntaxKind.ShorthandPropertyAssignment) &&
            name === "queueMaskCheck") queues.push(file);
        if (kind === SyntaxKind.CallExpression) {
          // A second argument to a Raw visibility check is where a deferral queue travels.
          const method = nameOf(node.expression.name);
          if ((method === "visible" || method === "visibleBatch") && node.arguments.length > 1) {
            queueArguments.push(`${file}:${caller}`);
          }
          if (node.expression.kind === SyntaxKind.ImportKeyword && coreMasked.test(nameOf(node.arguments[0]) ?? "")) {
            assert.equal(file, judgment);
          }
          // Runtime code may not load the Raw visibility entries dynamically (type-only import() is not a call).
          if (node.expression.kind === SyntaxKind.ImportKeyword) {
            assert.doesNotMatch(nameOf(node.arguments[0]) ?? "", /raw-visibility\.mjs$/u, file);
          }
          calls.push({ file, caller, callee: calleeOf(node), node });
          if (file === hostHooks && calleeOf(node) === "raw") rawInvocations.push(caller);
        }
        node.forEachChild(child => scan(child, caller));
      }
      scan(ast);
      if (file !== visibility && file !== cardVisibility) assert.doesNotMatch(content, /\bqueueMaskCheck\b/u, file);
      // No option can switch masking off: the opt-out is a separate entry, not a forwarded property.
      assert.doesNotMatch(content, /\bmaskedSpellings\b/u, file);
    }

    function resolve(file, name, seen = new Set()) {
      const key = `${file}:${name}`;
      const mod = modules.get(file);
      if (!mod || seen.has(key)) return key;
      seen.add(key);
      const binding = mod.exports.get(name) ?? mod.imports.get(name);
      if (binding) return resolve(...binding, seen);
      for (const star of mod.stars) {
        const resolved = resolve(star, name, seen);
        if (Object.hasOwn(factories, name) && resolved === `${visibility}:${name}`) return resolved;
      }
      return key;
    }

    function target({ file, callee, node }) {
      const namespace = modules.get(file).imports.get(nameOf(node.expression.expression));
      return namespace?.[1] === "*" ? resolve(namespace[0], callee) : resolve(file, callee);
    }

    const callsByTarget = Map.groupBy(calls, target);
    for (const [factory, expected] of Object.entries(factories)) {
      // Text enumeration counts exact call spellings. Import/exports are resolved independently in the AST.
      const spelled = js.flatMap(file => [...sources.get(file).matchAll(
        new RegExp(`(?<!function )\\b${factory}\\s*\\(`, "gu"))].map(() => file)).sort();
      const imported = callsByTarget.get(`${visibility}:${factory}`) ?? [];
      assert.deepEqual(imported.map(({ file }) => file).sort(), spelled, factory);
      assert.deepEqual(imported.map(({ file, caller }) => `${file}:${caller}`).sort(), expected, factory);
    }
    assert.deepEqual(queues, [cardVisibility]);
    assert.deepEqual(queueArguments, [`${cardVisibility}:sourceVerdict`, `${cardVisibility}:sourceVerdict`]);

    // Entry importers: resolve every import and re-export binding to its source.
    for (const [entry, allowed] of Object.entries(entryImporters)) {
      const importers = [];
      for (const [file, { imports, exports, stars }] of modules) {
        if (file === visibility) continue;
        assert.ok(!stars.includes(visibility), `${file} re-exports every Raw visibility entry`);
        for (const [table, kind] of [[imports, "import"], [exports, "export"]]) {
          for (const [, [target, imported]] of table) {
            if (target === visibility && imported === "*") assert.fail(`${file} namespace-imports ${visibility}`);
            if (target === visibility && imported === entry) importers.push(kind === "export" ? `${file} (re-export)` : file);
          }
        }
      }
      assert.deepEqual(importers.sort(), [...allowed].map(file => file === "index.mjs" ? "index.mjs (re-export)" : file).sort(), entry);
    }
    const source = sources.get(visibility);
    assert.doesNotMatch(source, /export\s+(?:async\s+)?function\s+rawVisibilityReader\b|export\s*\{[^}]*\brawVisibilityReader\b/u);
    // Each entry passes its own parameter and a fixed mode; the reader reads only the four named options.
    for (const [entry, [mode, flags]] of Object.entries(entryModes)) {
      assert.match(source, new RegExp(`const ${mode} = Object\\.freeze\\(\\{ ${flags} \\}\\);`, "u"), mode);
      const fn = functions.get(`${visibility}:${entry}`);
      assert.ok(fn, entry);
      const [param] = fn.parameters;
      assert.equal(fn.parameters.length, 1, entry);
      const statements = fn.body.statements;
      assert.equal(statements.length, 1, entry);
      const call = statements[0].expression;
      assert.equal(statements[0].kind, SyntaxKind.ReturnStatement, entry);
      assert.equal(calleeOf(call), "rawVisibilityReader", entry);
      assert.deepEqual(call.arguments.map(nameOf), [nameOf(param.name), mode], entry);
    }
    const reader = functions.get(`${visibility}:rawVisibilityReader`);
    const [options, modeParam] = reader.parameters;
    assert.equal(options.name.kind, SyntaxKind.ObjectBindingPattern);
    assert.ok(options.name.elements.every(element => !element.dotDotDotToken && !element.propertyName));
    assert.deepEqual(options.name.elements.map(element => nameOf(element.name)).sort(), readerOptions);
    assert.deepEqual(modeParam.name.elements.map(element => nameOf(element.name)), ["masked", "deferrable"]);
    assert.deepEqual(rawInvocations, ["captureSources"]);

    // A queue allocated by the card source reader is consumed on every exit that is not a definite original hide.
    const sourceVerdict = functions.get(`${cardVisibility}:sourceVerdict`);
    const allocation = [];
    const exits = [];
    (function walk(node) {
      if (node !== sourceVerdict && (node.kind === SyntaxKind.FunctionDeclaration ||
          node.kind === SyntaxKind.ArrowFunction || node.kind === SyntaxKind.FunctionExpression)) return;
      if (node.kind === SyntaxKind.VariableDeclaration && node.initializer?.kind === SyntaxKind.ArrayLiteralExpression) {
        allocation.push({ name: nameOf(node.name), pos: node.pos });
      }
      if (node.kind === SyntaxKind.ReturnStatement) exits.push(node);
      node.forEachChild(walk);
    })(sourceVerdict);
    const queueOwner = sources.get(cardVisibility).slice(sourceVerdict.pos, sourceVerdict.end);
    const [queued] = allocation.filter(({ name }) => new RegExp(`${name}\\.push\\(`, "u").test(queueOwner));
    assert.ok(queued, "the card source reader allocates its queued checks");
    for (const exit of exits.filter(exit => exit.pos > queued.pos)) {
      const text = exit.expression ? sources.get(cardVisibility).slice(exit.expression.pos, exit.expression.end).trim() : "";
      assert.ok(exit.expression?.kind === SyntaxKind.TrueKeyword || new RegExp(`\\b${queued.name}\\b`, "u").test(text),
        `sourceVerdict drops its queued checks at: return ${text}`);
    }
    const cardSource = sources.get(cardVisibility);
    assert.match(cardSource, /const sourceDisposition = sourceWithheld === true \? undefined : sourceDispositionFor\(verdicts\);/u);
    assert.match(cardSource, /sourceWithheld === null && original\.reason === "uncertain" \? await source\?\.\(\) : undefined/u);
    const fileable = functions.get("document-cards.mjs:readFileableCards");
    const cardStore = sources.get("document-cards.mjs");
    const checks = fileable.body.statements.find(node => node.kind === SyntaxKind.ForOfStatement).statement.statements;
    const checkIndex = checks.findIndex(node => cardStore.slice(node.pos, node.end).includes("await reader.check(input)"));
    assert.ok(checkIndex > 0);
    const earlyExits = checks.slice(0, checkIndex).filter(node => node.kind === SyntaxKind.IfStatement);
    assert.deepEqual(earlyExits.map(node => cardStore.slice(node.expression.pos, node.expression.end).trim()), [
      "!card",
      "!input || documentCardStaleness({ card, memoryStates: input.memoryStates })",
    ], "fileability must pass unresolved evidence to the masked check");
    assert.match(cardStore.slice(fileable.pos, fileable.end), /const evidence = reader\.input\(card, false\);/u);
    assert.equal([...sources.get(hostHooks).matchAll(/\braw\s*\(/gu)].length, rawInvocations.length);

    const verdictCalls = callsByTarget.get(`${visibility}:createRawFactVerdict`);
    assert.deepEqual(verdictCalls.filter(call => option(call, "maskedRead")).map(({ file, caller }) => `${file}:${caller}`),
      [`${visibility}:rawVisibilityReader`]);
    assert.deepEqual([...checkedBodies].sort(), protectedFunctions.toSorted());
    const edges = Map.groupBy(calls, ({ file, caller }) => `${file}:${caller}`);
    for (const start of eraseFunctions) {
      const seen = new Set([start]);
      for (const fn of seen) {
        for (const entry of Object.keys(entryImporters)) assert.notEqual(fn, `${visibility}:${entry}`, start);
        // The verdict itself is shared. Its options are classified separately above.
        if (fn === `${visibility}:createRawFactVerdict`) continue;
        for (const call of edges.get(fn) ?? []) seen.add(target(call));
      }
    }
  } finally {
    api.close();
  }
});

test("the optional Raw verdict checks masking after original evidence and maps masked failures to unavailable", async () => {
  const scope = { owner: "owner", namespace: null };
  const segment = { client: "fixture", sessionId: "conversation", messageId: "turn", content: "body", occurredAtMs: null };
  const fact = { ...scope, kind: "session", origin: "forget", actionId: "forget",
    session: { client: segment.client, sessionId: segment.sessionId } };
  const stored = { fact, factId: "session", createdAtMs: 1, epoch: 1n, incarnation: "a".repeat(64) };
  let calls = 0;
  const maskedRead = async () => { calls++; return "masked"; };
  assert.equal(await createRawFactVerdict(scope, [stored], { maskedRead })(segment), "withheld");
  assert.equal(calls, 0);
  assert.equal(await createRawFactVerdict(scope, [], { maskedRead })(segment), "withheld");
  assert.equal(calls, 1);
  assert.equal(await createRawFactVerdict(scope, [], { maskedRead() { throw new Error("fixture"); } })(segment), "unavailable");
  assert.equal(await createRawFactVerdict(scope, [], {})(segment), "visible");
});

test("a memoized deferred Raw verdict queues again and cannot satisfy a delivery read", async () => {
  const scope = { owner: "owner", namespace: null };
  const segment = { client: "fixture", sessionId: "conversation", messageId: "turn", content: "body", occurredAtMs: null };
  const stored = { fact: { ...scope, kind: "text", origin: "edit", mode: "exact", actionId: "edit",
    text: { digests: [await coreDigest("another body")] } },
    factId: "text", createdAtMs: 1, epoch: 1n, incarnation: "a".repeat(64) };
  const checks = [];
  let calls = 0;
  const verdict = createRawFactVerdict(scope, [stored], { async maskedRead() { calls++; return "unavailable"; } });
  for (let i = 0; i < 2; i++) {
    assert.equal(await verdict(segment, false, false, check => checks.push(check)), "visible");
  }
  assert.equal(calls, 0);
  assert.equal(await verdict(segment), "unavailable");
  assert.deepEqual(await Promise.all(checks.map(check => check())), ["unavailable", "unavailable"]);
  assert.equal(calls, 3);
});
