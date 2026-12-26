import { normalizeForHash } from "../../core/src/index.mjs";
import { ENGLISH_STOPWORDS } from "../../core/src/retrieval/tokenize.mjs";

/** @import { StoredFact } from "../../core/src/index.mjs" */
/** @import { Scope } from "../../core/src/ports/common.d.ts" */
/** @import { Query } from "./memory-rows.mjs" */
/** @typedef {{client: string, sessionId: string, messageId: string, role?: string}} Repeat */

// Scripts that do not put a space between words.
const PAIRED = String.raw`\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\u30FC`;
const RUN = new RegExp(String.raw`([${PAIRED}]+)|(?:(?![${PAIRED}])[\p{L}\p{M}\p{N}])+`, "gu");
// What an answer to anything can say, and how a memory begins: "The user wants ...".
const COMMON = new Set(("yes yeah yep ok okay sure fine good great nice cool perfect right exactly correct agree agreed approved lgtm please thanks thank " +
  "go ahead proceed continue next step first then now also just way thing done let make made get say said says sounds tell told ca wo " +
  "user users use uses used want wants need needs like likes prefer prefers decide decided").split(" "));
const COMMON_PAIRS = new RegExp(("使用者|用戶|用户|繼續|继续|謝謝|谢谢|麻煩|麻烦|幫忙|帮忙|直接|開始|开始|同意|決定|决定|確定|确定|確認|确认|建議|建议|" +
  "沒問題|没问题|問題|问题|沒錯|没错|了解|收到|現在|现在|然後|然后|之後|之后|如果|已經|已经|時候|时候|知道|覺得|觉得|應該|应该|需要|希望|喜歡|喜欢|" +
  "使用|下一步|一步|一樣|一样|這樣|这样|其他|其它|今天|明天"), "gu");
const FUNCTION_PAIR = new RegExp(String.raw`^[\p{sc=Hiragana}的了是在有和與与或就也都很又再還还把被讓让給给對对從从為为以可會会要不沒没我你您他她它們们這这那個个一二三` +
  "嗎吗吧呢啊喔哦嗯些麼么著着請请好行說说做照者用想先來来去到所因但而]{2}$", "u");

/** The words of a text that say what it is about. An English word counts in its other forms too ("allergy", "allergic").
 * @param {string} text */
function words(text) {
  const plain = text.normalize("NFKC").toLowerCase(), found = new Set();
  for (const [run, paired] of plain.replace(/n?['’]\p{L}{1,2}(?!\p{L})/gu, " ").replace(COMMON_PAIRS, " ").matchAll(RUN)) {
    if (!paired) {
      if (run.length > 1 && !ENGLISH_STOPWORDS.has(run) && !COMMON.has(run)) found.add(run.replace(/s$/u, "").slice(0, 5));
      continue;
    }
    const characters = [...run];
    for (let at = 1; at < characters.length; at++) {
      const pair = characters[at - 1] + characters[at];
      if (!FUNCTION_PAIR.test(pair)) found.add(pair);
    }
  }
  return { found, spaced: !new RegExp(`[${PAIRED}]`, "u").test(plain) };
}

/** Whether what a person said is about the same thing as the memory. "Do it the way you said" can be all that they said about a
 * decision, and they say it about other things as well. It has no word in common with the memory. A memory in another language
 * has none either. Then it is enough that the message is about something.
 * @param {string} said @param {string} memory */
export function isAbout(said, memory) {
  const one = words(said), other = words(memory);
  return one.spaced !== other.spaced ? one.found.size > 0 : [...one.found].some(word => other.found.has(word));
}

/** What the person said in the messages that the forgotten memory cites. A memory often tells it in other words, so a message
 * that repeats it does not match the memory.
 * @param {Query} query @param {Scope} scope @param {readonly StoredFact[]} facts */
export async function citedWords(query, scope, facts) {
  const fact = facts.length === 1 ? facts[0].fact : undefined;
  const memoryId = scope.namespace === null && fact?.kind === "text" ? fact.sourceMemory?.id : undefined;
  if (memoryId === undefined) return undefined;
  const { rows } = await query(`SELECT m.text, r.content FROM memories m
    JOIN core_memory_receipts c ON c.user_id = m.user_id AND c.memory_id = m.id AND c.forgotten_at IS NULL
    JOIN raw_messages r ON (r.user_id, r.client, r.session_id, r.message_id) = (c.user_id, c.client, c.session_id, c.message_id)
    WHERE m.user_id = $1 AND m.id = $2 AND r.role = 'user'`, [scope.owner, memoryId]);
  const said = new Set(rows.filter(({ text, content }) => isAbout(content, text)).map(({ content }) => normalizeForHash(content)));
  return said.size ? { memoryId, said, has: (/** @type {string} */ text) => said.has(normalizeForHash(text)) } : undefined;
}

/** Record erased repeats as sources that were forgotten with the memory, so that they are not stored again. This denies nothing.
 * @param {Query} query @param {string} owner @param {string} memoryId @param {readonly Repeat[]} repeats */
export async function markForgotten(query, owner, memoryId, repeats) {
  if (!repeats.length) return;
  await query(`INSERT INTO core_memory_receipts (user_id, memory_id, client, session_id, message_id, role, forgotten_at)
    SELECT $1, $2, p.client, p."sessionId", p."messageId", CASE p.role WHEN 'assistant' THEN 'assistant' ELSE 'user' END, now()
    FROM jsonb_to_recordset($3::jsonb) AS p(client text, "sessionId" text, "messageId" text, role text)
    ON CONFLICT (user_id, memory_id, client, session_id, message_id) DO NOTHING`, [owner, memoryId, JSON.stringify(repeats)]);
}
