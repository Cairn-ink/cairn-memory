import { receiptTests } from "../../adapter-memory/test/masked-receipt-writes.test.mjs";
import { fixture, migrationDbTest } from "./masked-fixture.mjs";

receiptTests(migrationDbTest, t => fixture(t, "copies"));
