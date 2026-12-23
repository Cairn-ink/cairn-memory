import { createMemoryService } from "@cairn-ink/core/service";
import { check, equal } from "./support.mjs";

/** @import { CaptureMessage, ClockAndHash, DocumentCardStore, StorageAdapter, StoredDocumentCardRecord, Tx } from "@cairn-ink/core/ports" */
/** @typedef {StorageAdapter<StoredDocumentCardRecord>} Storage */
/** An empty store of one owner. It declares `originalText`, `rawArchive`, `documentCards` and `fingerprintKey`.
 * @typedef {{
 *   storage: Storage,
 *   owner: string,
 *   rawTexts(): Promise<[sessionId: string, messageId: string, content: string, written: string | null][]>,
 *   everything(): Promise<string>,
 * }} OriginalTextStore */
/** @typedef {{ title: string, run(open: () => Promise<OriginalTextStore>): Promise<void> }} OriginalTextCase */
/** @typedef {Pick<CaptureMessage, "id" | "content" | "role" | "occurredAtMs">} Said */

const client = "test-client";
const dimensions = 1536;
const encoder = new TextEncoder();
/** @param {ArrayBuffer} bytes */
const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");

/** @type {Omit<ClockAndHash, "nowMs">} */
const hashes = {
  monotonicMs: () => performance.now(),
  async sha256Hex(value) {
    return hex(await crypto.subtle.digest("SHA-256", typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)));
  },
  async hmacHex(key, value) {
    const signer = key instanceof Uint8Array ?
      await crypto.subtle.importKey("raw", new Uint8Array(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) : key;
    return hex(await crypto.subtle.sign("HMAC", signer, typeof value === "string" ? encoder.encode(value) : new Uint8Array(value)));
  },
};

/** @param {string} text */
function vector(text) {
  const values = new Float32Array(dimensions);
  let position = 7;
  for (const character of text) position = (position * 31 + /** @type {number} */ (character.codePointAt(0))) % dimensions;
  values[position] = 1;
  return values;
}

/** @param {string} id @param {string} content @param {CaptureMessage["role"]} [role] @returns {Said} */
const said = (id, content, role = "user") => ({ id, role, content, occurredAtMs: 1_000 });
/** @param {string} text */
const converted = text => text.normalize("NFKC");
/** Printable ASCII in its full-width form. @param {string} text */
const wide = text => text.replace(/[!-~]/gu, character => String.fromCodePoint(/** @type {number} */ (character.codePointAt(0)) + 0xfee0));

const area = said("area", "這間 20 m²，一共 10² 盒。");
const steps = said("steps", "① 先加 ½ 杯水\u3000② 等五分鐘！");
const plain = said("plain", "Water the orchids on Mondays.");
const more = said("more", "陽台的花改成週五澆水，可以嗎？");
const key = `sk-${"a1B2c3D4".repeat(4)}`;
const secret = said("secret", `金鑰是 ${key}，不要外傳`);
const wideSecret = said("wide-secret", `新的金鑰：${wide(key)}`);
const cardTitle = "倉庫保養（20 m²）";
const card = said("card", [cardTitle, "", ...Array.from({ length: 18 }, (_, n) => `- 第 ${n + 1} 天：早上８點開門，檢查 ① 號閥門，加水 ½ 桶。`)].join("\n"));

/** The people and the assistants of one owner, on a version of the software.
 * @param {OriginalTextStore} store @param {boolean} [originalText] false: a version that does not keep the texts as they were written. */
function conversations({ storage, owner }, originalText = true) {
  const scope = { owner, namespace: null };
  /** @type {string[]} */
  const seen = [];
  let now = 5_000;
  const service = createMemoryService({
    storage: { ...storage, capabilities: { ...storage.capabilities, originalText } },
    clock: { ...hashes, nowMs: () => now++ },
    config: { documentCards: { enabled: true } },
    gate: { async assertOpen() {} },
    tokens: { countTokens: () => 1 },
    model: {
      model: "fixture", contextWindow: 32_768, countTokens: () => 1,
      async call(_purpose, request) {
        seen.push(JSON.stringify(request));
        const { messages } = /** @type {{ messages: { index: number, content: string }[] }} */ (request.input);
        return { items: messages.filter(({ content }) => content.length < 100)
          .map(({ index, content }) => ({ kind: "fact", content, confidence: 0.9, sourceIndices: [index] })) };
      },
    },
    embedder: { model: "fixture", dimensions, async embed(texts) { return texts.map(vector); } },
  });
  /** @template T @param {(tx: Tx) => Promise<T>} run */
  const read = run => storage.uow.run(owner, { readOnly: true }, run);
  /** @param {string} sessionId @param {readonly Said[]} messages @param {string} [eventId] */
  async function admit(sessionId, messages, eventId = `${sessionId}-${now++}`) {
    const event = { client, sessionId, eventId };
    const { status } = await service.enqueueCapture(scope, { ...event, messages: [...messages] });
    return { event, status };
  }
  /** @param {{ client: string, sessionId: string, eventId: string }} event */
  async function load(event) {
    check(storage.capture.load, "Captured messages need capture.load");
    const capture = storage.capture.load.bind(storage.capture);
    const loaded = await read(tx => capture(tx, { scope, ...event }));
    check(loaded, "A capture keeps its messages");
    return loaded.messages;
  }
  const memories = async () => (await service.exportMemories(scope, { cursor: null, limit: 50 })).items.map(({ text }) => text).sort();
  return {
    scope, service, seen, admit, load, memories,
    /** @param {string} sessionId @param {readonly Said[]} messages @param {string} [eventId] */
    async say(sessionId, messages, eventId) {
      const { event, status } = await admit(sessionId, messages, eventId);
      return { event, status: status === "accepted" ? (await service.runCapture(scope, event)).status : status };
    },
    /** @param {string} text */
    async forget(text) {
      const { items } = await service.exportMemories(scope, { cursor: null, limit: 50 });
      const memory = items.find(item => item.text === text);
      check(memory, `No memory says ${text}`);
      return (await service.forget(scope, memory.id, { kind: "mcp", client: null, sessionId: null })).status;
    },
    cards: () => read(tx => cardStore(storage).list(tx, scope)),
    /** Everything that a person or an assistant can read. */
    async shown() {
      const { items } = await service.listRawMessages(scope, { cursor: null, limit: 50 });
      const found = await service.find(scope, "20 m2", { kinds: ["memory", "raw"], limit: 20 });
      return {
        memories: await memories(),
        raw: items.map(({ sessionId, messageId, role, content }) => JSON.stringify([sessionId, messageId, role, content])).sort(),
        found: { memories: found.memories.map(({ text }) => text).sort(), raw: found.raw.map(row => JSON.stringify([row.sessionId, row.messageId])).sort() },
        cards: (await read(tx => cardStore(storage).list(tx, scope))).map(({ title, body, contentHash }) => ({ title, body, contentHash })),
      };
    },
  };
}

/** @param {Storage} storage @returns {DocumentCardStore<StoredDocumentCardRecord>} */
function cardStore({ documentCards }) {
  check(documentCards, "These cases need documentCards");
  return documentCards;
}

/** @param {Storage} storage @returns {NonNullable<Storage["raw"]>} */
function rawStore({ raw }) {
  check(raw, "These cases need rawArchive");
  return raw;
}

/** The two texts of each message. @param {readonly CaptureMessage[]} messages */
const both = messages => messages.map(({ content, original }) => [content, original ?? null]);
/** @param {readonly Said[]} messages */
const asWritten = messages => messages.map(({ content }) => [converted(content), converted(content) === content ? null : content]);
/** @param {string} sessionId @param {readonly Said[]} messages */
const rows = (sessionId, messages) => messages.map(message => [sessionId, message.id, ...asWritten([message])[0]]);
/** @param {readonly unknown[][]} values */
const sorted = values => values.map(value => JSON.stringify(value)).sort();

/** Neither text of a message is left anywhere. @param {OriginalTextStore} store @param {readonly string[]} texts */
async function gone(store, texts) {
  const everything = await store.everything();
  for (const text of texts) {
    for (const spelling of [text, converted(text), wide(text)]) {
      const stored = JSON.stringify(spelling).slice(1, -1);
      check(!everything.includes(stored), `The store still holds ${stored}`);
    }
  }
}

/** @type {readonly OriginalTextCase[]} */
export const ORIGINAL_TEXT_CASES = [
  {
    title: "a message keeps its text as it was written, first in the capture and then in the archive",
    async run(open) {
      const store = await open();
      const talk = conversations(store);
      const { event, status } = await talk.admit("talk", [area, steps, plain, secret, wideSecret]);
      equal(status, "accepted", "The capture is accepted");
      const waiting = await talk.load(event);
      equal(both(waiting.slice(0, 3)), asWritten([area, steps, plain]), "The capture holds both texts");
      for (const message of waiting) check(Object.hasOwn(message, "original") === (message.id === "area" || message.id === "steps"),
        `Only a text that the conversion changed is kept twice: ${message.id}`);
      equal((await talk.service.runCapture(talk.scope, event)).status, "done", "The capture runs");
      const [kept, masked] = [(await store.rawTexts()).slice(), waiting.slice(3)];
      equal(sorted(kept), sorted([...rows("talk", [area, steps, plain]), ...masked.map(({ id, content }) => ["talk", id, content, null])]),
        "The archive holds both texts");
      for (const { content } of masked) check(content.includes("[REDACTED]"), "A key is masked in every spelling");
      equal(both(await talk.load(event)).map(([, original]) => original), [null, null, null, null, null],
        "A finished capture no longer holds the texts as they were written");
      await gone(store, [key]);
    },
  },
  {
    title: "reads, searches and the model receive the converted text",
    async run(open) {
      const store = await open();
      const talk = conversations(store);
      equal((await talk.say("talk", [area, steps, plain])).status, "done", "The capture runs");
      const { items } = await talk.service.listRawMessages(talk.scope, { cursor: null, limit: 50 });
      equal(items.map(({ content }) => content).sort(), [area, steps, plain].map(({ content }) => converted(content)).sort(), "A list gives the converted text");
      const found = await talk.service.find(talk.scope, "20 m2", { kinds: ["memory", "raw"], limit: 20 });
      check(found.raw.length > 0 && found.memories.length > 0, "A search finds the converted text");
      equal(talk.seen.length, 1, "The model reads the conversation once");
      /** @param {unknown} value */
      const text = value => JSON.stringify(value, (_name, part) => typeof part === "bigint" ? String(part) : part);
      check(!text([items, found]).includes('"original"'), "A read gives the text as it was written");
      const read = text([items, found, talk.seen, await talk.memories()]);
      for (const character of ["²", "①", "½", "，", "！", "\u3000"]) check(!read.includes(character), `A read contains ${character}`);
    },
  },
  {
    title: "a text that does not convert to the stored one is not kept",
    async run(open) {
      const store = await open();
      const { storage, owner } = store;
      const talk = conversations(store);
      const { scope } = talk;
      const raw = rawStore(storage);
      /** @template T @param {(tx: Tx) => Promise<T>} run */
      const write = run => storage.uow.run(owner, { pauseLock: true }, run);
      const stored = "20 m2 in total";
      const messages = ["20 m³ in total", stored, "Another text.", ""].map((original, n) => ({ ...said(`wrong-${n}`, stored), original }));
      const kept = { ...said("right", stored), original: "20 m² in total" };
      const event = { scope, client, sessionId: "direct", eventId: "direct-event", payloadDigest: "a".repeat(64) };
      check(storage.capture.admit, "These cases need capture.admit");
      const admit = storage.capture.admit.bind(storage.capture);
      await write(tx => admit(tx, event, [...messages, kept]));
      equal((await talk.load({ client, sessionId: "direct", eventId: "direct-event" })).map(({ original }) => original ?? null),
        [null, null, null, null, kept.original], "A capture keeps only another spelling of its text");
      await write(tx => raw.archive(tx, event, [...messages, kept]));
      check(raw.importArchive, "These cases need raw.importArchive");
      const importArchive = raw.importArchive.bind(raw);
      await write(tx => importArchive(tx, scope, { client, sessionId: "imported" }, [...messages, kept]));
      equal(sorted(await store.rawTexts()), sorted(["direct", "imported"].flatMap(sessionId =>
        [...messages, kept].map(({ id }) => [sessionId, id, stored, id === "right" ? kept.original : null]))), "The archive keeps only another spelling of its text");
      const cards = cardStore(storage);
      const base = { scope, date: null, contentHash: "sha256:one", origin: /** @type {const} */ ("manual"), sourceMessage: null, sourceMemories: [], sentences: [], stale: [] };
      for (const [id, original, expected] of /** @type {const} */ ([
        ["both", { title: "Plan ①", body: "20 m² in total" }, { title: "Plan ①", body: "20 m² in total" }],
        ["title", { title: "Plan ①", body: "20 m³ in total" }, { title: "Plan ①", body: stored }],
        ["body", { title: "Plan ②", body: "20 m² in total" }, { body: "20 m² in total" }],
        ["neither", { title: "Plan ②", body: "Another text." }, null],
      ])) {
        await write(tx => cards.put(tx, scope, { ...base, id, title: "Plan 1", body: stored, original }));
        equal((await write(tx => cards.get(tx, scope, id)))?.original ?? null, expected, `The card ${id} keeps only other spellings of its texts`);
      }
    },
  },
  {
    title: "a forget removes both texts, also from a capture that is still waiting",
    async run(open) {
      const store = await open();
      const talk = conversations(store);
      equal((await talk.say("talk", [area, plain])).status, "done", "The capture runs");
      const { event } = await talk.admit("later", [said("area-later", area.content), steps]);
      equal(await talk.forget(converted(area.content)), "forgotten", "The memory is forgotten");
      const [first] = await talk.load(event);
      equal([first.content, Object.hasOwn(first, "original")], ["", false], "The waiting message loses both texts");
      await gone(store, [area.content]);
      await talk.service.runCapture(talk.scope, event);
      await gone(store, [area.content]);
      check(!(await talk.memories()).includes(converted(area.content)), "The memory does not come back");
    },
  },
  {
    title: "a forgotten text is refused in every spelling",
    async run(open) {
      const store = await open();
      const talk = conversations(store);
      equal((await talk.say("talk", [area])).status, "done", "The capture runs");
      equal(await talk.forget(converted(area.content)), "forgotten", "The memory is forgotten");
      const before = talk.seen.length;
      for (const [n, text] of [area.content, converted(area.content), wide(area.content), wide(converted(area.content))].entries()) {
        await talk.say(`again-${n}`, [said(`again-${n}`, text)]);
        const { event } = await talk.admit(`waiting-${n}`, [said(`waiting-${n}`, text), said(`plain-${n}`, plain.content)]);
        equal(both(await talk.load(event)), [["", null], [plain.content, null]], "A refused message is stored without its texts");
        await talk.service.importRawMessages(talk.scope, [{ client: "archive", sessionId: `old-${n}`, messages: [said(`old-${n}`, text)] }]);
      }
      await gone(store, [area.content]);
      equal(await talk.memories(), [], "No memory comes back");
      equal(talk.seen.slice(before).filter(request => request.includes("m2") || request.includes("m²")), [], "The model does not see it");
    },
  },
  {
    title: "the same conversation again adds nothing, also after a version that kept only the converted text",
    async run(open) {
      const store = await open();
      const older = conversations(store, false), newer = conversations(store);
      equal((await older.say("talk", [area, plain], "first")).status, "done", "The older version runs");
      const stored = [area, plain].map(({ id, content }) => ["talk", id, converted(content), null]);
      equal(sorted(await store.rawTexts()), sorted(stored), "The older version keeps the converted text");
      const memories = await newer.memories();
      equal((await newer.say("talk", [area, plain], "first")).status, "duplicate", "The same event is a duplicate");
      equal((await newer.say("talk", [area, plain], "second")).status, "done", "The same messages arrive in another event");
      equal(sorted(await store.rawTexts()), sorted(stored), "A stored message stays as it is");
      equal(await newer.memories(), memories, "No memory is added");
      equal((await newer.say("talk", [area, plain, more], "third")).status, "done", "The conversation goes on");
      equal(sorted(await store.rawTexts()), sorted([...stored, ...rows("talk", [more])]), "Only the new message is added");
    },
  },
  {
    title: "a copy of a conversation is recognised across the two versions",
    async run(open) {
      for (const firstVersion of [false, true]) {
        // Told once in full, and forgotten after or before the copy arrives.
        for (const copiedFirst of [true, false]) {
          /** @param {readonly [boolean, boolean]} versions */
          const play = async versions => {
            const store = await open();
            const [first, second] = versions.map(version => conversations(store, version));
            equal((await first.say("talk", [area, more, plain])).status, "done", "The first conversation is stored");
            if (copiedFirst) await second.say("copy", [area, more, plain, steps]);
            equal(await second.forget(converted(more.content)), "forgotten", "The memory is forgotten");
            if (!copiedFirst) await second.say("copy", [area, more, plain, steps]);
            await gone(store, [more.content]);
            return { shown: await second.shown(), seen: second.seen,
              rows: (await store.rawTexts()).map(([sessionId, id, content]) => JSON.stringify([sessionId, id, content])).sort() };
          };
          equal(await play([firstVersion, !firstVersion]), await play([false, false]), "A copy across the versions is treated like any other copy");
        }
      }
    },
  },
  {
    title: "a card keeps its title and its body as they were written",
    async run(open) {
      const store = await open();
      const { storage, owner } = store;
      const talk = conversations(store);
      equal((await talk.say("notes", [card])).status, "done", "The capture runs");
      const [made, ...others] = await talk.cards();
      check(made && others.length === 0, "The message becomes one card");
      equal([made.title, made.body, made.original], [converted(cardTitle), converted(card.content), { title: cardTitle, body: card.content }],
        "The card holds both texts");
      const cards = cardStore(storage), { scope } = talk;
      /** @template T @param {(tx: Tx) => Promise<T>} run */
      const write = run => storage.uow.run(owner, { pauseLock: true }, run);
      const { amendments: _amendments, original: _original, ...record } = made;
      equal((await write(tx => cards.put(tx, scope, { ...record, body: `${made.body}\nDone.`, contentHash: "sha256:next" }))).status, "replaced", "The card is replaced");
      const next = await write(tx => cards.get(tx, scope, made.id));
      check(next && !Object.hasOwn(next, "original"), "A replaced card loses the texts of the card before it");
      await write(tx => cards.put(tx, scope, { ...record, contentHash: "sha256:last", original: made.original }));
      equal((await write(tx => cards.get(tx, scope, made.id)))?.original, made.original, "A replaced card takes the texts of the new one");
      const session = { client, sessionId: "notes" };
      await write(tx => cards.hideWhere(tx, scope, { session }, "forgotten", { purge: true }));
      await write(tx => rawStore(storage).deleteConversation(tx, scope, session));
      equal(await talk.cards(), [], "The card is gone");
      await gone(store, [cardTitle]);
    },
  },
  {
    title: "an import keeps the texts as they were written",
    async run(open) {
      const store = await open();
      const talk = conversations(store);
      const session = { client: "archive", sessionId: "old", messages: [area, steps, plain, secret] };
      await talk.service.importRawMessages(talk.scope, [session]);
      const imported = await store.rawTexts();
      equal(sorted(imported.filter(([, id]) => id !== "secret")), sorted(rows("old", [area, steps, plain])), "The archive holds both texts");
      equal(imported.filter(([, id]) => id === "secret").map(([, , , written]) => written), [null], "A masked text is kept once");
      await talk.service.importRawMessages(talk.scope, [session]);
      equal(sorted(await store.rawTexts()), sorted(imported), "The same import again adds nothing");
      await gone(store, [key]);
    },
  },
  {
    title: "nothing else depends on the texts as they were written",
    async run(open) {
      /** @param {boolean} originalText */
      const play = async originalText => {
        const store = await open();
        const talk = conversations(store, originalText);
        /** @type {unknown[]} */
        const results = [];
        results.push((await talk.say("talk", [area, steps, plain, secret, wideSecret])).status);
        results.push((await talk.say("copy", [area, steps, plain, secret, wideSecret, more])).status);
        results.push((await talk.say("notes", [card])).status);
        results.push(await talk.service.importRawMessages(talk.scope, [{ client: "archive", sessionId: "old", messages: [said("old", more.content), said("other", "一共 ３ 盒！")] }]));
        results.push(await talk.shown());
        results.push(await talk.forget(converted(steps.content)), await talk.shown());
        results.push((await talk.say("again", [said("again", wide(converted(steps.content))), more])).status, await talk.shown());
        const texts = await store.rawTexts();
        return { results, seen: talk.seen, written: texts.filter(([, , , written]) => written !== null).length,
          raw: texts.map(([sessionId, id, content]) => JSON.stringify([sessionId, id, content])).sort(),
          cards: (await talk.cards()).filter(item => Object.hasOwn(item, "original")).length };
      };
      const { written: none, cards: noCards, ...without } = await play(false);
      const { written, cards, ...withTexts } = await play(true);
      equal(withTexts, without, "Results, reads and model requests are the same");
      equal([none, noCards], [0, 0], "A version without the capability keeps nothing more");
      check(written > 0 && cards === 1, "The other one does");
    },
  },
];
