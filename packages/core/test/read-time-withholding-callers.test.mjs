import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packages = fileURLToPath(new URL("../../", import.meta.url));
const names = /\b(?:readTime(?:Masked)?(?:Passage|Text)Withholding|maskedComparisonTexts|KEYLESS_MASK_WORK_UNITS|anchorPlanBinding|matchingAnchorSkips|rememberAnchorPlan)\b/gu;
const allowlist = [
  "adapter-memory/src/raw.mjs:readTimeMaskedPassageWithholding",
  "adapter-memory/src/raw.mjs:readTimeMaskedTextWithholding",
  "adapter-postgres/src/masked-judgment.mjs:readTimeMaskedPassageWithholding",
  "adapter-postgres/src/masked-judgment.mjs:readTimeMaskedTextWithholding",
  "adapter-sqlite/src/masked-read.mjs:readTimeMaskedPassageWithholding",
  "adapter-sqlite/src/masked-read.mjs:readTimeMaskedTextWithholding",
  "core/src/privacy/legacy-passages.d.mts:readTimeMaskedPassageWithholding",
  "core/src/privacy/legacy-passages.d.mts:readTimePassageWithholding",
  "core/src/privacy/legacy-passages.mjs:KEYLESS_MASK_WORK_UNITS",
  "core/src/privacy/legacy-passages.mjs:maskedComparisonTexts",
  "core/src/privacy/legacy-passages.mjs:matchingAnchorSkips",
  "core/src/privacy/legacy-passages.mjs:readTimeMaskedPassageWithholding",
  "core/src/privacy/legacy-passages.mjs:readTimePassageWithholding",
  "core/src/privacy/mask-evidence.d.mts:anchorPlanBinding",
  "core/src/privacy/mask-evidence.d.mts:matchingAnchorSkips",
  "core/src/privacy/mask-evidence.d.mts:rememberAnchorPlan",
  "core/src/privacy/mask-evidence.mjs:anchorPlanBinding",
  "core/src/privacy/mask-evidence.mjs:matchingAnchorSkips",
  "core/src/privacy/mask-evidence.mjs:rememberAnchorPlan",
  "core/src/privacy/text.d.mts:KEYLESS_MASK_WORK_UNITS",
  "core/src/privacy/text.d.mts:maskedComparisonTexts",
  "core/src/privacy/text.mjs:KEYLESS_MASK_WORK_UNITS",
  "core/src/privacy/text.mjs:maskedComparisonTexts",
  "core/src/privacy/withholds.d.mts:readTimeMaskedTextWithholding",
  "core/src/privacy/withholds.d.mts:readTimeTextWithholding",
  "core/src/privacy/withholds.mjs:KEYLESS_MASK_WORK_UNITS",
  "core/src/privacy/withholds.mjs:anchorPlanBinding",
  "core/src/privacy/withholds.mjs:maskedComparisonTexts",
  "core/src/privacy/withholds.mjs:readTimeMaskedTextWithholding",
  "core/src/privacy/withholds.mjs:readTimeTextWithholding",
  "core/src/privacy/withholds.mjs:rememberAnchorPlan",
  "core/src/routing/index.d.mts:readTimeMaskedPassageWithholding",
  "core/src/routing/index.d.mts:readTimeMaskedTextWithholding",
  "core/src/routing/index.mjs:readTimeMaskedPassageWithholding",
  "core/src/routing/index.mjs:readTimeMaskedTextWithholding",
  "core/src/service/relations-judge.mjs:readTimeMaskedTextWithholding",
];

test("read-time withholding references are restricted to their defining modules", async () => {
  const packageDirs = (await readdir(packages, { withFileTypes: true })).filter(entry => entry.isDirectory());
  const references = new Set();
  for (const { name } of packageDirs) {
    const source = join(packages, name, "src");
    const entries = await readdir(source, { withFileTypes: true, recursive: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      const module = relative(packages, path).split(sep).join("/");
      const content = await readFile(path, "utf8");
      for (const [name] of content.matchAll(names)) references.add(`${module}:${name}`);
    }
  }
  assert.deepEqual([...references].sort(), allowlist);
});
