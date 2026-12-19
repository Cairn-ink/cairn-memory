import { test } from "node:test";
import { checkCaptureDelivery } from "../../core/test/helpers/masked-capture-delivery.mjs";
import { clock, features } from "../../core/test/helpers/masked-dependents.mjs";
import { createMemoryAdapter } from "../src/index.mjs";

test("Capture source delivery", async t => {
  await checkCaptureDelivery(t, async t => {
    const scope = { owner: "copies", namespace: null };
    const storage = createMemoryAdapter({ now: clock.nowMs, capabilities: { ...features, rawArchive: true } });
    const dump = async () => (await storage.harness.dump())[0].rows.map(entry => entry.row);
    return { storage, scope, dump };
  });
});
