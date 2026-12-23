// What a person says while a turn is already running: text typed in between,
// the answers to a menu, and the answer to a plan. Claude Code writes each of
// them in a record of its own kind, not as a user message.
//
// Only the structure decides, never the wording. A hook or a setting can answer
// a menu or a plan too, and Claude Code then writes the very same words ("User
// has approved your plan"), so an answer counts only when the record says that
// the person gave it. A menu or plan written in any other way than the one known
// here is left out.

const MENU = "AskUserQuestion";
const PLAN = "ExitPlanMode";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnly = (value, required, optional = []) => isObject(value) &&
  required.every((key) => Object.hasOwn(value, key)) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
const isText = (value) => typeof value === "string" && value.trim() !== "";
const decided = (record, decision, source) =>
  record.permissionDecision?.decision === decision && record.permissionDecision.source === source;

/** Text that the person typed while the assistant was working, or undefined. */
export function interjection(record) {
  if (record?.type !== "attachment" || record.isSidechain === true) return undefined;
  const queued = record.attachment;
  if (queued?.type !== "queued_command" || queued.commandMode !== "prompt" || queued.isMeta === true) return undefined;
  // The terminal names the person. An editor names nobody; there the record
  // says that the text came from this computer.
  const typed = queued.origin === undefined ? queued.rowSource === "local" : queued.origin?.kind === "human";
  if (!typed) return undefined;
  // Should the same text also be written as a user message, it has this id.
  return { id: isText(queued.source_uuid) ? queued.source_uuid : record.uuid, content: queued.prompt };
}

/** Remembers the menus and plans in this record until their answer comes. */
export function noteQuestions(record, questions) {
  if (record?.type !== "assistant" || record.isSidechain === true || !isText(record.uuid) ||
      !Array.isArray(record.message?.content)) return;
  const calls = record.message.content.filter((block) =>
    block?.type === "tool_use" && [MENU, PLAN].includes(block.name) && isText(block.id));
  // Should one record hold two of them, their questions still need ids of their own.
  for (const [index, { id, name, input }] of calls.entries())
    questions.set(id, { name, input, record, prefix: index === 0 ? "" : `${index + 1}.` });
}

// One pair for each question that has an answer. The descriptions, the previews
// and the options that were not chosen stay on the computer.
function menuPairs({ toolUseResult: result }) {
  if (!hasOnly(result, ["questions", "answers"], ["annotations"]) || !Array.isArray(result.questions) ||
      !isObject(result.answers) || !(result.annotations === undefined || isObject(result.annotations))) return [];
  const notes = result.annotations ?? {};
  if (!result.questions.every((question) => hasOnly(question, ["question", "header", "options", "multiSelect"]) &&
      isText(question.question) && Array.isArray(question.options) &&
      question.options.every((option) => hasOnly(option, ["label", "description"], ["preview"])))) return [];
  const asked = result.questions.map(({ question }) => question);
  if (![...Object.keys(result.answers), ...Object.keys(notes)].every((question) => asked.includes(question)) ||
      !Object.values(result.answers).every((answer) => typeof answer === "string") ||
      !Object.values(notes).every((note) => hasOnly(note, [], ["preview", "notes"]) &&
        ["undefined", "string"].includes(typeof note.notes))) return [];
  return asked.map((question, index) => ({ part: String(index + 1), question,
    answer: [result.answers[question], notes[question]?.notes].filter(isText) }))
    .filter(({ answer }) => answer.length > 0);
}

// Pressing a button leaves no words. These stand for it, in the plan's language.
const buttonWords = (plan) =>
  /\p{Script=Han}/u.test(plan) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(plan)
    ? { approved: "核准。", sentBack: "退回。" } : { approved: "Approved.", sentBack: "Not approved." };

function approvedPlan({ toolUseResult: result }, beside) {
  // A remark typed with the approval is the only text next to the result.
  if (!hasOnly(result, ["plan", "isAgent"], ["filePath", "planWasEdited", "hasTaskTool"]) ||
      result.isAgent !== false || !isText(result.plan) || beside.length > 1) return [];
  return [{ part: "plan", question: result.plan, answer: [buttonWords(result.plan).approved, ...beside] }];
}

function planSentBack(record, input) {
  // Escape sends a plan back without a word; then nothing was said.
  if (record.toolDenialKind !== "user-rejected" || record.feedbackTyped !== true ||
      !isText(record.userFeedback) || !isText(input?.plan)) return [];
  return [{ part: "plan", question: input.plan, answer: [buttonWords(input.plan).sentBack, record.userFeedback] }];
}

/**
 * The person's answer to a menu or plan that `noteQuestions` saw: for each
 * question what was asked, as the assistant's words, and what they chose or
 * wrote, as theirs. An empty list for every other record.
 */
export function answeredQuestions(record, questions) {
  if (record?.type !== "user" || record.isSidechain === true || !Array.isArray(record.message?.content)) return [];
  const results = record.message.content.filter((block) => block?.type === "tool_result");
  const asked = results.length === 1 ? questions.get(results[0].tool_use_id) : undefined;
  // The answer names the record that asked. It comes once.
  if (!asked || !isText(record.uuid) || record.isMeta === true || record.sourceToolAssistantUUID !== asked.record.uuid) return [];
  questions.delete(results[0].tool_use_id);
  const refused = results[0].is_error === true;
  if (!(refused ? decided(record, "reject", "user_reject") : decided(record, "accept", "user_temporary"))) return [];
  const beside = record.message.content.filter((block) => block?.type === "text").map((block) => block.text);
  const pairs = asked.name === MENU ? (refused ? [] : menuPairs(record)) :
    refused ? planSentBack(record, asked.input) : approvedPlan(record, beside);
  return pairs.map(({ part, question, answer }) => [
    { id: `${asked.record.uuid}:${asked.prefix}${part}`, role: "assistant", texts: [question], at: asked.record.timestamp },
    { id: `${record.uuid}:${part}`, role: "user", texts: answer, at: record.timestamp,
      during_turn: asked.name === MENU ? "choice" : "plan" },
  ]);
}
