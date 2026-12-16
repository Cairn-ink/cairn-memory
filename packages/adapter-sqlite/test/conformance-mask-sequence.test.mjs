import { test } from "node:test";
import { runSqliteMaskSequences } from "./mask-sequence-fixture.mjs";

test("masked cards stay withheld through later state changes (SQLite, sentence)", { timeout: 3_600_000 },
  () => runSqliteMaskSequences(import.meta.filename));
