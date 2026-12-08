import assert from "node:assert/strict";
import test from "node:test";
import { capabilities, coreFingerprintLabels } from "@cairn-ink/core";
import { runRawCorrectionWithdrawnCase } from "@cairn-ink/conformance/raw-correction-withdrawn";
import { rawCorrectionReads } from "../../core/src/service/raw-correction-reads.mjs";
import { createMemoryRawCorrectionStore } from "../src/raw-corrections.mjs";
import { createRawPorts } from "../src/raw.mjs";
import { createRetrievalPorts } from "../src/retrieval.mjs";
import { createUnitOfWork } from "../src/unit-of-work.mjs";

test("Memory hides messages with a malformed withdrawal", async t => {
  const work = createUnitOfWork({});
  const { port, uow } = work;
  const scope = { owner: "owner", namespace: null };
  const flags = capabilities({ rawArchive: true, rawCorrections: true });
  const keys = { async userKey() { return null; } };
  const { raw, captureProofs, visibleRawRows, readVisibleRawApplied } =
    createRawPorts(work, keys, async () => [], coreFingerprintLabels, undefined, false, false, undefined, true);
  const { fence } = createRetrievalPorts(port, flags, undefined, visibleRawRows, undefined, readVisibleRawApplied);
  const storage = { capabilities: flags, uow, raw, rawCorrections: createMemoryRawCorrectionStore(port, captureProofs), fence };

  await runRawCorrectionWithdrawnCase({
    storage, scope, service: rawCorrectionReads(storage),
    async replaceAfter(correctionId, after) {
      await uow.run(scope.owner, { pauseLock: true }, tx => port(tx, scope, true, state => {
        const row = state.rawCorrections.rows.get(correctionId);
        assert.equal(row.state, "withdrawn");
        row.after = after;
      }));
    },
  }, (title, run) => t.test(title, run));
});
