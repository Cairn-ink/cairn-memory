import { test } from "node:test";
import { features, maskVersionCases } from "../../core/test/helpers/mask-version-cases.mjs";
import { createSqliteAdapter } from "../src/adapter.mjs";
import { openStorage } from "../src/schema/open.mjs";
import { scratch } from "./storage-fixtures.mjs";

maskVersionCases({ test, async open(t) {
  const file = scratch();
  t.after(() => file.remove());
  const storage = createSqliteAdapter(await openStorage(file.path), { capabilities: features });
  t.after(() => storage.close());
  return { storage, scope: { owner: "owner", namespace: null } };
} });
