import { test } from "node:test";
import { features, maskVersionCases } from "../../core/test/helpers/mask-version-cases.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

for (const fingerprintKey of [false, true]) {
  maskVersionCases({ test: (name, ...rest) => test(`${name}, ${fingerprintKey ? "with" : "without"} a key`, ...rest), async open() {
    return { scope: { owner: "owner", namespace: null }, storage: createMemoryAdapter({ capabilities: { ...features, fingerprintKey } }) };
  } });
}
