import { createHash } from "node:crypto";
import test from "node:test";
import { ALIAS_ONE_HOP_CASES } from "@cairn-ink/conformance/alias-one-hop";
import { createMemoryAdapter } from "../src/index.mjs";

const hashSessionKey = (client, id) => createHash("sha256").update(JSON.stringify([client, id])).digest("hex");

for (const candidate of ALIAS_ONE_HOP_CASES) {
  const todo = candidate.title.startsWith("Ordinary") ? false : "no entry point can write this data";
  test(candidate.title, { todo }, () => candidate.run(createMemoryAdapter({ hashSessionKey, capabilities: {
    rawArchive: true, documentCards: true, documentCardSearch: true, inspect: true, contextRead: true, nearDuplicate: true,
  } }), crypto.randomUUID()));
}
