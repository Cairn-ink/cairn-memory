import { test } from "node:test";
import { runMaskSequences } from "@cairn-ink/conformance/mask-sequence";
import { env } from "./mask-sequence-fixture.mjs";

test("masked cards stay withheld through later state changes (memory)", { timeout: 3_600_000 },
  () => runMaskSequences(env));
