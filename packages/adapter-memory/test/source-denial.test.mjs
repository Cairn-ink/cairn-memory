import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { parse } from "../../../tools/testing/vendor/acorn/acorn.mjs";
import { coreFingerprintLabels } from "@cairn-ink/core";
import { createRawPorts } from "../src/raw.mjs";
import { denyForgottenSource } from "../src/receipt-read-safety.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

const root = new URL("../src/", import.meta.url);
const modules = new Map(readdirSync(root).filter(name => name.endsWith(".mjs")).map(name =>
  [name.slice(0, -4), readFileSync(new URL(name, root), "utf8")]));

// Each edge belongs to the named function, including its callbacks. Check
// the actual subject of each denial, not a line of source or a comment.
const paths = {
  "receipt-read-safety": {
    sourceDenied: ["hasForgottenSource", "hasExplicitSaveAlias"],
    cardSourceDenied: ["sourceDenied:sourceMessage", "sourceDenied:source"],
    receiptWithheld: ["sourceDenied:receipt", "rawSourcesVisible"],
    receiptReadSafety: ["receiptWithheld"],
  },
  "document-cards": {
    readStoredCard: ["cardSourceDenied:card", "sourceDenied:sourceMessage"],
    get: ["readStoredCard"],
    list: ["readStoredCard"],
    visibilityInputs: ["buildVisibilityInput"],
  },
  retrieval: {
    cardVisibilityInput: ["cardSourceDenied:card", "sourceDenied:source", "sentenceSourceMarked"],
    visibleCards: ["cardVisible.forScope", "visible"],
    readStatements: ["sourceDenied:receipt", "receiptWithheld"],
    hydrate: ["sourceDenied:receipt"],
  },
  "context-raw-read": {
    checkLineage: ["sourceDenied:row"],
    sentenceSourceMarked: ["sourceDenied:root"],
    sourceVisible: ["retainedCardMask", "findVisibleSource", "lineageVisible"],
  },
  raw: {
    visibleRows: ["sourceDenied:row"],
    appliedRows: ["sourceDenied:row", "sourceDenied:row", "visibleRawCorrectionBatch"],
    retainedCardMask: ["checkVersions"],
    checkVersions: ["sourceDenied:original", "appliedRows"],
    findOriginalSource: ["sourceDenied:row"],
    findVisibleSource: ["visibleRows"],
    sourceLineageVisible: ["sourceDenied:source"],
    receiptSourcesVisible: ["sourceDenied:receipt", "rawRows.has"],
    amendmentSource: ["findVisibleSource"],
  },
  "context-read": {
    evidence: ["documentCards.get", "cardEvidence", "receiptEvidence"],
    visibleCards: ["loadCardInputs", "visibleDocumentCardRows"],
    receiptEvidence: ["receiptReadSafety"],
  },
  capture: { retainedReceiptIds: ["sourceDenied:source"] },
  "host-write-hooks": { captureSources: ["sourceDenied:source"] },
  inspect: { visibleReceipts: ["receiptReadSafety"] },
};

function callsByFunction(source) {
  const calls = new Map();
  const nameOf = node => node?.name ?? node?.property?.name;
  function visit(node, caller, parent) {
    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
      caller = node.id?.name ?? (parent.method ? parent.key.name : caller);
    }
    if (caller && node.type === "CallExpression") {
      const method = nameOf(node.callee);
      const name = ["has", "get", "forScope"].includes(method) ? nameOf(node.callee.object) + "." + method : method;
      const denied = name === "sourceDenied" || name === "cardSourceDenied";
      if (!calls.has(caller)) calls.set(caller, []);
      calls.get(caller).push(denied ? name + ":" + nameOf(node.arguments[2]) : name);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child?.type) visit(child, caller, node);
      } else if (value?.type) visit(value, caller, node);
    }
  }
  visit(parse(source, { ecmaVersion: "latest", sourceType: "module" }));
  return calls;
}

test("card and receipt reads pass through sourceDenied", () => {
  for (const [file, functions] of Object.entries(paths)) {
    const calls = callsByFunction(modules.get(file));
    for (const [name, edges] of Object.entries(functions)) {
      let offset = 0;
      for (const edge of edges) {
        const index = (calls.get(name) ?? []).indexOf(edge, offset);
        assert.ok(index >= 0, file + "." + name + " requires " + edge);
        offset = index + 1;
      }
    }
  }
});

for (const corrections of [false, true]) {
  test(`denied Raw rows are unavailable to retained masks (corrections=${corrections})`, async () => {
    const work = createUnitOfWork({});
    const { raw, appliedRows, retainedCardMask } = createRawPorts(work, { userKey: async () => null },
      async () => [], coreFingerprintLabels, undefined, false, true, undefined, corrections);
    const scope = { owner: "owner", namespace: null };
    const source = { client: "desktop", sessionId: "session", messageId: "turn" };
    const message = { id: source.messageId, role: "user", content: "Inventory", occurredAtMs: 1 };
    await work.uow.run(scope.owner, { pauseLock: true }, async tx => {
      await raw.archive(tx, { ...source, scope, eventId: "event", payloadDigest: "a".repeat(64) }, [message]);
      await work.port(tx, scope, true, async state => {
        const rows = [...state.rawRows.values()];
        assert.equal(rows.length, 1);
        assert.equal(await retainedCardMask(state, scope, source, 10), "clear");
        assert.equal((await appliedRows(state, scope.owner, rows)).length, 1);
        denyForgottenSource(state, scope.namespace, source);
        assert.equal(await retainedCardMask(state, scope, source, 10), "unavailable");
        assert.deepEqual(await appliedRows(state, scope.owner, rows), []);
        const unexpected = () => assert.fail("retained callback received denied text");
        assert.deepEqual(await appliedRows(state, scope.owner, rows, undefined, undefined, unexpected), []);
      });
    });
  });
}

test("address denials cannot be read directly on another delivery path", () => {
  for (const [file, source] of modules) {
    if (file === "receipt-read-safety") {
      assert.match(source, /import \{ explicitSaveAlias \} from "@cairn-ink\/core\/routing"/u);
      assert.doesNotMatch(source, /mcp-save:/u);
      continue;
    }
    // The fact matcher and physical cleanup also consume forgotten-source
    // keys. Keep those checks local to their existing functions.
    const readers = [];
    let current;
    for (const line of source.split("\n")) {
      const name = /^ *(?:return function|(?:export )?(?:async )?function|async) (\w+)\(/u.exec(line);
      if (name) current = name[1];
      if (line.trim() === "hides(entry) {") current = "hides";
      if (/forgottenSources\.has\(|hasForgottenSource\(/u.test(line)) readers.push(current);
    }
    assert.deepEqual(readers, file === "raw"
      ? ["cardSourceForgotten", "cardSourceForgotten", "recordLineage", "purgeWithheld"]
      : file === "fact-match" ? ["hides"] : [], file);
    assert.doesNotMatch(source, /receiptDenials\.has\(|hasRawReceiptDenial\(|receiptAddressWithdrawn\(/u, file);
  }
});
