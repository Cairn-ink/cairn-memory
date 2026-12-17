import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "../../../tools/testing/vendor/acorn/acorn.mjs";

const callsByCallee = {
  rawWithholds: ["raw:recordImportDenials", "raw:denyForgottenTextSources", "raw:archive", "raw:captureForgetFilter", "raw:readTimeRawWithholds"],
  maskedRawWithholding: [
    "raw:visibleRows", "raw:readTimeRawWithholds", "raw:maskedStoredTextReader", "raw:readVisibleRawApplied",
    "raw:maskedTopicSourceReader",
  ],
  readTimeRawWithholds: ["raw:appliedRows"],
  visibleRows: ["raw:findVisibleSource:forward", "raw:visibleRawRows", "raw:raw", "raw:listRaw"],
  findVisibleSource: [
    "raw:amendmentSource", "raw:sourceLineageVisible:forward", "raw:receiptSourcesVisible:forward",
    "host-write-hooks:predecessorEvidence:off", "host-write-hooks:captureSources:off",
    "context-raw-read:sourceVisible", "context-raw-read:search", "context-raw-read:revalidate", "context-raw-read:evidence",
    "rationale:readSources",
  ],
  sourceLineageVisible: [
    "raw:receiptSourcesVisible:forward", "raw:receiptSourcesVisible:forward",
    "host-write-hooks:captureSources:off", "context-raw-read:checkLineage",
  ],
  receiptSourcesVisible: ["raw:maskedTopicSourceReader"],
  rawSourcesVisible: ["receipt-read-safety:receiptWithheld:forward"],
  receiptWithheld: ["receipt-read-safety:receiptReadSafety", "index:receiptWithheld:off", "retrieval:readStatements"],
};

const defaultOn = [
  "raw:findVisibleSource", "raw:sourceLineageVisible", "raw:receiptSourcesVisible", "receipt-read-safety:receiptWithheld",
];
const nameOf = node => node?.name ?? node?.value;
const isLiteral = (node, value) => node?.type === "Literal" && node.value === value;
const property = (node, name) => node?.properties?.find(entry => nameOf(entry.key) === name);

function walk(node, visit, parent) {
  visit(node, parent);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) walk(child, visit, node);
    } else if (value?.type) walk(value, visit, node);
  }
}

function calleeName(node) {
  if (node?.type === "ChainExpression") return calleeName(node.expression);
  if (node?.type === "MemberExpression") {
    const { computed, property } = node;
    return computed && property.type === "Identifier" ? undefined : nameOf(property);
  }
  if (node?.type === "Identifier") return node.name;
}

function callerAliases(ast) {
  const known = new Map(Object.keys(callsByCallee).map(name => [name, name]));
  function bind(target, name) {
    const callee = known.get(name);
    if (target?.type === "Identifier" && callee && !known.has(target.name)) known.set(target.name, callee);
  }
  let size;
  do {
    size = known.size;
    walk(ast, (node, parent) => {
      if (node.type === "VariableDeclarator") bind(node.id, calleeName(node.init));
      if (node.type === "AssignmentExpression" && node.operator === "=") bind(node.left, calleeName(node.right));
      if (node.type === "ImportSpecifier") bind(node.local, nameOf(node.imported));
      if (node.type === "Property" && parent?.type === "ObjectPattern") bind(node.value, nameOf(node.key));
    });
  } while (known.size !== size);
  return known;
}

test("Raw masking callers explicitly own their read-time options", async () => {
  const dir = fileURLToPath(new URL("../src/", import.meta.url));
  const files = (await readdir(dir, { recursive: true })).filter(file => file.endsWith(".mjs"));
  const found = Object.fromEntries(Object.keys(callsByCallee).map(name => [name, []]));
  const disabled = [];
  const defaults = [];
  let missingIsOn = 0;
  for (const file of files) {
    const mod = file.slice(0, -4);
    const source = await readFile(join(dir, file), "utf8");
    const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
    const aliases = callerAliases(ast);
    const callers = new WeakMap();
    const falseArguments = new Set();
    const falseProperties = new Set();
    walk(ast, (node, parent) => {
      const functionName = node.type === "FunctionDeclaration" || node.type === "FunctionExpression"
        ? nameOf(node.id ?? (parent?.method ? parent.key : undefined)) : undefined;
      const caller = functionName ? `${mod}:${functionName}` : callers.get(parent) ?? "";
      callers.set(node, caller);
      if (functionName && defaultOn.includes(caller)) {
        const last = node.params.at(-1);
        const binding = property(last?.left, "maskedRead")?.value;
        if (last?.right?.type === "ObjectExpression" && !last.right.properties.length &&
            binding?.type === "AssignmentPattern" && isLiteral(binding.right, true)) defaults.push(caller);
      }
      if (node.type === "Property" && nameOf(node.key) === "maskedRead" && isLiteral(node.value, false)) {
        falseProperties.add(node);
      }
      if (caller === "raw:visibleRows" && node.type === "BinaryExpression" && node.operator === "!==" &&
          calleeName(node.left) === "maskedRead" && node.left.object?.name === "selection" &&
          isLiteral(node.right, false)) missingIsOn++;
      if (node.type === "CallExpression") {
        const callee = aliases.get(calleeName(node.callee));
        if (!callee || (mod === "retrieval" && callee === "visibleRows")) return;
        const option = property(node.arguments.at(-1), "maskedRead");
        let setting = "";
        if (isLiteral(option?.value, false)) {
          setting = ":off";
          falseArguments.add(option);
          disabled.push(`${caller} → ${callee}`);
        } else if (option?.shorthand && option.value.type === "Identifier") {
          setting = ":forward";
        } else if (option) {
          assert.fail(`Unexpected masking option at ${caller} → ${callee}`);
        }
        found[callee].push(caller + setting);
      }
    });
    assert.deepEqual(falseProperties, falseArguments, file);
  }
  for (const [callee, callers] of Object.entries(callsByCallee)) {
    assert.deepEqual(found[callee].sort(), callers.toSorted(), callee);
  }
  assert.deepEqual(disabled.sort(), [
    "host-write-hooks:captureSources → findVisibleSource",
    "host-write-hooks:captureSources → sourceLineageVisible",
    "host-write-hooks:predecessorEvidence → findVisibleSource",
    "index:receiptWithheld → receiptWithheld",
  ]);
  assert.deepEqual(defaults.sort(), defaultOn.toSorted(), "threaded defaults");
  assert.equal(missingIsOn, 1, "visibleRows defaults to masking");
});
