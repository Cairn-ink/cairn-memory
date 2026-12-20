import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "../../../tools/testing/vendor/acorn/acorn.mjs";

const sourceRoot = fileURLToPath(new URL("../src/", import.meta.url));
const originalMatchers = new Set([
  "denyForgottenTextSources", "eraseWithheldSourceVectors", "forgetPassageMatcher",
  "purgeRawMessages", "purges", "refusesSource", "scrubTitles",
]);
const maskedReaders = new Set([
  "collectMaskedReads", "createMaskReaders", "maskedForRequest", "maskedOutcome", "maskedTextReader",
  "readMaskedProjection", "readTimeMaskedPassageWithholding", "readTimeMaskedTextWithholding",
  "resolveMaskedRows", "sourceDisposition", "withMaskRead",
]);
const originalArgument = new Map([
  ["addressReceipt", [8, false]],
  ["anchorsVisible", [5, false]],
  ["cardSourceVisible", [4, false]],
  ["inputReader", [2, true]],
  ["receiptProjector", [4, false]],
  ["receiptReadSafety", [11, false]],
  ["vectorPayloadReader", [2, true]],
  ["vectorSourceReader", [2, true]],
  ["visibleSqliteCardRows", [6, true]],
  ["withholdReason", [9, false]],
]);
const originalRaw = new Set(["raw.mjs", "raw-purge.mjs"]);
const originalOnly = [
  "adapter.mjs:createSqliteAdapter → eraseWithheldSourceVectors",
  "capture.mjs:blocks → refusesSource",
  "capture.mjs:denyAdmissionSources → eraseWithheldSourceVectors",
  "capture.mjs:retainedReceiptIds → addressReceipt",
  "context-lexical.mjs:reconcileCards → visibleSqliteCardRows",
  "document-card-visibility.mjs:erasedMemoryText → purges",
  "document-card-visibility.mjs:forgottenSpanSources → purges",
  "document-card-visibility.mjs:input → purges",
  "document-card-visibility.mjs:sourceWithheld → purges",
  "document-cards.mjs:eraseWithheldSourceVectors → vectorPayloadReader",
  "document-cards.mjs:eraseWithheldSourceVectors → vectorSourceReader",
  "document-cards.mjs:linkMemories → vectorSourceReader",
  "memories.mjs:erase → eraseWithheldSourceVectors",
  "memories.mjs:erase → scrubTitles",
  "memory-relations.mjs:predecessorsForRestore → visibility",
  "migrate/index.mjs:reconcileForgottenSources → denyForgottenTextSources",
  "migrate/placement.mjs:visible → visibility",
  "migrate/raw-privacy.mjs:fenceArrival → eraseWithheldSourceVectors",
  "placement-visibility.mjs:createTitleScrubber → visibility",
  "procedural-tags.mjs:write → anchorsVisible",
  "raw-purge.mjs:denyForgottenTextSources → hides",
  "raw-purge.mjs:denyForgottenTextSources → hides",
  "raw-purge.mjs:matches → purges",
  "raw-purge.mjs:matches → purges",
  "raw.mjs:archive → eraseWithheldSourceVectors",
  "raw.mjs:archive → hides",
  "raw.mjs:archive → importTextBlocked",
  "raw.mjs:archive → refusesSource",
  "raw.mjs:changed → scrubTitles",
  "raw.mjs:deleteConversation → eraseWithheldSourceVectors",
  "raw.mjs:eraseSessions → eraseWithheldSourceVectors",
  "raw.mjs:fenceSession → eraseWithheldSourceVectors",
  "raw.mjs:fenceSession → scrubTitles",
  "raw.mjs:importArchive → importTextBlocked",
  "raw.mjs:importArchive → refusesSource",
  "raw.mjs:matchesCopy → importTextBlocked",
  "raw.mjs:purgeWithheld → eraseWithheldSourceVectors",
  "raw.mjs:purgeWithheld → purgeRawMessages",
  "raw.mjs:recordImportDenials → eraseWithheldSourceVectors",
  "raw.mjs:recordImportDenials → forgetPassageMatcher",
  "raw.mjs:recordImportDenials → hides",
  "raw.mjs:recordImportDenials → importTextBlocked",
  "raw.mjs:recordLineage → eraseWithheldSourceVectors",
  "suppressions.mjs:isReceiptCorrection → purges",
  "suppressions.mjs:receiptWithheld → refusesSource",
  "suppressions.mjs:receiptWithheld → refusesSource",
  "suppressions.mjs:writeFact → denyForgottenTextSources",
  "suppressions.mjs:writeFact → eraseWithheldSourceVectors",
  "suppressions.mjs:writeFact → scrubTitles",
  "topics.mjs:applyPlacement → visibility",
  "topics.mjs:create → visibility",
  "topics.mjs:markFailed → visibility",
];
const explicitOriginalOnly = [
  "capture.mjs:retainedReceiptIds → addressReceipt",
  "context-lexical.mjs:reconcileCards → visibleSqliteCardRows",
  "document-cards.mjs:eraseWithheldSourceVectors → vectorPayloadReader",
  "document-cards.mjs:eraseWithheldSourceVectors → vectorSourceReader",
  "document-cards.mjs:linkMemories → vectorSourceReader",
  "memory-relations.mjs:predecessorsForRestore → visibility",
  "migrate/placement.mjs:visible → visibility",
  "placement-visibility.mjs:createTitleScrubber → visibility",
  "procedural-tags.mjs:write → anchorsVisible",
  "topics.mjs:applyPlacement → visibility",
  "topics.mjs:create → visibility",
  "topics.mjs:markFailed → visibility",
];
const masked = [
  "adapter.mjs:createSqliteAdapter → withMaskRead",
  "context-lexical.mjs:deliveryEpochs → readMaskedProjection",
  "context-raw-read.mjs:addressReceipt → withMaskRead",
  "context-raw-read.mjs:documentCardAmendmentSource → collectMaskedReads",
  "context-raw-read.mjs:documentCardAmendmentSource → maskedOutcome",
  "context-raw-read.mjs:revalidate → collectMaskedReads",
  "context-raw-read.mjs:revalidate → maskedOutcome",
  "context-raw-read.mjs:search → collectMaskedReads",
  "context-raw-read.mjs:search → maskedOutcome",
  "context-raw-read.mjs:visibility → createMaskReaders",
  "context-read.mjs:evidence → readMaskedProjection",
  "document-card-visibility.mjs:compute → collectMaskedReads",
  "document-card-visibility.mjs:dispositionBatch → maskedForRequest",
  "document-card-visibility.mjs:dispositionBatch → sourceDisposition",
  "document-card-visibility.mjs:inputReader → sourceDisposition",
  "document-card-visibility.mjs:readMemory → collectMaskedReads",
  "document-card-visibility.mjs:resolve → maskedOutcome",
  "document-card-visibility.mjs:sources → createMaskReaders",
  "document-card-visibility.mjs:storedReader → maskedForRequest",
  "document-card-visibility.mjs:storedReader → maskedTextReader",
  "document-card-visibility.mjs:vectorPayloadReader → maskedTextReader",
  "document-cards.mjs:put → maskedOutcome",
  "document-cards.mjs:visibilityInputs → sourceDisposition",
  "document-cards.mjs:visibilityInputs → sourceDisposition",
  "document-cards.mjs:visibilityInputs → sourceDisposition",
  "document-cards.mjs:visibleRecord → maskedOutcome",
  "document-cards.mjs:visibleRecord → maskedOutcome",
  "inspect.mjs:item → readMaskedProjection",
  "inspect.mjs:item → visibility",
  "inspect.mjs:list → readMaskedProjection",
  "inspect.mjs:list → visibility",
  "inspect.mjs:receiptProjector → withMaskRead",
  "masked-read.mjs:createMaskReaders → maskedTextReader",
  "masked-read.mjs:maskedTextReader → readTimeMaskedPassageWithholding",
  "masked-read.mjs:maskedTextReader → readTimeMaskedPassageWithholding",
  "masked-read.mjs:maskedTextReader → readTimeMaskedTextWithholding",
  "masked-read.mjs:readMaskedProjection → createMaskReaders",
  "masked-read.mjs:resolve → collectMaskedReads",
  "masked-read.mjs:resolve → createMaskReaders",
  "masked-read.mjs:resolve → maskedOutcome",
  "masked-read.mjs:sourceDisposition → maskedOutcome",
  "memories.mjs:exportPage → readMaskedProjection",
  "memory-relations.mjs:readMany → readMaskedProjection",
  "memory-relations.mjs:readMany → readMaskedProjection",
  "memory-relations.mjs:readMany → visibility",
  "memory-relations.mjs:readMany → visibility",
  "placement-visibility.mjs:scoped → withMaskRead",
  "procedural-tags.mjs:read → readMaskedProjection",
  "raw-read.mjs:listRaw → resolveMaskedRows",
  "raw-read.mjs:raw → resolveMaskedRows",
  "raw-read.mjs:visibility → maskedTextReader",
  "receipt-read-safety.mjs:cardSourceVisible → withMaskRead",
  "receipt-read-safety.mjs:receiptReadSafety → withMaskRead",
  "receipt-read-safety.mjs:withholdReason → withMaskRead",
  "retrieval.mjs:assertVisible → readMaskedProjection",
  "retrieval.mjs:assertVisible → resolveMaskedRows",
  "retrieval.mjs:createMemoryVectorProbe → readMaskedProjection",
  "retrieval.mjs:hydrate → readMaskedProjection",
  "retrieval.mjs:lexical → readMaskedProjection",
  "retrieval.mjs:readStatements → readMaskedProjection",
  "retrieval.mjs:readVisibleRaw → resolveMaskedRows",
  "retrieval.mjs:readVisibleRawApplied → resolveMaskedRows",
  "retrieval.mjs:recent → readMaskedProjection",
  "retrieval.mjs:vector → readMaskedProjection",
  "retrieval.mjs:visibleSources → readMaskedProjection",
  "topic-card-placement.mjs:annotations → readMaskedProjection",
  "topic-card-placement.mjs:pendingCards → readMaskedProjection",
  "topics.mjs:catalog → visibility",
  "topics.mjs:catalog → visibility",
  "topics.mjs:forMemories → visibility",
  "topics.mjs:forMemory → visibility",
  "topics.mjs:list → visibility",
  "topics.mjs:members → visibility",
  "topics.mjs:memoryCounts → visibility",
  "topics.mjs:pending → visibility",
  "topics.mjs:readPlacement → readMaskedProjection",
  "topics.mjs:regroupSnapshot → visibility",
  "topics.mjs:titleSourceReader → visibility",
  "topics.mjs:unfiled → visibility",
];

function walk(node, visit, parents = []) {
  visit(node, parents);
  const nested = [...parents, node];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) walk(child, visit, nested);
    } else if (value?.type) walk(value, visit, nested);
  }
}

function name(node) {
  if (node?.type === "Identifier") return node.name;
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "MemberExpression") return name(node.property);
}

function caller(parents) {
  for (let i = parents.length - 1; i >= 0; i--) {
    const node = parents[i], parent = parents[i - 1];
    if (node.type === "FunctionDeclaration") return node.id.name;
    if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
      if (parent?.type === "Property") return name(parent.key);
      if (parent?.type === "AssignmentExpression" && name(parent.left.object) === "receiptReadSafety") return name(parent.left);
      if (parent?.type === "VariableDeclarator") {
        const binding = name(parent.id);
        // Preserve the named entry point enclosing a transaction or SQL callback.
        if (binding !== "snapshot" && binding !== "candidates") return binding;
      }
    }
  }
  return "<module>";
}

function calls(source, path) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const aliases = new Map();
  const tracked = new Set([...originalMatchers, ...maskedReaders, ...originalArgument.keys(),
    "hides", "importTextBlocked", "visibility"]);
  let size;
  do {
    size = aliases.size;
    walk(ast, node => {
      if (node.type === "ImportSpecifier") {
        const imported = name(node.imported);
        if (tracked.has(imported)) aliases.set(name(node.local), imported);
      }
      if (node.type !== "VariableDeclarator") return;
      if (node.id.type === "ObjectPattern") {
        for (const property of node.id.properties) {
          const key = name(property.key), target = name(property.value);
          if (target && tracked.has(key)) aliases.set(target, key);
        }
      } else if (node.id.type === "Identifier") {
        const source = name(node.init), canonical = aliases.get(source) ?? source;
        if (tracked.has(canonical)) aliases.set(node.id.name, canonical);
      }
    });
  } while (aliases.size !== size);
  const originalSites = [], explicitOriginalSites = [], maskedSites = [], defaultMaskedSites = [];
  walk(ast, (node, parents) => {
    if (node.type !== "CallExpression") return;
    const spelling = name(node.callee), callee = aliases.get(spelling) ?? spelling;
    const originalFlag = originalArgument.get(callee);
    const optOut = originalFlag && node.arguments[originalFlag[0]]?.type === "Literal" &&
      node.arguments[originalFlag[0]].value === originalFlag[1];
    const originalOption = node.arguments.some(argument => argument.type === "ObjectExpression" &&
      argument.properties.some(property => name(property.key) === "maskedRead" && property.value?.value === false ||
        name(property.key) === "originalOnly" && property.value?.value === true));
    const maskedVisibility = callee === "visibility" && node.arguments.some(argument => argument.type === "ObjectExpression" &&
      argument.properties.some(property => name(property.key) === "maskedRead" && name(property.value) === "maskedRead"));
    const site = `${path}:${caller(parents)} → ${callee}`;
    if (optOut || originalOption) explicitOriginalSites.push(site);
    if (optOut || originalOption || originalMatchers.has(callee) ||
        (originalRaw.has(path) && (callee === "hides" || callee === "importTextBlocked"))) originalSites.push(site);
    if (maskedReaders.has(callee) || maskedVisibility) maskedSites.push(site);
    if (originalFlag && (!node.arguments[originalFlag[0]] || name(node.arguments[originalFlag[0]]) === "undefined")) {
      defaultMaskedSites.push(site);
    }
  });
  return { originalSites, explicitOriginalSites, maskedSites, defaultMaskedSites };
}

test("SQLite original-only callers and masked readers are pinned", async () => {
  const entries = await readdir(sourceRoot, { withFileTypes: true, recursive: true });
  const sources = await Promise.all(entries.filter(entry => entry.isFile() && entry.name.endsWith(".mjs"))
    .map(async entry => {
      const path = join(entry.parentPath, entry.name);
      return calls(await readFile(path, "utf8"), path.slice(sourceRoot.length));
    }));
  assert.deepEqual(sources.flatMap(site => site.explicitOriginalSites).sort(), explicitOriginalOnly);
  assert.deepEqual(sources.flatMap(site => site.originalSites).sort(), originalOnly);
  assert.deepEqual(sources.flatMap(site => site.maskedSites).sort(), masked);
});

test("the caller audit follows imported, destructured and assigned aliases", () => {
  assert.deepEqual(calls(`
    import { maskedTextReader as prepare } from "./masked-read.mjs";
    const reader = prepare;
    const { vectorSourceReader: sources } = visibility;
    reader(scope, facts);
    sources(db, scope, true);
  `, "fixture.mjs"), {
    originalSites: ["fixture.mjs:<module> → vectorSourceReader"],
    explicitOriginalSites: ["fixture.mjs:<module> → vectorSourceReader"],
    maskedSites: ["fixture.mjs:<module> → maskedTextReader"],
    defaultMaskedSites: [],
  });
});

test("omitting a shared helper mode selects masking", () => {
  const actual = calls(`
    import { receiptProjector as project } from "./inspect.mjs";
    const { vectorSourceReader: sources } = visibility;
    project(db, scope, policy, check);
    sources(db, scope);
  `, "fixture.mjs");
  assert.deepEqual(actual.explicitOriginalSites, []);
  assert.deepEqual(actual.defaultMaskedSites, [
    "fixture.mjs:<module> → receiptProjector",
    "fixture.mjs:<module> → vectorSourceReader",
  ]);
});
