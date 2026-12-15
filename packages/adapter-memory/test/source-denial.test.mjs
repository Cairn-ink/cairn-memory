import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const root = new URL("../src/", import.meta.url);
const modules = new Map(readdirSync(root).filter(name => name.endsWith(".mjs")).map(name =>
  [name.slice(0, -4), readFileSync(new URL(name, root), "utf8")]));

// Pin each delivery edge within its own function. A call elsewhere in the
// module cannot stand in for a missing check on a fast path.
const paths = {
  "receipt-read-safety": {
    sourceDenied: ["hasForgottenSource(", "hasExplicitSaveAlias("],
    cardSourceDenied: ["sourceDenied(state, namespace, card.sourceMessage)", "some(({ source }) => sourceDenied(state, namespace, source))"],
    receiptWithheld: ["if (sourceDenied(state, scope.namespace, receipt, true)) return true", "rawSourcesVisible(state,"],
    receiptReadSafety: ["await receiptWithheld("],
  },
  "document-cards": {
    readStoredCard: ["cardSourceDenied(state, scope.namespace, card)", "sourceDenied(state, scope.namespace, amendment.sourceMessage)"],
    get: ["readStoredCard("],
    list: ["readStoredCard("],
    visibilityInputs: ["await buildVisibilityInput("],
  },
  retrieval: {
    cardVisibilityInput: ["if (!definiteOnly && cardSourceDenied(state, scope.namespace, card)) return null", "await sentenceSourceMarked("],
    visibleCards: ["cardVisible.forScope(", "!await visible(card, true)"],
    readStatements: ["if (sourceDenied(state, target.namespace, receipt)) continue", "receiptSafety.receiptWithheld("],
    hydrate: ["filter(receipt => !sourceDenied(state, ref.namespace, receipt))"],
  },
  "context-raw-read": {
    checkLineage: ["sourceDenied(state, scope.namespace, row, true)"],
    sentenceSourceMarked: ["sourceDenied(state, target.namespace, root)"],
    sourceVisible: ["await findVisibleSource(", "await lineageVisible("],
  },
  raw: {
    visibleRows: ["!sourceDenied(state, row.ref.namespace, row, rawCorrections)"],
    appliedRows: ["if (sourceDenied(state, row.ref.namespace, row, true)) continue"],
    findOriginalSource: ["sourceDenied(state, scope.namespace, row)"],
    findVisibleSource: ["await visibleRows("],
    sourceLineageVisible: ["sourceDenied(state, target.namespace, source, true)"],
    receiptSourcesVisible: ["if (sourceDenied(state, scope.namespace, receipt, true)) return false", "if (!state.rawRows.has(id))"],
    amendmentSource: ["await findVisibleSource("],
  },
  "context-read": {
    evidence: ["await documentCards?.get(", "cardEvidence(", "await receiptEvidence("],
    visibleCards: ["await loadCardInputs(", "await visibleDocumentCardRows("],
    receiptEvidence: ["await receiptReadSafety("],
  },
  capture: { retainedReceiptIds: ["if (sourceDenied(state, namespace, source)) return null"] },
  "host-write-hooks": { captureSources: ["if (sourceDenied(state, scope.namespace, source, true)) continue"] },
  inspect: { visibleReceipts: ["await receiptReadSafety("] },
};

test("card and receipt reads pass through sourceDenied", () => {
  for (const [file, functions] of Object.entries(paths)) {
    const source = modules.get(file);
    for (const [name, calls] of Object.entries(functions)) {
      const start = new RegExp(`^( *)(?:export )?(?:async )?(?:function )?${name}\\(`, "mu").exec(source);
      assert.ok(start, file + "." + name);
      const rest = source.slice(start.index);
      const body = rest.slice(0, rest.indexOf("\n" + start[1] + "}"));
      let offset = 0;
      for (const call of calls) {
        const index = body.indexOf(call, offset);
        assert.ok(index >= 0, file + "." + name + " requires " + call);
        offset = index + call.length;
      }
    }
  }
});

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
