import { createMemoryService } from "@cairn-ink/core/service";
import { extract } from "./capture-documents-support.mjs";
import { assemblyClock } from "./context-assembly-cases.mjs";
import { check, equal } from "./support.mjs";

/** @import { CaptureMessage, FinishItem, MemoryRow } from "@cairn-ink/core/ports" */
/** @import { ConformanceCase } from "./index.d.mts" */

const march = Date.UTC(2025, 2, 1);
const later = Date.UTC(2025, 2, 20);
const coreNow = Date.UTC(2090, 11, 1);
const client = "source-time";
const texts = ["a clock probe", "the march diary", "the epoch diary", "the future diary",
  "the repeated diary", "another clock probe", "an imported memory"];

/** @param {MemoryRow} item @param {number} created @param {number} updated */
function expectTimes(item, created, updated) {
  equal([item.createdAtMs, item.updatedAtMs, item.updatedAtUs], [created, updated, BigInt(updated) * 1000n],
    `Timestamps for ${item.text}`);
}

/** @type {NonNullable<ConformanceCase["followUp"]>} */
export const captureSourceTimeCases = {
  needs: [], requests: { inspect: true },
  async run(ctx) {
    const { adapter, owner, harness } = ctx;
    const { capture, inspect, memories, uow } = adapter;
    const scope = ctx.scope(null);
    const dimensions = ctx.embeddingDimensions ?? 2;
    let items = [extract(texts[0])];
    /** @type {Array<Pick<FinishItem, "createdAtMs">>} */
    let finishTimes = [];
    const countTokens = () => 1;
    const service = createMemoryService({
      storage: {
        ...adapter,
        name: "conformance",
        capture: { ...capture, finish(tx, token, batch, options) {
          finishTimes = batch.map(item => Object.hasOwn(item, "createdAtMs") ? { createdAtMs: item.createdAtMs } : {});
          return capture.finish(tx, token, batch.map(item => ({ ...item, receipts: item.receipts.map(receipt =>
            ({ ...receipt, excerpt: item.content })) })), options);
        } },
      },
      clock: { ...assemblyClock(), nowMs: () => coreNow },
      config: {},
      model: { model: "test", contextWindow: 8192, countTokens, async call() { return { items }; } },
      embedder: { model: "test", dimensions, async embed(input) {
        return input.map(text => {
          const vector = new Float32Array(dimensions);
          const angle = (2 * Math.PI * texts.indexOf(text)) / texts.length;
          vector[0] = dimensions === 1 ? 1 : Math.cos(angle);
          if (dimensions > 1) vector[1] = Math.sin(angle);
          return vector;
        });
      } },
      tokens: { countTokens },
      gate: { async assertOpen() {} },
    });

    /** @param {string} eventId @param {typeof items} extracted @param {...(number | null)} times */
    async function runCapture(eventId, extracted, ...times) {
      items = extracted;
      /** @type {CaptureMessage[]} */
      const messages = times.map((occurredAtMs, index) => ({ id: `${eventId}-${index}`, role: "user",
        content: `Diary entry ${index} for ${eventId}.`, occurredAtMs }));
      const selection = { client, sessionId: eventId, eventId };
      equal((await service.enqueueCapture(scope, { ...selection, messages })).status, "accepted", "Capture admission");
      const done = await service.runCapture(scope, selection);
      check(done.status === "done" && done.result, "Capture finish");
      return done.result.memories;
    }

    /** @param {string} id */
    async function read(id) {
      const item = await uow.run(owner, { readOnly: true }, tx => memories.get(tx, scope, id));
      check(item, "Captured memory must be readable");
      return item;
    }

    await harness.advanceClock?.(Date.UTC(2025, 11, 1));
    const [first] = await runCapture("clock-before", [extract(texts[0])], null);
    equal(finishTimes, [{}], "Unknown receipt times omit the finish item time");
    const before = await read(first.id);
    expectTimes(before, before.createdAtMs, before.createdAtMs);
    check(before.updatedAtMs > later && before.updatedAtMs < coreNow, "Fixture write clock is within the test range");

    const [past] = await runCapture("march", [extract(texts[1], [0, 1, 2])], later, null, march);
    equal(finishTimes, [{ createdAtMs: later }], "Use the latest known receipt time independently of receipt order");
    expectTimes(await read(past.id), later, later);

    const [epoch] = await runCapture("epoch", [extract(texts[2])], -10);
    equal(finishTimes, [{ createdAtMs: 0 }], "Core clamps before the epoch");
    expectTimes(await read(epoch.id), 0, 0);

    const [future] = await runCapture("future", [extract(texts[3])], coreNow + 1);
    equal(finishTimes, [{ createdAtMs: coreNow }], "Core clamps to its clock before finish");

    const batch = await runCapture("same-finish", [0, 1, 2, 3].map(index => extract(texts[4], [index])),
      march, later, march - 1, null);
    equal(batch.map(({ id }) => id), Array.from({ length: 4 }, () => batch[0].id), "Same-finish duplicate IDs");
    equal(batch[0].outcome, "inserted", "Same-finish duplicates follow an insertion");
    expectTimes(await read(batch[0].id), march, later);

    const [touch] = await runCapture("later-finish", [extract(texts[1])], march);
    equal(touch.id, past.id, "Cross-finish duplicate ID");
    const [last] = await runCapture("clock-after", [extract(texts[5])], null);
    const after = await read(last.id);
    expectTimes(after, after.createdAtMs, after.createdAtMs);

    /** @param {number} time @param {string} label */
    function expectWriteTime(time, label) {
      check(time >= before.updatedAtMs && time <= after.updatedAtMs, `${label} must use the adapter write clock`);
    }

    const clamped = await read(future.id);
    expectWriteTime(clamped.createdAtMs, "Future source time");
    expectTimes(clamped, clamped.createdAtMs, clamped.createdAtMs);
    const touched = await read(past.id);
    expectWriteTime(touched.updatedAtMs, "A duplicate from a subsequent finish");
    expectTimes(touched, later, touched.updatedAtMs);

    if (inspect) {
      const { item } = await uow.run(owner, { readOnly: true }, tx => inspect.item(tx, scope, batch[0].id,
        { limit: 10, includeQualification: false }));
      check(item, "Capture receipts must be inspectable where supported");
      equal(item.receipts.map(({ occurredAtMs }) => occurredAtMs).sort(), [march - 1, march, later, null].sort(),
        "Receipts retain occurrence times across a duplicate touch");
      for (const receipt of item.receipts) expectWriteTime(receipt.createdAtMs, "Receipt creation time");
    }

    equal((await service.importMemories(scope, [{ text: texts[6], kind: "fact", createdAtMs: march }],
      { kind: "import", client: null, sessionId: null })).imported, 1, "Core import");
    const { items: imported } = await service.exportMemories(scope, { cursor: null, limit: 20 });
    const row = imported.find(item => item.text === texts[6]);
    check(row, "Imported memory must be readable");
    expectTimes(row, march, coreNow);
  },
};
