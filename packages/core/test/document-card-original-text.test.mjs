import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDocumentCard } from "../src/routing/index.mjs";
import { displayText, prepareCaptureText } from "../src/index.mjs";

const session = { scope: { owner: "owner", namespace: null }, client: "client", canonicalSessionKey: "session" };
const build = async message => (await buildDocumentCard({ id: "message", role: "user", ...message }, session)).card;
const cardOf = raw => build(prepareCaptureText(raw));

test("a card keeps its title and body as they were written beside the converted ones", async () => {
  const raw = "　１２ m² 的房間：怎麼擺？  \r\n\r\n① 先量尺寸，再畫圖\t\n② 加 ½ 的空間\n";
  const card = await cardOf(raw);
  assert.equal(card.title, "12 m2 的房間:怎麼擺?");
  assert.equal(card.body, " 12 m2 的房間:怎麼擺?\n\n1 先量尺寸,再畫圖\n2 加 1⁄2 的空間\n");
  assert.deepEqual(card.original, {
    title: "１２ m² 的房間：怎麼擺？", body: "　１２ m² 的房間：怎麼擺？\n\n① 先量尺寸，再畫圖\n② 加 ½ 的空間\n",
  });
  assert.equal(displayText(card.title, card.original.title), card.original.title);
  assert.equal(displayText(card.body, card.original.body), card.original.body);
});

test("the text as written changes nothing else on the card", async () => {
  const raw = "標題，一\n\n內文？第二句。第三句！", { content, original } = prepareCaptureText(raw);
  const { original: kept, ...card } = await build({ content, original });
  assert.ok(kept);
  assert.deepEqual(card, await build({ content }));
});

test("only a part that differs has a second copy", async () => {
  assert.equal((await cardOf("plain title\n\nplain body")).original, undefined);
  assert.deepEqual((await cardOf("plain title\n\n內文，在這裡")).original, { body: "plain title\n\n內文，在這裡" });
});

test("a title cut from a long line ends at the same character", async () => {
  for (const [line, units] of [["，".repeat(300), 200], ["½".repeat(20) + "，".repeat(300), 160], ["漢½".repeat(100), 100]]) {
    const { title, original } = await cardOf(`${line}\n\n內文`);
    assert.equal(title.length, 200);
    assert.equal(original.title, line.slice(0, units));
    assert.equal(displayText(title, original.title), line.slice(0, units));
  }
  // The cut falls inside the converted form of one character. The converted title stays.
  const { title, original } = await cardOf(`${"漢".repeat(199)}½，\n\n內文`);
  assert.equal(title, `${"漢".repeat(199)}1`);
  assert.deepEqual(Object.keys(original), ["body"]);
});

test("a title that looks like a secret only after the cut has no second copy", async () => {
  const line = `${"Ａ".repeat(179)} AKIA${"0".repeat(17)}`;
  const { title, original } = await cardOf(`${line}\n\n內文，在這裡`);
  assert.equal(title, `${"A".repeat(179)} AKIA${"0".repeat(16)}`);
  assert.deepEqual(original, { body: `${line}\n\n內文，在這裡` });
});

test("a card whose own masking changes the body has no second copy", async () => {
  const content = "說明,看這裡\n\npassword: hunter2hunter2 結束", original = "說明，看這裡\n\npassword: hunter2hunter2 結束";
  const card = await build({ content, original });
  assert.ok(card.body.includes("[REDACTED]"));
  assert.equal(card.original, undefined);
  assert.equal((await build({ content: "另一段,文字", original })).original, undefined);
  // Conversion joins the number to the token and hides it from the masking rules. The text as written shows it.
  const token = `sk-${"a1B2c3D4".repeat(4)}`;
  assert.equal((await build({ content: `看,1${token}`, original: `看，①${token}` })).original, undefined);
});
