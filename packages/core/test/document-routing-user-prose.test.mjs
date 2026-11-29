import assert from "node:assert/strict";
import { test } from "node:test";
import * as routing from "@cairn-ink/core/routing";

const { routeDocumentMessages, buildDocumentCard, documentCardEmbeddingText } = routing;
const enabled = { userProse: true };
const disabled = { userProse: false };
const message = (content, role = "user") => ({ id: "message", role, content });
const prose = length => "The garden opens after sunrise. ".repeat(50).slice(0, length);
const list = "- cedar\n- maple\n";
const table = "| cedar | tall |\n| maple | short |\n";
const code = "```\n";
const explicit = "Remember this garden plan. ";
const markerOnly = "[REDACTED] ".repeat(81);
const redactedOnly = (`Bearer ${"z".repeat(70)}\n`).repeat(81);
const redactableSuffix = ` Bearer ${"z".repeat(70)}`;
const reason = (input, options) => routeDocumentMessages([input], options).chosen[0]?.reason;

test("user prose uses the redacted weighted thresholds and leaves assistant edges unchanged", () => {
  for (const [input, expected] of [
    [message(prose(799)), undefined],
    [message(prose(800)), "long_user"],
    [message("園".repeat(266) + "a"), undefined],
    [message("園".repeat(266) + "ab"), "long_user"],
    [message("a".repeat(788) + redactableSuffix), undefined],
    [message("a".repeat(789) + redactableSuffix), "long_user"],
    [message(prose(1_599)), "long_user"],
    [message(prose(1_600)), "long_any"],
    [message(prose(799), "assistant"), undefined],
    [message(prose(800), "assistant"), "long_assistant"],
  ]) assert.equal(reason(input, enabled), expected);
  assert.equal(routing.USER_PROSE_MIN_WEIGHT, 800);
});

test("user prose still excludes ill-formed, marker-only, and redacted-only input", () => {
  const messages = [prose(800) + "\uD800", markerOnly, redactedOnly, prose(800)].map(content => message(content));
  assert.deepEqual(routeDocumentMessages(messages, enabled), {
    chosen: [{ position: 3, reason: "long_user" }],
    drops: { extract_only: 3, capture_limit: 0, ill_formed_text: 1, marker_only: 2 },
  });
});

test("user prose follows the earlier rules and competes in source order for four slots", () => {
  const messages = [
    message(prose(800)),
    message(prose(1_600)),
    message(prose(800), "assistant"),
    message((list + explicit).padEnd(800, "x")),
    message(explicit.padEnd(800, "x")),
    message(list.padEnd(800, "x")),
    message(prose(850)),
  ];
  assert.deepEqual(routeDocumentMessages(messages, enabled), {
    chosen: [
      { position: 3, reason: "structured:list" },
      { position: 4, reason: "explicit" },
      { position: 2, reason: "long_assistant" },
      { position: 0, reason: "long_user" },
    ],
    drops: { extract_only: 0, capture_limit: 3 },
  });
  assert.deepEqual(routeDocumentMessages(messages.slice(5).concat(messages.slice(0, 2)), enabled), {
    chosen: ["structured:list", "long_user", "long_user", "long_any"].map((reason, position) => ({ position, reason })),
    drops: { extract_only: 0, capture_limit: 0 },
  });
});

function assertLegacyDecision(messages, expected) {
  const legacyBytes = Buffer.from(JSON.stringify(expected));
  for (const options of [[], [{}], [disabled]]) {
    assert.deepEqual(Buffer.from(JSON.stringify(routeDocumentMessages(messages, ...options))), legacyBytes);
  }
}

test("absent and false preserve today's routing decision bytes across the legacy corpus", () => {
  const corpus = [
    [message(""), null],
    [message(prose(799)), null],
    [message(prose(800)), null],
    [message(prose(1_599)), null],
    [message(prose(1_600)), "long_any"],
    [message(prose(799), "assistant"), null],
    [message(prose(798) + "\r\n", "assistant"), null],
    [message(prose(799) + "\r\n", "assistant"), "long_assistant"],
    [message(prose(1_600), "assistant"), "long_assistant"],
    [message("😀".repeat(799) + "a"), null],
    [message("😀".repeat(800)), "long_any"],
    [message("園".repeat(266) + "ab"), null],
    [message("園".repeat(266) + "a", "assistant"), null],
    [message("園".repeat(266) + "ab", "assistant"), "long_assistant"],
    [message("園".repeat(533)), null],
    [message("園".repeat(533) + "a"), "long_any"],
    [message("- cedar\n".padEnd(200, "x")), null],
    [message("| cedar | tall |\n".padEnd(200, "x")), null],
    [message("const cedar\nreturn oak\n".padEnd(200, "x")), null],
    [message("Ｒｅｍｅｍｂｅｒ this ".padEnd(199, "x")), null],
    [message("Ｒｅｍｅｍｂｅｒ this ".padEnd(200, "x")), "explicit"],
    [message("Remember  this ".padEnd(200, "x")), null],
    [message(explicit.padEnd(200, "x"), "assistant"), null],
    [message(explicit.padEnd(1_600, "x")), "long_any"],
    [message("a".repeat(799) + redactableSuffix, "user"), null],
    [message(prose(799) + "\uD800", "assistant"), null, { ill_formed_text: 1 }],
    [message(markerOnly), null, { marker_only: 1 }],
    [message(redactedOnly), null, { marker_only: 1 }],
  ];
  for (const [markers, label] of [
    [list, "list"], [table, "table"], [code, "code"], [list + table, "list+table"],
    [list + code, "list+code"], [table + code, "table+code"], [list + table + code, "list+table+code"],
  ]) {
    corpus.push([message(markers.padEnd(199, "x")), null]);
    corpus.push([message(markers.padEnd(200, "x")), `structured:${label}`]);
  }
  for (const [input, reason, drops] of corpus) {
    assertLegacyDecision([input], {
      chosen: reason ? [{ position: 0, reason }] : [],
      drops: { extract_only: reason ? 0 : 1, capture_limit: 0, ...drops },
    });
  }
  assertLegacyDecision([
    message(list.padEnd(200, "x")), message(prose(800), "assistant"), message(explicit.padEnd(200, "x")),
    message(prose(799) + "\0"), message(explicit.padEnd(1_600, "x")), message(prose(800)),
    message(markerOnly), message(code.padEnd(200, "x"), "assistant"), message(prose(1_600)),
  ], {
    chosen: [
      { position: 2, reason: "explicit" }, { position: 4, reason: "long_any" },
      { position: 1, reason: "long_assistant" }, { position: 7, reason: "structured:code" },
    ],
    drops: { extract_only: 3, capture_limit: 2, ill_formed_text: 1, marker_only: 1 },
  });
  assert.equal(reason(message(prose(800)), enabled), "long_user");
});

test("routed cards retain the whole body, with only the embedding head bounded", async () => {
  const session = { scope: { owner: "owner", namespace: null }, client: "client", canonicalSessionKey: "session" };
  for (const [body, route, embeddingBody] of [
    ["Garden notes\n\n" + prose(1_560) + "\n\nThe gate is closed.", "long_user"],
    ["Garden notes\n".padEnd(19_999, "a"), "long_any", "Garden notes\n".padEnd(4_000, "a")],
    ["園".repeat(19_999), "long_any", "園".repeat(2_524)],
  ]) {
    const input = message(body);
    assert.equal(reason(input, enabled), route);
    const { card, drops } = await buildDocumentCard(input, session);
    assert.deepEqual(drops, {});
    assert.equal(card.body, body);
    const embedding = documentCardEmbeddingText(card);
    assert.equal(embedding, `${card.title}\n\n${embeddingBody ?? body}`);
    assert.ok(Buffer.byteLength(embedding) <= 8_176);
  }
});
