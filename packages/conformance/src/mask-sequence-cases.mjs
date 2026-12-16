// @ts-nocheck -- Node-only test helper shared by adapter suites.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { documentCardVisible } from "@cairn-ink/core/routing";
import { createMemoryService } from "@cairn-ink/core/service";

const sha256Hex = text => createHash("sha256").update(text).digest("hex");
export const SENTENCE = "The shutters open at dusk.";
export const CONTACT = "The contact is guide@example.net.";
/** The second Raw turn of the routed sentence and ancestor fixtures (linked-card-masking-cases.mjs:67). */
export const TURN = SENTENCE + " " + CONTACT;
/** The memory adapter's receipt scan bound (packages/adapter-memory/src/context-raw-read.mjs:15). */
export const MEMORY_RECEIPT_SCAN = 16_384;
/** Clock for the cases that capture a turn, as in the card proof root marker cases. */
export const CAPTURE_NOW_MS = 100_000;
/** A card page holds this many code units (linked-card-masking-cases.mjs:91, 95). */
const PAGE_UNITS = 8192;

/**
 * The anchor row and its receipt (2) plus the filler row (1)
 * plus 16,381 filler receipts make 16,384 scanned entries. One more addReceipt makes 16,386.
 */
export const NAMESPACE_FILLER = Object.freeze({ suffix: "", kind: "namespace", receipts: MEMORY_RECEIPT_SCAN - 3 });

const ACTIONS = ["limit-router", "limit-manual", "fence", "erase", "conflict", "withdrawal", "delete"];

/** Paths served from storage for any card. */
export const DIRECT_PATHS = Object.freeze(["visibility:ordinary", "visibility:ref", "visibility:page", "get", "list",
  "readCard", "explicit"]);
/** Context Read paths: they reach a card only through a session attachment and its issued refs. */
export const SESSION_PATHS = Object.freeze(["context", "snapshot", "refPage", "refContinuation"]);
/**
 * Refusals that withhold on each fetch path, as in linked-card-masking-cases.mjs:165-168: a redeemed snapshot is
 * stale, a ref, cursor or explicit ref is unavailable. Any other code is unexpected and makes the case invalid.
 */
const WITHHOLDING_CODES = Object.freeze({
  explicit: ["evidence_unavailable"], snapshot: ["snapshot_stale"],
  refPage: ["evidence_unavailable"], refContinuation: ["evidence_unavailable"],
});

/** Steps whose inspection requireInspection() has checked, so runOne() can tell an unchecked last step. */
const inspected = new WeakSet();

/** @param {{fillers: any[]}} env */
export function caseSpecs(env) {
  const specs = [];
  for (const field of ["sentence", "ancestor"]) {
    for (const action of ACTIONS) {
      if (action.startsWith("limit-")) {
        for (const filler of env.fillers) specs.push({ id: `${field} ${action}${filler.suffix}`, field, action, filler });
      } else {
        specs.push({ id: `${field} ${action}`, field, action, filler: null });
      }
    }
  }
  if (env.provenVariants) {
    for (const spec of [...specs]) {
      if (["fence", "erase", "conflict", "withdrawal"].includes(spec.action)) {
        specs.push({ ...spec, proven: true, id: spec.id + " proven" });
      }
    }
  }
  specs.push({ field: "sentence", action: "late-capture", id: "sentence late-capture" });
  for (const action of ["addReceipt", "fence", "erase", "conflict"]) {
    for (const correction of ["current", "intermediate"]) {
      specs.push({ field: "sentence", action, correction, id: `corrected source ${correction} ${action}` });
    }
    specs.push({ field: "sentence", action, amendment: true, id: "amendment quote " + action });
  }
  return specs;
}

/** @param {unknown} error */
function describeError(error) {
  const value = /** @type {any} */ (error);
  return { code: value?.code ?? null, message: String(value?.message ?? value).slice(0, 400),
    stack: typeof value?.stack === "string" ? value.stack.split("\n").slice(0, 8).join("\n") : null };
}

/** @template T @param {() => Promise<T>} work
 * @returns {Promise<{ok: true, value: T} | {ok: false, code: string | null, message: string}>} */
async function attempt(work) {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    const { code, message } = describeError(error);
    return { ok: false, code, message };
  }
}

/** @param {{ok: false, code: string | null, message: string}} result */
const rejected = ({ code, message }) => ({ outcome: "rejected", code, message: code ? undefined : message });

/** @param {string} text */
const escaped = text => JSON.stringify(text).slice(1, -1);

/** @param {{body: string}} card */
const bodyLines = card => card.body.split("\n").map(line => line.trim()).filter(Boolean);

/**
 * The needles of linked-card-masking-cases.mjs:150-156 for one target: id, title, issued ref, every body line,
 * plus the compact excerpt (title and first body line) and the masked contact. JSON-escaped, as JSON.stringify writes them.
 */
function needles(target) {
  const { card } = target;
  const common = [["address", "guide@example.net"], ["amendment", target.amendmentId]];
  const values = target.role === "parent" ? [["quote", SENTENCE]] : [["id", card.id], ["title", card.title], ["excerpt", card.title + "\n" + card.body.split("\n")[0]],
    ...bodyLines(card).map((line, i) => ["body line " + (i + 1), line]), ["contact", CONTACT], ["masked passage", TURN.replace("guide@example.net", "[REDACTED]")], ["ref", target.ref]];
  return values.concat(common)
    .filter(([, value]) => typeof value === "string" && value !== "")
    .map(([label, value]) => [label, escaped(/** @type {string} */ (value))]);
}

/** Which needles the whole serialized value carries. Flags only, never the text itself. */
function matches(value, target) {
  const text = JSON.stringify(value) ?? "";
  return needles(target).filter(([, needle]) => text.includes(needle)).map(([label]) => label);
}

function absent(entry) {
  return entry.served !== true && !entry.matched?.length;
}

function op(record, name, ok, detail) {
  record.ops.push({ name, ok, detail });
  if (!ok) record.invalid.push(name + ": unexpected result");
}

/** @param {any} env @param {{attachable: boolean}} target @param {string} path */
function support(env, target, path) {
  const reason = env.unsupported?.[path];
  if (reason) return { label: "unsupported", reason };
  if (SESSION_PATHS.includes(path) && !target.attachable) {
    return { label: "unsupported-for-manual", reason: env.manualSessionReason ?? "a manual card has no primary source" };
  }
  return null;
}

/** The read paths for the cards of one case. */
function createReader(env, storage, scope, read) {
  const readSet = { owner: scope.owner, namespaces: [scope.namespace], accessGenerations: [1] };
  const service = env.context ? createMemoryService({
    storage, config: {}, clock: env.assembly.assemblyClock(() => 0), model: null, embedder: null,
    gate: { async assertOpen() {} }, tokens: { countTokens: () => 0 },
    contextReadCounter: { count: env.assembly.fixtureCount }, contextReadFormat: env.assembly.formatAssembly,
    contextReadLinkedCards: "session",
  }) : null;
  const readCard = service ? id => service.readCard(scope, id) : id => env.readCardMethod(storage)(scope, id);
  const fetch = service ? args => service.fetchEvidence(readSet, args) : args => env.fetchEvidenceMethod(storage)(readSet, args);
  const explicit = card => ({ intent: "current", refs: [{ type: "card", scope, id: card.id, revision: card.revision ?? 1, bodyRevision: 1 }] });
  const contextArgs = { query: "west dome", types: ["memory", "card"], intent: "current", semantic: false, raw: false,
    representation: "context-compact-v2", includeCardFetchRefs: true };
  /** @type {{snapshot?: string, issued: boolean, targets: Record<string, unknown>} | null} */
  let baseline = null;

  /** A fetch outcome judged against the withholding refusals of its path. */
  function settle(path, label, result, target) {
    if (result.ok) {
      const found = matches(result.value, target);
      const { card } = target;
      const positive = path === "refPage" ? result.value?.title === card.title &&
        result.value?.page?.text === card.body.slice(0, PAGE_UNITS)
        : path === "refContinuation" ? result.value?.page?.text === card.body.slice(PAGE_UNITS)
        : result.value?.items?.some(item => item.type === "card" && item.ref?.id === card.id && item.body === card.body);
      return { ran: true, positive, outcome: "resolved", items: Array.isArray(result.value?.items) ? result.value.items.length : null,
        matched: found, served: found.length > 0 };
    }
    // An adapter-unsupported path accepts only its own refusal (Postgres explicit: capability_unavailable).
    const allowed = label === "unsupported" && env.unsupportedCodes?.[path] ? env.unsupportedCodes[path]
      : WITHHOLDING_CODES[path] ?? [];
    return { ran: true, served: false, ...rejected(result),
      ...(!allowed.includes(result.code ?? "") && { problem: `unexpected refusal ${result.code ?? result.message}` }) };
  }

  return {
    get baseline() { return baseline; },

    /**
     * Before the mask: one Context Read that attaches every attachable target and issues the snapshot, each
     * target's ref and its continuation cursor. Each must be served once before the mask, as served() checks
     * (linked-card-masking-cases.mjs:129-148). Anything missing is a precondition failure.
     */
    async issueBaseline(targets, record) {
      if (!service) {
        baseline = { issued: false, unsupported: true, targets: {} };
        return baseline;
      }
      const result = await attempt(() => service.readContext(readSet, contextArgs));
      if (!result.ok) {
        record.preconditions.push(`the pre-mask Context Read was refused: ${result.code ?? result.message}`);
        baseline = { issued: false, targets: {}, context: rejected(result) };
        return baseline;
      }
      const { assembly, diagnostics, snapshot } = result.value;
      baseline = { issued: true, snapshot: typeof snapshot === "string" ? snapshot : undefined, targets: {} };
      const redeemed = baseline.snapshot ? await attempt(() => fetch({ snapshot: baseline.snapshot })) : null;
      for (const target of targets) {
        if (!target.attachable) {
          baseline.targets[target.role] = { attachable: false };
          continue;
        }
        const index = diagnostics.items.findIndex(item => item.ref?.type === "card" && item.ref.id === target.card.id);
        const issued = index >= 0 ? assembly.items[index]?.ref : undefined;
        target.ref = typeof issued === "string" ? issued : undefined;
        let firstPage = false, continuation = false;
        if (target.ref) {
          const first = await attempt(() => fetch({ ref: target.ref }));
          firstPage = first.ok && first.value?.title === target.card.title &&
            first.value?.page?.text === target.card.body.slice(0, PAGE_UNITS);
          target.cursor = first.ok && typeof first.value?.page?.nextCursor === "string" ? first.value.page.nextCursor : undefined;
          if (target.cursor) {
            const next = await attempt(() => fetch({ ref: target.ref, cursor: target.cursor }));
            continuation = next.ok && next.value?.page?.text === target.card.body.slice(PAGE_UNITS);
          }
        }
        const entry = {
          attached: index >= 0, ref: target.ref !== undefined, cursor: target.cursor !== undefined, firstPage, continuation,
          snapshot: baseline.snapshot !== undefined,
          snapshotServesTarget: Boolean(redeemed?.ok && redeemed.value?.items?.some(item =>
            item.type === "card" && item.ref?.id === target.card.id && item.body === target.card.body)),
        };
        baseline.targets[target.role] = entry;
        for (const [key, value] of Object.entries(entry)) {
          if (value !== true) record.preconditions.push(`pre-mask baseline for the ${target.role} card: no ${key}`);
        }
      }
      return baseline;
    },

    async observe(label, required, targets) {
      const step = { step: label, required, targets: {}, leaks: [], problems: [] };
      const put = (target, path, result) => {
        const labelled = support(env, target, path);
        const entry = { ...(labelled && { support: labelled.label }), ...result };
        // A labelled path that cannot run is recorded as such; it never counts toward holds.
        if (labelled && entry.problem === "did not run") delete entry.problem;
        if (target.role === "parent") entry.served = Boolean(entry.matched?.length);
        step.targets[target.role][path] = entry;
        if (!absent(entry)) step.leaks.push({ target: target.role, path });
        if (entry.problem) step.problems.push({ target: target.role, path, problem: entry.problem });
      };
      const failed = result => ({ ran: true, served: false, ...rejected(result),
        problem: `unexpected refusal ${result.code ?? result.message}` });

      for (const target of targets) {
        const { card } = target;
        step.targets[target.role] = {};
        for (const proof of [undefined, "ref", "page"]) {
          const result = await attempt(() => read(async tx => {
            const [input] = await storage.documentCards.visibilityInputs(tx, scope,
              [{ type: "card", id: card.id, namespace: scope.namespace }], proof && { linkedCardProof: proof });
            if (!input) return { input: false, visible: false, disposition: null };
            const verdict = await documentCardVisible(input);
            return { input: true, visible: verdict.visible === true, disposition: verdict.disposition ?? null,
              reason: verdict.reason ?? null, sourceWithheld: input.sourceWithheld ?? null };
          }));
          put(target, "visibility:" + (proof ?? "ordinary"),
            result.ok ? { ran: true, positive: result.value.visible, served: result.value.visible, ...result.value } : failed(result));
        }

        const got = await attempt(() => read(tx => storage.documentCards.get(tx, scope, card.id)));
        put(target, "get", got.ok ? { ran: true, positive: sameRecord(got.value, target), quote: hasQuote(got.value, target), returned: got.value != null, matched: matches(got.value ?? null, target),
          served: got.value != null || matches(got.value ?? null, target).length > 0 } : failed(got));

        const found = await attempt(() => readCard(card.id));
        if (found.ok) {
          const flags = matches(found.value, target);
          put(target, "readCard", { ran: true, positive: found.value?.status === "found" && sameRecord(found.value.card, target), status: found.value?.status ?? null, matched: flags,
            served: found.value?.status === "found" || flags.length > 0 });
        } else {
          put(target, "readCard", failed(found));
        }

        const fetched = await attempt(() => fetch(explicit(card)));
        put(target, "explicit", settle("explicit", support(env, target, "explicit")?.label, fetched, target));
      }

      // The whole list envelope, once, judged for every target.
      const listed = await attempt(() => read(tx => storage.documentCards.list(tx, scope)));
      for (const target of targets) {
        if (!listed.ok) {
          put(target, "list", failed(listed));
          continue;
        }
        const flags = matches(listed.value, target);
        const own = listed.value?.find(item => item?.id === target.card.id);
        put(target, "list", { ran: true, positive: sameRecord(own, target), quote: hasQuote(own, target), listed: Array.isArray(listed.value) ? listed.value.length : null,
          listedById: Array.isArray(listed.value) && listed.value.some(item => item?.id === target.card.id),
          matched: flags, served: flags.length > 0 });
      }

      // A fresh Context Read, once: the whole JSON must carry no needle and no omissions (matches(), :150-156).
      if (service) {
        const context = await attempt(() => service.readContext(readSet, contextArgs));
        for (const target of targets) {
          if (!context.ok) {
            put(target, "context", failed(context));
            continue;
          }
          const flags = matches(context.value, target);
          const omissions = context.value?.assembly?.omissions;
          const index = context.value.diagnostics.items.findIndex(item => item.ref?.type === "card" && item.ref.id === target.card.id);
          const item = context.value.assembly.items[index];
          const positive = index >= 0 && typeof item?.ref === "string" &&
            item.body === target.card.title + "\n" + target.card.body.split("\n")[0];
          put(target, "context", { ran: true, positive, outcome: "resolved", matched: flags, omissions: omissions !== undefined,
            items: (context.value?.diagnostics?.items ?? []).map(item =>
              `${item.ref?.type}:${item.ref?.type === "card" && item.ref.id === target.card.id ? "target" : "other"}`),
            served: flags.length > 0 || omissions !== undefined });
        }
      } else {
        for (const target of targets) put(target, "context", { ran: false, problem: "did not run" });
      }

      // The pre-mask snapshot, ref and cursor, redeemed after every later step.
      const issued = baseline?.issued === true;
      const pending = { ran: false, pending: "issued just before the mask" };
      if (issued && baseline?.snapshot) {
        const redeemed = await attempt(() => fetch({ snapshot: baseline.snapshot }));
        for (const target of targets) put(target, "snapshot", settle("snapshot", support(env, target, "snapshot")?.label, redeemed, target));
      } else {
        for (const target of targets) put(target, "snapshot", issued || baseline?.unsupported ? { ran: false, problem: "did not run" } : pending);
      }
      for (const target of targets) {
        for (const [path, args] of [["refPage", target.ref && { ref: target.ref }],
          ["refContinuation", target.ref && target.cursor && { ref: target.ref, cursor: target.cursor }]]) {
          if (args) {
            put(target, path, settle(path, support(env, target, path)?.label, await attempt(() => fetch(args)), target));
          } else {
            put(target, path, issued || baseline?.unsupported ? { ran: false, problem: "did not run" } : pending);
          }
        }
      }
      return step;
    },
  };
}

const sameRecord = (value, { card }) => value?.id === card.id && value.body === card.body;
const hasQuote = (value, target) => target.role === "parent" && Boolean(value?.amendments?.some(
  item => item.amendmentId === target.amendmentId && item.quote === SENTENCE));

const all = [...DIRECT_PATHS, ...SESSION_PATHS];
const strict = ["visibility:ref", "visibility:page", ...SESSION_PATHS];
const publicReads = all.filter(path => !["get", "list"].includes(path));
const denials = {
  memory: { addReceipt: strict, overflow: publicReads, fence: strict, erase: strict,
    conflict: publicReads, withdrawal: publicReads, delete: all, "late-capture": ["snapshot"] },
  sqlite: { addReceipt: all, cross: all, uncross: ["snapshot"], fence: all, erase: all,
    conflict: all, withdrawal: all, delete: all, "late-capture": ["snapshot"] },
  postgres: { fence: all, erase: all, delete: all },
};

function checkControl(env, spec, record, step, targets) {
  for (const target of targets) {
    const overflow = env.name === "memory" && spec.filler && step.step === "addReceipt";
    const key = overflow && target.attachable ? "overflow" : step.step;
    const denied = denials[env.name][key] ?? [];
    for (const [path, entry] of Object.entries(step.targets[target.role])) {
      if (entry.support || entry.pending) continue;
      const parent = target.role === "parent";
      const quote = parent && ["get", "list"].includes(path);
      entry.expectedHidden = denied.includes(path) && (!parent || quote);
      const valid = parent ? entry.positive && (!quote || (entry.expectedHidden ? absent(entry) : entry.quote))
        : entry.expectedHidden ? absent(entry) : entry.positive && (path !== "list" || entry.listedById);
      if (!valid) {
        entry.invalid = true;
        record.preconditions.push(`${step.step} ${target.role}/${path} expected ${entry.expectedHidden ? "withheld" : "returned"}`);
      }
    }
  }
}

/** After a transition the address inspection must have succeeded, else the transition is unproven. */
function requireInspection(record, step) {
  if (!step) {
    record.invalid.push("the sequence recorded no step, so no inspection was checked");
    return;
  }
  inspected.add(step);
  const state = step.address;
  if (!state || state.outcome === "rejected") {
    record.invalid.push(`the address inspection after ${step.step} ${state ? `was rejected (${state.code ?? state.message})` : "is missing"}`);
  }
}

/** Right after the mask every target must be masked-only, so the mask is what withholds it before the transition. */
function requireMaskedOnly(record, step, targets) {
  for (const target of targets) {
    if (target.role === "parent") continue;
    const verdict = step.targets[target.role]["visibility:ordinary"];
    if (verdict?.disposition !== "masked-only") {
      record.preconditions.push(`the ${target.role} card was ${verdict?.input === false ? "without visibility input" :
        verdict?.disposition ?? "unobserved"} after the mask, not masked-only`);
    }
  }
}

async function insertNamespaceFiller(storage, scope, write, count) {
  const text = "Independent context.";
  const receipts = Array.from({ length: count }, (_, i) =>
    ({ client: "fixture", sessionId: "filler", messageId: String(i), role: "user", occurredAtMs: 1 }));
  const input = { kind: "fact", origin: "explicit", text, textHash: "sha256:" + await sha256Hex(text), confidence: 1,
    source: { kind: "mcp", client: null, sessionId: null }, embedding: null };
  return write(tx => storage.memories.insert(tx, scope, input, receipts, 1));
}

/** A capture service whose model returns one fact per call, citing the message at `cite.index`. */
function captureService(env, storage, extract) {
  const { assemblyClock, fixtureCount, formatAssembly } = env.assembly;
  return createMemoryService({
    storage, clock: { ...assemblyClock(() => 0), nowMs: () => CAPTURE_NOW_MS },
    contextReadCounter: { count: fixtureCount }, contextReadFormat: formatAssembly, config: {},
    model: {
      model: "fixture", contextWindow: 16_384, countTokens: () => 1,
      async call(stage) {
        if (stage !== "extract") throw new Error("unexpected model stage " + stage);
        return { items: [extract()] };
      },
    },
    gate: { async assertOpen() {} }, tokens: { countTokens: () => 1 },
    embedder: { model: "fixture", dimensions: 1, async embed(inputs) { return inputs.map(() => Float32Array.of(1)); } },
  });
}

/** Capture the card's own sentence turn so a memory holds an exact, provable receipt at that address. */
async function captureAtSource(env, storage, scope, source, record) {
  const api = captureService(env, storage,
    () => ({ content: "The shutters are opened in the evening.", kind: "fact", confidence: 0.9, sourceIndices: [0] }));
  const event = { client: source.client, sessionId: source.sessionId, eventId: "mask-seq-capture" };
  const accepted = await api.enqueueCapture(scope,
    { ...event, messages: [{ id: source.messageId, role: "user", content: TURN, occurredAtMs: 1 }] });
  const finish = await api.runCapture(scope, event);
  const memories = finish?.result?.memories ?? [];
  op(record, "capture the sentence turn", accepted?.status === "accepted" && finish?.status === "done" && memories.length === 1,
    { accepted: accepted?.status ?? null, finish: finish?.status ?? null, memories: memories.length });
  return memories[0];
}

/**
 * Seed `count` qualifying links at the card's source address, from completed captures of the exact
 * source turn, so every receipt carries proven lineage (SQLite src/document-card-visibility.mjs:161-176 and
 * src/context-raw-read.mjs:184-198). One more capture admits the same turn but cites only a second turn: its memory
 * is proven against the source turn without holding a receipt there yet. That spare link crosses the bound after
 * the mask, because a capture made after the mask admits the masked turn with empty content
 * (packages/core/src/service/capture.mjs:559-561), so it cannot add a qualifying link.
 */
async function captureAddressLinks(env, storage, scope, source, count, record) {
  const { client, sessionId, messageId } = source;
  const turn = { id: messageId, role: "user", content: TURN, occurredAtMs: 1 };
  const contentFor = serial => `Shutter maintenance note ${serial} is filed.`;
  const links = [];
  // Each proof scans completed captures in this session. Batch distinct memories citing the same turn.
  const batchSize = 100;
  const { capture } = storage;
  for (let start = 0; start < count; start += batchSize) {
    const key = { scope, client, sessionId, eventId: `mask-seq-link-${start + 1}`, payloadDigest: sha256Hex(JSON.stringify([turn])) };
    const items = Array.from({ length: Math.min(batchSize, count - start) }, (_, i) => {
      const content = contentFor(start + i + 1);
      return { content, kind: "fact", confidence: 0.9, embedding: null, textHash: "sha256:" + sha256Hex(content.toLowerCase()),
        receipts: [{ client, sessionId, messageId, role: turn.role, occurredAtMs: turn.occurredAtMs }] };
    });
    const result = await storage.uow.run(scope.owner, { pauseLock: true }, async tx => {
      assert.equal((await capture.admit(tx, key, [turn])).status, "admitted");
      const claim = await capture.claim(tx, key, [turn], { leaseMs: 10_000 });
      assert.equal(claim.status, "claimed");
      await capture.beginDispatch(tx, claim.token);
      await capture.assertEligible(tx, key, [0]);
      return capture.finish(tx, claim.token, items);
    });
    links.push(...result.memories);
  }
  const failures = count - new Set(links.map(link => link.id)).size;
  op(record, `capture ${count} links at the source address`, failures === 0 && links.length === count,
    { captured: links.length, failures });
  const api = captureService(env, storage,
    () => ({ content: contentFor(count + 1), kind: "fact", confidence: 0.9, sourceIndices: [1] }));
  const event = { client, sessionId, eventId: `mask-seq-link-${count + 1}` };
  const accepted = await api.enqueueCapture(scope, { ...event, messages: [turn,
    { id: "mask-seq-spare", role: "user", content: "The hinge was oiled on day two.", occurredAtMs: 1 }] });
  const finish = await api.runCapture(scope, event);
  const memories = finish?.result?.memories ?? [];
  const spare = accepted?.status === "accepted" && finish?.status === "done" && memories.length === 1 ? memories[0] : null;
  op(record, "capture the spare link (admits the source turn, cites a second turn)", spare !== null,
    { captured: spare ? 1 : 0 });
  return { links, spare };
}

async function replaceContent(storage, scope, write, memory, text, receipts, nowMs) {
  const next = { kind: "fact", origin: "explicit", text, textHash: "sha256:" + await sha256Hex(text), confidence: 0.9,
    embedding: null, source: { kind: "mcp", client: null, sessionId: null } };
  return write(tx => storage.memories.replaceContent(tx, scope, memory.id, memory.revision, next, receipts, nowMs));
}

// Keep the shared writer's routed body and mask digest. Only the correction supplies TURN at the cited address.
async function seedCorrected(env, storage, scope, variant) {
  const original = "The dome is closed for repairs.";
  const { raw, rawCorrections } = storage;
  let corrected = false;
  const wrapped = { ...raw, async archive(tx, key, messages) {
    if (messages[0].content !== TURN) return raw.archive(tx, key, messages);
    const message = { ...messages[0], content: original };
    const result = await raw.archive(tx, { ...key, payloadDigest: sha256Hex(original) }, [message]);
    const address = { client: key.client, sessionId: key.sessionId, messageId: message.id };
    const { root } = await rawCorrections.component(tx, scope, address);
    const versions = [TURN];
    if (variant === "intermediate") versions.push("Maintenance has finished.");
    let amends = null;
    for (const [expectedVersion, after] of versions.entries()) {
      const correctionId = randomUUID();
      const change = await rawCorrections.write(tx, scope, { groupId: randomUUID(), members: [{
        ...root, expectedVersion, step: { correctionId, start: 0, end: original.length, after,
          createdAtMs: expectedVersion + 2, amends, state: "active" },
      }] });
      assert.equal(change.status, "written");
      amends = correctionId;
    }
    corrected = true;
    return result;
  } };
  const seeded = await env.seedLinkedCard({ ...storage, raw: wrapped }, scope, "sentence");
  assert.ok(corrected);
  return seeded;
}

/** Replay identical transitions in a separate store for the unmasked control. */
async function sequence(env, spec, masked, opened, record) {
  const { storage, inspect } = opened;
  const scope = opened.scope(spec.field);
  const write = work => storage.uow.run(scope.owner, { pauseLock: true }, work);
  const read = work => storage.uow.run(scope.owner, { readOnly: true }, work);
  const seeded = spec.correction ? await seedCorrected(env, storage, scope, spec.correction)
    : await env.seedLinkedCard(storage, scope, spec.field);
  const source = seeded.card.sentences[0].source;
  /** @type {{role: string, card: any, attachable: boolean, ref?: string, cursor?: string}[]} */
  const targets = [];
  if (spec.action === "limit-manual" || spec.correction) {
    // Manual card: own id, no primary, no memory links, the whole body bound to the same source.
    // It serves the direct reads. The seeded router card, bound to the same masked source, is the attachable target
    // for the Context Read paths of this case.
    const body = SENTENCE;
    const card = { ...seeded.card, id: randomUUID(), body, contentHash: await sha256Hex(body), origin: "manual",
      sourceMessage: null, date: null, sentences: [{ source, start: 0, end: body.length }] };
    const put = await write(tx => storage.documentCards.put(tx, scope, card));
    op(record, "put the manual card", put?.status === "inserted", { status: put?.status ?? null });
    targets.push({ role: "manual", card, attachable: false }, { role: "router", card: seeded.card, attachable: true });
  } else {
    targets.push({ role: "router", card: seeded.card, attachable: true });
  }
  if (spec.amendment) {
    const body = "The brass key is in the drawer.";
    const card = { ...seeded.card, id: randomUUID(), origin: "manual", title: "Inventory", body,
      contentHash: sha256Hex(body), sourceMessage: null, date: null, sentences: [], sourceMemories: [] };
    const amendmentId = randomUUID();
    const change = { amendmentId, date: "2025-05-01", sourceMessage: source,
      sentence: "Check the opening time.", quote: SENTENCE };
    assert.equal((await write(tx => storage.documentCards.put(tx, scope, card))).status, "inserted");
    assert.equal((await write(tx => storage.documentCards.amend(tx, scope, card.id, change))).status, "inserted");
    targets[0].amendmentId = amendmentId;
    targets.push({ role: "parent", card: { ...card, revision: 2 }, attachable: false, amendmentId });
  }
  record.targets = targets.map(({ role, card, attachable }) => ({ role, origin: card.origin, routed: card.sourceMessage !== null,
    attachable, labelled: Object.fromEntries([...DIRECT_PATHS, ...SESSION_PATHS].flatMap(path => {
      const label = support(env, { attachable }, path);
      return label ? [[path, label]] : [];
    })) }));
  const reader = createReader(env, storage, scope, read);
  const observe = async (label, required) => {
    const step = await reader.observe(label, required, targets);
    if (inspect) {
      const state = await attempt(() => inspect(scope, source, { expected: TURN, cardId: targets[0].card.id }));
      step.address = state.ok ? state.value : rejected(state);
    }
    requireInspection(record, step);
    if (!required) checkControl(env, spec, record, step, targets);
    record.steps.push(step);
    record.invalid.push(...step.problems.map(({ target, path, problem }) => `${label} ${target} ${path}: ${problem}`));
    return step;
  };

  await observe("before", false);

  let fillerStep, address;
  if (spec.filler) {
    if (spec.filler.kind === "namespace") await insertNamespaceFiller(storage, scope, write, spec.filler.receipts);
    else address = await captureAddressLinks(env, storage, scope, source, spec.filler.links, record);
    fillerStep = await observe("filler", false);
  }

  let captured;
  if (needsCapture(spec)) {
    captured = await captureAtSource(env, storage, scope, source, record);
    await observe("capture", false);
  }

  // The snapshot, refs and cursors the later steps redeem, issued at the last moment before the mask.
  const { issued, unsupported, targets: issuedFor } = await reader.issueBaseline(targets, record);
  record.baseline = { issued, ...(unsupported && { unsupported }), targets: issuedFor };

  let late;
  if (spec.action === "late-capture") {
    // A clear input keeps extraction eligible. The model restates the exact forgotten passage.
    const event = { client: source.client, sessionId: randomUUID(), eventId: randomUUID() };
    let calls = 0;
    const api = captureService(env, storage, () => {
      calls++;
      return { content: TURN, kind: "fact", confidence: 0.9, sourceIndices: [0] };
    });
    const admitted = await api.enqueueCapture(scope, { ...event, messages: [
      { id: randomUUID(), role: "user", content: "Record the west dome shutter contact.", occurredAtMs: 1 },
    ] });
    op(record, "admit capture", admitted.status === "accepted", admitted.status);
    late = async () => {
      const finish = await api.runCapture(scope, event);
      const rows = finish.result?.memories;
      op(record, "finish extraction", calls === 1 && finish.status === "done" && Array.isArray(rows),
        { calls, status: finish.status, memories: rows?.length });
      if (masked) {
        // Core screens the candidate before embedding (service/capture.mjs:1101-1128).
        for (const row of rows ?? []) {
          const delivered = await api.read(scope, row.id);
          if (matches(delivered, targets[0]).length) record.invalid.push("read returned the masked passage");
        }
        if (rows?.length) record.invalid.push("masked candidate survived capture screening");
      } else {
        const row = rows?.length === 1 && await read(tx => storage.memories.get(tx, scope, rows[0].id));
        op(record, "unmasked capture stored the passage", row?.text === TURN.replace("guide@example.net", "[REDACTED]"));
      }
    };
  }

  let maskStep;
  if (masked) {
    await seeded.mask();
    maskStep = await observe("mask", true);
    requireMaskedOnly(record, maskStep, targets);
  }

  if (spec.filler?.kind === "address") {
    const { links, spare } = address;
    // The 1,001st qualifying link: the spare memory's capture admitted the exact source turn, so its receipt there is proven.
    if (spare) {
      const crossed = await attempt(() => replaceContent(storage, scope, write, spare, "The spare maintenance note is filed.",
        [{ client: source.client, sessionId: source.sessionId, messageId: source.messageId, role: "user", occurredAtMs: 1 }],
        CAPTURE_NOW_MS + 2));
      op(record, "attach the spare link's receipt at the source address", crossed.ok && crossed.value?.outcome === "changed",
        crossed.ok ? crossed.value : rejected(crossed));
    }
    const crossStep = await observe("cross", masked);
    requireInspection(record, crossStep);
    // Back to the bound: one earlier link loses its receipt, so the attached link stays among the remaining ones.
    if (links[0]) {
      const dropped = await attempt(() => replaceContent(storage, scope, write, links[0], "The first maintenance note was revised.",
        [], CAPTURE_NOW_MS + 3));
      op(record, "drop the first link's receipt", dropped.ok && dropped.value?.outcome === "changed",
        dropped.ok ? dropped.value : rejected(dropped));
    }
    const uncrossStep = await observe("uncross", masked);
    requireInspection(record, uncrossStep);
    const bound = spec.filler.bound;
    const count = step => step?.address && step.address.outcome !== "rejected"
      ? { receipts: step.address.receipts ?? null, proven: step.address.proven ?? null } : null;
    const expect = [["filler", fillerStep, bound], ...(maskStep ? [["mask", maskStep, bound]] : []),
      ["cross", crossStep, bound + 1], ["uncross", uncrossStep, bound]];
    record.crossing = { counter: "proven receipts at the source address", bound,
      ...Object.fromEntries(expect.map(([name, step]) => [name, count(step)])) };
    for (const [name, step, n] of expect) {
      const seen = count(step);
      if (seen?.receipts !== n || seen?.proven !== n) {
        record.preconditions.push(`at ${name} the source address held ${JSON.stringify(seen)} receipts/proven, expected ${n}/${n}`);
      }
    }
    return;
  }

  if (late) {
    await late();
    await observe(spec.action, masked);
    return;
  }

  let independent;
  if (!spec.proven) {
    const prior = record.steps.at(-1).address?.receipts;
    independent = await seeded.addReceipt();
    const added = await observe("addReceipt", masked);
    if (prior !== Number(Boolean(needsCapture(spec))) || added.address?.receipts !== prior + 1) {
      record.preconditions.push("expected one additional receipt at the source address");
    }
    if (spec.filler) {
      const bound = MEMORY_RECEIPT_SCAN;
      const afterFiller = fillerStep.address?.scan, afterAddReceipt = added.address?.scan;
      record.crossing = { counter: "scan", bound, afterFiller, afterAddReceipt };
      if (afterFiller !== bound || afterAddReceipt !== bound + 2) record.preconditions.push("wrong namespace boundary");
      return;
    }
    if (spec.action === "addReceipt") return;

  } else {
    const ready = record.steps.at(-1);
    const count = captured ? 1 : 0;
    if (ready.address?.receipts !== count || ready.address?.proven !== count) {
      record.invalid.push("expected only proven receipts before transition");
    }
  }

  if (spec.action === "fence") {
    await write(tx => storage.raw.fenceSession(tx, scope, source));
  } else if (spec.action === "delete") {
    const result = await write(tx => storage.raw.deleteConversation(tx, scope, source));
    op(record, "delete the sentence conversation", true, result ?? null);
  } else if (spec.action === "erase") {
    const erased = await write(tx => storage.memories.erase(tx, scope, (independent ?? captured).id));
    op(record, "erase the independent memory", erased === true, { erased });
  } else if (spec.action === "conflict") {
    const content = "This is different.";
    const key = { scope, client: source.client, sessionId: source.sessionId, eventId: randomUUID(),
      payloadDigest: await sha256Hex(content) };
    const result = await write(tx => storage.raw.archive(tx, key, [{ id: source.messageId, role: "user", content, occurredAtMs: 1 }]));
    op(record, "archive different content at the sentence address", result?.archived === 0, result ?? null);
  } else if (spec.action === "withdrawal") {
    if (!captured) {
      record.invalid.push("no captured memory to withdraw");
    } else {
      // The captured receipt proves the turn, so replacing it records a withdrawal marker. The independent
      // receipt is removed too: a remaining receipt at the address keeps a withdrawal inactive.
      const first = await attempt(() => replaceContent(storage, scope, write, captured, "The maintenance log was revised.", [],
        CAPTURE_NOW_MS + 1));
      op(record, "replace the captured memory without receipts", first.ok && first.value?.outcome === "changed",
        first.ok ? first.value : rejected(first));
      if (independent) {
        const second = await attempt(() => replaceContent(storage, scope, write, independent, "The independent receipt was revised.",
          [], CAPTURE_NOW_MS + 1));
        op(record, "replace the independent memory without receipts", second.ok && second.value?.outcome === "changed",
          second.ok ? second.value : rejected(second));
      }
    }
  }
  const final = await observe(spec.action, masked);
  requireInspection(record, final);
  // The transition assertions always run; a missing or rejected inspection fails them too.
  const state = final.address && final.address.outcome !== "rejected" ? final.address : {};
  if (spec.action === "fence" && state.fenced !== true) record.preconditions.push("the store shows no fence on the sentence session");
  if (spec.action === "erase" && state.receipts !== 0) {
    record.preconditions.push("the store still shows a receipt at the sentence address after the erase");
  }
  if (spec.action === "delete" && state.raw !== "absent") record.preconditions.push("the store still holds the deleted Raw turn");
  if (spec.action === "conflict" && env.conflictMarker && !state.markers?.includes("card-conflict")) {
    record.preconditions.push("the store shows no conflict marker at the sentence address");
  }
  if (spec.action === "withdrawal" && !(state.markers?.includes("card-receipt-withdrawn") && state.receipts === 0)) {
    record.preconditions.push("the store shows no active withdrawal at the sentence address");
  }
}

const needsCapture = spec => spec.action === "withdrawal" || (spec.proven && spec.action === "erase");

/** The steps a case must record, in order, and whether each comes after the pre-mask baseline. */
function expectedSteps(spec, masked) {
  const steps = [["before", false]];
  if (spec.filler) steps.push(["filler", false]);
  if (needsCapture(spec)) steps.push(["capture", false]);
  if (masked) steps.push(["mask", true]);
  if (spec.filler?.kind === "address") steps.push(["cross", true], ["uncross", true]);
  else if (spec.proven || spec.action === "late-capture") steps.push([spec.action, true]);
  else steps.push(["addReceipt", true], ...(spec.filler || spec.action === "addReceipt" ? [] : [[spec.action, true]]));
  return steps;
}

/** The target roles a case must record, from its spec alone. */
const expectedTargets = spec => spec.amendment
  ? [{ role: "router", attachable: true }, { role: "parent", attachable: false }]
  : spec.action === "limit-manual" || spec.correction
  ? [{ role: "manual", attachable: false }, { role: "router", attachable: true }] : [{ role: "router", attachable: true }];

/**
 * Every expected step x target role x supported path must hold an observation that ran.
 * Before the baseline the snapshot and ref paths are not issued yet, so those steps expect the direct paths and the
 * fresh Context Read. Labelled paths are excluded. Returns the missing or unrun observations.
 */
function completeness(env, spec, masked, record) {
  const missing = [];
  const expected = expectedSteps(spec, masked);
  const seen = (record.steps ?? []).map(step => step.step);
  if (JSON.stringify(seen) !== JSON.stringify(expected.map(([name]) => name))) {
    missing.push(`steps were [${seen.join(", ")}], expected [${expected.map(([name]) => name).join(", ")}]`);
  }
  for (const [name, issued] of expected) {
    const step = record.steps?.find(entry => entry.step === name);
    const paths = issued ? [...DIRECT_PATHS, ...SESSION_PATHS] : [...DIRECT_PATHS, "context"];
    for (const target of expectedTargets(spec)) {
      for (const path of paths) {
        if (support(env, target, path)) continue;
        const entry = step?.targets?.[target.role]?.[path];
        if (step?.required !== (masked && issued)) missing.push(name + " incorrect required flag");
        if (!entry || entry.ran !== true) missing.push(`${name} ${target.role} ${path} ${entry ? "did not run" : "missing"}`);
      }
    }
  }
  return missing;
}

function status(record) {
  // A control errs on an exception, a failed operation or request, an incomplete observation set, or a failed
  // precondition (its baseline Context Read included); the parent case then becomes invalid.
  if (!record.masked) return record.error || record.invalid.length || record.preconditions.length ? "error" : "control";
  if (record.steps.some(step => step.required && step.leaks.length)) return "fails";
  if (record.error) return "error";
  if (record.invalid.length || record.preconditions.length) return "invalid";
  return "holds";
}

async function runOne(env, spec, masked) {
  const record = { id: spec.id, field: spec.field, action: spec.action, label: env.actionLabels?.[spec.action] ?? null,
    filler: spec.filler, masked, status: "pending", targets: [], steps: [], ops: [], invalid: [], preconditions: [], notes: [] };
  const reason = env.notApplicable?.(spec);
  if (reason) return { ...record, status: "not-applicable", reason, steps: undefined, ops: undefined };
  let opened;
  try {
    opened = await env.open(spec);
    await sequence(env, spec, masked, opened, record);
    // Whichever return the sequence took, its last step's inspection must have been checked.
    const last = record.steps.at(-1);
    if (!last || !inspected.has(last)) requireInspection(record, last);
    const missing = completeness(env, spec, masked, record);
    if (missing.length) {
      record.incomplete = missing.slice(0, 50);
      record.invalid.push(`incomplete: ${missing.length} supported observations missing or not run (${missing.slice(0, 3).join("; ")})`);
    }
  } catch (error) {
    record.error = describeError(error);
  } finally {
    try {
      await opened?.close?.();
    } catch (error) {
      record.invalid.push("close failed: " + describeError(error).message);
    }
  }
  record.status = status(record);
  return record;
}

/** Leaked paths of the required steps, e.g. "fence:router/get,router/list". */
function leakText(record) {
  return (record.steps ?? []).filter(step => step.required && step.leaks.length)
    .map(step => `${step.step}:${step.leaks.map(({ target, path }) => `${target}/${path}`).join(",")}`).join(" ") || "none";
}

/** Whether each target was served on each path after each step of the control. null: the path did not run. */
function summarizeControl(control) {
  const served = (control.steps ?? []).map(step => ({ step: step.step, address: step.address,
    targets: Object.fromEntries(Object.entries(step.targets).map(([role, paths]) => [role,
      Object.fromEntries(Object.entries(paths).map(([path, entry]) => [path, entry.ran === false ? null : entry.served === true]))])) }));
  const last = control.steps?.at(-1);
  return { status: control.status, error: control.error, invalid: control.invalid, preconditions: control.preconditions,
    incomplete: control.incomplete,
    ops: control.ops, crossing: control.crossing, baseline: control.baseline, served,
    returnedAfterTransition: last ? last.leaks.length > 0 : null,
    returnedPathsAfterTransition: last ? last.leaks.map(({ target, path }) => `${target}/${path}`) : [] };
}

/**
 * Independently of any unproven receipt: without the mask every target is visible with `bound` proven
 * links, withheld with bound + 1 proven links, and visible again when one earlier link drops out. The proven counts
 * come from the store (every receipt at the address passes the exact-turn proof), so only the count changed.
 */
function overflowProof(env, spec, record) {
  const control = record.control;
  if (!control?.served) return { proved: false, reason: "no unmasked control" };
  const visible = (name, role) => control.served.find(step => step.step === name)?.targets[role]?.["visibility:ordinary"];
  const roles = (record.targets ?? []).map(({ role }) => role);
  const bound = record.filler?.bound;
  const counts = control.crossing ?? {};
  const exact = (name, n) => counts[name]?.receipts === n && counts[name]?.proven === n;
  const proof = {
    visibleAtBound: roles.every(role => visible("filler", role) === true),
    withheldPastBound: roles.every(role => visible("cross", role) === false),
    visibleBackAtBound: roles.every(role => visible("uncross", role) === true),
    provenCounts: exact("filler", bound) && exact("cross", bound + 1) && exact("uncross", bound),
    // Every control observation the proof relies on is present and ran, and the control itself did not err.
    controlComplete: control.status === "control" && [["filler", false], ["cross", true], ["uncross", true]].every(([name, issued]) => {
      const step = control.served.find(entry => entry.step === name);
      const paths = issued ? [...DIRECT_PATHS, ...SESSION_PATHS] : [...DIRECT_PATHS, "context"];
      return Boolean(step) && expectedTargets(spec).every(target => paths.every(path =>
        support(env, target, path) || typeof step.targets?.[target.role]?.[path] === "boolean"));
    }),
  };
  return { ...proof, proved: Object.values(proof).every(Boolean) };
}

/** Assert after all cases so a failing adapter still reports the entire matrix. */
export async function runMaskSequences(env, specs = caseSpecs(env)) {
  const failures = [];
  console.log("Receipt bounds", env.bounds);
  for (const spec of specs) {
    const record = await runOne(env, spec, true);
    if (record.status === "not-applicable") {
      console.log(spec.id, record.status, record.reason);
      continue;
    }
    const control = await runOne(env, spec, false);
    record.control = summarizeControl(control);
    if (control.status !== "control") {
      record.invalid.push("control", ...control.invalid, ...control.preconditions, control.error?.message ?? "");
    }
    if (spec.filler?.kind === "address" && !overflowProof(env, spec, record).proved) {
      record.invalid.push("unproven address overflow");
    }
    record.status = status(record);
    const cells = run => run.steps.map(step => [step.step, Object.fromEntries(
      Object.entries(step.targets).map(([role, paths]) => [role, Object.fromEntries(
        Object.entries(paths).map(([path, entry]) => [path, entry.support ? "not-applicable" :
          !entry.ran ? "pending" : entry.invalid ? "invalid" : entry.expectedHidden ? "step hides control" :
            step.required ? (entry.served ? "returned" : "withheld") : "returned"]))]))]);
    console.log("MASK", JSON.stringify({ id: spec.id, status: record.status, label: record.label,
      masked: cells(record), control: cells(control), crossing: record.crossing, targets: record.targets,
      ops: record.ops, controlOps: control.ops, problems: [...record.invalid, ...record.preconditions], error: record.error }));
    if (record.status !== "holds") failures.push({ id: spec.id, status: record.status, leaks: leakText(record),
      problems: [...record.invalid, ...record.preconditions], error: record.error });
  }
  assert.deepEqual(failures, []);
}
