import { test } from "node:test";
import { checkCaptureDelivery } from "../../core/test/helpers/masked-capture-delivery.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

await checkCaptureDelivery({
  test(name, scenario) { test(name, migrationDbTest, scenario); },
}, t => fixture(t, "orchard"));
