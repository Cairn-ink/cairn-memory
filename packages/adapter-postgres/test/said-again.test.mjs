import assert from "node:assert/strict";
import test from "node:test";
import { isAbout } from "../src/said-again.mjs";

const small = "店名叫小日子。", peanuts = "The user is allergic to peanuts.", said = "好，就照你說的做。";
for (const [expected, message, memory] of [
  [true, "I am allergic to peanuts.", "The user avoids peanuts."],
  [true, "I'm allergic to them.", "The user has an allergy."],
  [true, "My pregnancy started in May.", "The user is pregnant."],
  [true, "I earn 8400 a month.", "The user's salary is 8400."],
  [true, "I have two cats.", "The user has a cat."],
  [true, "Postgres", "The shop uses Postgres."],
  [true, "花生", "使用者對花生過敏。"],
  [true, "我對花生過敏。", "使用者不能吃花生。"],
  [true, "我对花生过敏。", "用户对花生过敏。"],
  [true, "我是會計。", "使用者是會計。"], // The first character of the word alone would carry grammar.
  [true, "私はピーナッツアレルギーです。", "ユーザーはピーナッツアレルギーがある。"],
  [true, "ピーナッツは食べません。", "この人はピーナッツ禁止です。"],
  [true, "저는 땅콩 알레르기가 있어요.", "사용자는 땅콩 알레르기가 있다."],
  // Another language than the memory: the message only has to be about something.
  [true, "我對花生過敏。", peanuts],
  [true, "我用 VS Code，對花生過敏。", peanuts],
  [true, "I am allergic to peanuts.", "使用者對花生過敏。"],
  [false, said, peanuts],
  [false, "那你就照你的建議做吧。", peanuts],
  [false, "OK, don't do that then.", small],
  [false, "Yes, let's do it.", small],
  // Answers to anything.
  [false, said, small],
  [false, "好，就照你說的做，請繼續。", "使用者決定繼續照醫生說的做。"],
  [false, "可以，你決定就好。", "使用者決定開幕派對訂在三月。"],
  [false, "好的沒問題，謝謝。", "使用者沒問題就上線。"],
  [false, "好，merge", "使用者決定上線。"],
  [false, "Yes, please go ahead and do it the way you said.", "The user wants it done the way they said."],
  [false, "Sounds good, thanks!", "The user prefers tea."],
  [false, "はい、それでお願いします。", "店の名前は小さな日々にします。"],
  [false, "2", "The user picked 2."],
  [false, "", peanuts],
]) test(`${JSON.stringify(message)} is ${expected ? "" : "not "}about ${JSON.stringify(memory)}`, () => assert.equal(isAbout(message, memory), expected));
