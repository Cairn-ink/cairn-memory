// Inputs for the float4Text tests: crafted elements around float4 rounding edges, and synthetic vectors.
const view = new DataView(new ArrayBuffer(8));
/** The next double above (+1) or below (-1) a finite double. @param {number} x @param {1 | -1} way */
export function nextDouble(x, way) {
  if (x === 0) return way * Number.MIN_VALUE;
  view.setFloat64(0, x);
  view.setBigUint64(0, view.getBigUint64(0) + ((x > 0) === (way > 0) ? 1n : -1n));
  return view.getFloat64(0);
}
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
/** The next float4 away from zero. @param {number} g a float4 value, nonzero */
function nextFloat4Out(g) { f32[0] = g; u32[0] += 1; return f32[0]; }

/** Deterministic values in [-0.5, 0.5). @param {number} seed */
export function random(seed) {
  let x = seed * 2654435761 % 4294967296;
  return () => { x = (x * 1664525 + 1013904223) % 4294967296; return x / 4294967296 - 0.5; };
}

/** Doubles that probe every branch of float4Text and the decimal edges near float4 midpoints. */
export function craftedElements() {
  const out = [0, -0, 1, -1, 0.5, 2 ** -126, -(2 ** -126), nextDouble(2 ** -126, -1), 2 ** -127, -1e-46, 1e-45, 1.4e-45,
    3e-8, -3e-8, 1e-7, 9.99999e-7, 1.234567891e-6, 0.999999999, -0.999999999, 0.1, 1 / 3, Math.PI / 4, 3.4028234663852886e38];
  const next = random(42);
  for (let i = 0; i < 4000; i++) {
    const magnitude = 10 ** -(1 + (i % 9));
    const g = Math.fround((next() + 0.5) * magnitude) * (i % 2 ? -1 : 1);
    if (g === 0) continue;
    const tie = (g + nextFloat4Out(g)) / 2;
    out.push(g, tie, nextDouble(tie, 1), nextDouble(tie, -1), (g + tie) / 2);
  }
  for (let k = -125; k <= 0; k++) {
    const g = 2 ** k;
    f32[0] = g; u32[0] -= 1;
    const below = (g + f32[0]) / 2;
    out.push(g, below, nextDouble(below, 1), nextDouble(below, -1), -below);
  }
  return out;
}

/** Synthetic 1536-d vectors: the cost tool's 6-decimal vectors, float32 values read as doubles, and full doubles. */
export function syntheticVectors(count) {
  const vectors = [];
  for (let i = 0; i < count; i++) {
    const next = random(100000 + i);
    const raw = Array.from({ length: 1536 }, next);
    const norm = Math.hypot(...raw);
    const unit = raw.map(x => x / norm);
    vectors.push(unit.map(x => Math.round(x * 1e6) / 1e6), unit.map(x => Math.fround(x * 0.08)), unit.map(x => x * 3.7));
  }
  return vectors;
}
