import test from "node:test";
import { createMemoryAdapter } from "../src/index.mjs";
import { checkDelivery } from "./fixtures/shared-receipt-delivery.mjs";

test("native memory forget withholds the sharer's receipt", async t => {
  await checkDelivery(t, createMemoryAdapter({ capabilities: { inspect: true } }));
});
