import assert from "node:assert/strict";
import test from "node:test";
import { float4Text } from "../src/memory-candidates.mjs";
import { craftedElements, syntheticVectors } from "./float4-text-cases.mjs";

// float4Text shortens each normalized vector element sent to PostgreSQL's vector(1536) without changing the
// float4 it reads. This checks the JavaScript side; float4-text-postgres.test.mjs checks PostgreSQL itself.

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** @param {number} x */
function tie(x) {
  const g = Math.fround(x);
  if (g === x || !Number.isFinite(g) || g === 0) return false;
  f32[0] = g; u32[0] += (x > g) === (g > 0) ? 1 : -1;
  return x === (g + f32[0]) / 2;
}

test("each element names the float4 of its previous text, or keeps that text", () => {
  const synthetic = syntheticVectors(40).flatMap(v => { const n = Math.hypot(...v); return v.map(x => x / n); });
  const values = [...craftedElements(), ...synthetic];
  let ties = 0, kept = 0;
  for (const x of values) {
    const text = float4Text(x);
    if (tie(x) || !(Math.abs(x) >= 2 ** -126)) {
      ties += tie(x) ? 1 : 0;
      assert.equal(text, String(x), `kept ${String(x)}`);
      kept++;
      continue;
    }
    const read = Number(text);
    assert.equal(Math.fround(read), Math.fround(x), `${String(x)} -> ${text}`);
    assert.ok(!tie(read), `${text} is not a float4 midpoint`);
    assert.match(text, /^-?\d+(\.\d*[1-9])?(e[+-]\d+)?$/u, text);
  }
  assert.ok(ties >= 4000, `crafted ties: ${ties}`);
  assert.ok(kept > ties, "subnormals and zeros keep their text");
  // Normalized elements are long doubles; a short decimal input (3e-8) may come out longer, which is harmless.
  const before = synthetic.reduce((sum, x) => sum + String(x).length, 0);
  const after = synthetic.reduce((sum, x) => sum + float4Text(x).length, 0);
  assert.ok(after < before * 0.7, `synthetic text ${after} of ${before} characters`);
});
