import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createMemoryService } from "@cairn-ink/core/service";
import { captureTrace } from "./helpers/service-capture-trace.mjs";

// The model-backed capture trace that service-optional-model.test.mjs qualifies against the
// core-next base with tools/testing/service-optional-model.qualification.mjs.
const QUALIFIED_TRACE = "b611409a80ac7938b4f038693d3d279701dcb909a92af0e5c5069fbeb2680ad2";

/** @param {unknown} trace */
const digest = trace => createHash("sha256").update(JSON.stringify(trace)).digest("hex");

test("a model-backed capture keeps the qualified trace when Raw-only capture is unset or disabled", async () => {
  for (const rawCapture of [undefined, { enabled: false }]) {
    const trace = await captureTrace(deps => createMemoryService(
      rawCapture === undefined ? deps : { ...deps, config: { ...deps.config, rawCapture } }));
    assert.equal(digest(trace), QUALIFIED_TRACE);
  }
});
