import { registerHooks } from "node:module";

// The adapter imports Core source directly. Give the shared cases and their
// service the same CoreError class even when npm installs a physical copy.
const root = new URL("../../core/src/", import.meta.url);
const imports = new Map([
  ["@cairn-ink/core", new URL("index.mjs", root).href],
  ["@cairn-ink/core/service", new URL("service/index.mjs", root).href],
]);
const resolver = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(imports.get(specifier) ?? specifier, context);
  },
});
let cases;
try {
  cases = await import("@cairn-ink/conformance/forgotten-source-memories");
} finally {
  resolver.deregister();
}

export const { forgottenSourceFixture, forgottenSourceTests, forgottenImportRefusalTests } = cases;
