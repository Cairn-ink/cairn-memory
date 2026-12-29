# Compatibility protocol v0.3.0

### Local core forgotten-text read

| Method | Input | Success value |
| --- | --- | --- |
| `core.isSuppressed` | `{ namespace, content }` | `{ suppressed: boolean }` |

`openMemoryCore` exposes this synchronous read in the usual `{ ok, value }`
envelope. The read answers whether admit would refuse this exact text as
`memory_suppressed`, extended to raw inputs beyond admit's raw-length guard.
The raw ceilings are 1,000,000 UTF-16 units for the read and 20,000 for admit.
One shared normalization/fingerprint path applies NFKC, existing secret
redaction, collapsed and trimmed whitespace, then lowercases with JavaScript
`toLowerCase()`; no full Unicode case folding (e.g. ß/SS, σ/ς don't match),
the same as admit.

Every string within the read's raw guard gets `{ suppressed: boolean }` when
scope and storage checks succeed. Empty after normalization, redaction-only,
NUL-containing, and over 4,000 normalized units return `suppressed: false`:
none can equal stored Memory text. Non-string content, missing or extra fields,
over 1,000,000 raw units, or an invalid namespace return `invalid_input`.
Namespace refusals stay identical to admit's.

Known limits: exact-text match after admit's normalization, so trivially
modified text (an added character, embedded text) is not matched. Fingerprints
written under an older normalization match only if today's normalization yields
the same text, the same as for admit. The equivalence domain is admit's eligible
inputs: the read says `suppressed` iff admit refuses `memory_suppressed`.
Outside admit's raw guard the read answers more. Admit's receipts-first ordering
is the safe direction: whenever the read says `true`, admit refuses, possibly
with an earlier admission-only code. This read does not validate kind, receipts,
timestamps, conflict hints, qualification, or procedural metadata. Write-only
lock and query-only failures can also prevent admission independently.

Installed content-safety facts hiding a matching live Memory count as suppressed.
The read uses a deferred transaction, creates no claims, events or recall units,
and can answer while another connection holds a reserved write lock. Its early
scope check is deferred into the snapshot, and the outer facade checks again at
delivery. It does not reserve a later admission: the host must still handle
admit's refusal if suppression changes between calls.

| Non-ok code | Meaning |
| --- | --- |
| `invalid_input` | Unanswerable: the host must not save. |
| `memory_not_found` | Erased owner or namespace. |
| `store_closed` | Closed connection. |
| `storage_busy` | Storage contention; retry once. |
| `unsupported_database` | Failed layout attestation. |
| `evidence_unavailable` | On an installed safety layout, another connection records a forget or erase fact for the owner between the read's COMMIT and final delivery check. Transient race; retry once. |
| `storage_error` | Other storage failure. |

Any non-ok result means unanswerable, so don't save; retry once for
`evidence_unavailable`/`storage_busy`. The global `retryable` mapping is unchanged;
`evidence_unavailable` still carries `retryable: false`. Errors contain codes and
retryability only.

The host binds `namespace` to the authenticated owner and project, exactly as
for admit; a role context adds no grant check. Forgotten text in another
namespace does not affect the answer. This is a trusted-host boundary: a probe
leaves no trace, unlike a refused admit. Hosts that expose the read beyond the
authenticated owner should rate-limit it.

The uninstalled [internal Raw producer foundation](raw-local-journal.md#internal-producer-foundation-p4a)
has a separate v2 preparation/acknowledgement contract and transient-plaintext
threat model. It does not widen installed v1 or add a hosted route.

### Explicit local submitted-note/Card boundary

The separately selected `retained-receipts-v1` Card drafting input resolves
existing exact current Memory revisions and their complete bounded retained
receipt set. It creates metadata-only required interpretation dependencies;
it does not duplicate Memory text or receipt excerpts into a source archive.
Receipt refs contain private Memory/receipt identifiers, bound Memory revision
and a store/scope/purpose/content-bound HMAC. They are sensitive provenance, not
anonymized records, authenticated speaker identity, adoption or truth. Their
coverage is `excerpt-only` with conversation coverage unknown; full Raw requests
still refuse. The existing trusted exact-scope host grant covers each operation.

Schema 21 invalidates interpretation-dependent Cards on every Memory revision
inside the same SQLite transaction, even for feature-off or legacy writers.
Conservative filing-only invalidation does not claim meaning changed. Cancelling
a draft purges all source dependency rows and text; confirmed authored bodies
remain in canonical storage, but correction or forgetting of a contributor
withholds the Card from inspection and current and history reads.
Effects/operation receipts contain no copied Memory/receipt text. No default
capture, provider, publication, hosted encryption or full-Raw gate changes.

The opt-in [local private Card preview](private-cards-local.md) adds
explicitly submitted bounded notes and private authored Cards to the existing
SQLite runtime. Default construction and existing capture/Memory DTOs do not
change. The integrated opt-in also exposes bounded common current/history reads,
typed Memory/Card navigation and installed local MCP access. It is not full Raw,
chat capture/backfill, publication, hosted encryption or production authorization.
Full Raw gates remain
separate. The trusted host chooses `local-plain-v1` and disclosed one-off
`submitted-note-v1`; unsupported storage configurations refuse.

New note/title/body fields preserve formatting after existing best-effort
redaction. They are sensitive plaintext under local filesystem protection, not
anonymized or authenticated truth. The host passes an opaque authority outside
serialized inputs and verifies independently obtained exact user intent,
payload/scope/revision/action class and revocable access generation. A model
boolean, role, namespace or JSON grant cannot supply authority. Core uses keyed
source/action identities; no plaintext body enters operation/effect metadata.

Note deletion purges active logical source rows and bound drafts. Confirmed
authored bodies remain in canonical storage with original ref metadata, but the
Card is withheld from inspection and current and history reads. This does not
promise physical WAL, free-page or backup erasure. The versioned same-owner source-byte cap counts
retained redacted note bytes, not all database/body/metadata/backup bytes; no
existing Raw counter is changed and Raw is unimplemented in this slice.

### Local evidence, organization and terminal authority

The [integrated local preview](private-engine-v1-local.md) uses the same canonical
source/Memory/Card runtime. Common reads require opaque exact-namespace read
authority; current Cards require both eligible canonical support and an explicit
current applicability review bound to that exact Card revision. A changed Card
revision clears the effective review through revision mismatch. History can
inspect confirmed Cards only while every contributor remains intact; forgotten,
corrected, deleted or excluded contributors withhold the Card, and
history cannot recover purged source text or old bodies.
Literal scan budgets and partial coverage are not semantic recall or a hard
whole-call I/O/deadline guarantee. Signed snapshots bind store, scope, refs,
source/content fences and generations without persisting private bodies in core
operation/effect metadata.

Schema 22 adds review metadata and schema 23 adds typed Card topics, exact
revision bindings and mapping metadata. Memory navigation keeps the existing
authoritative index; Card IDs never enter old Memory DTOs. Source-bound labels
and stale memberships are hidden when their support changes. Filing preserves
Card authorship/applicability; mappings are explicit navigation, not independent
corroboration, permission or truth. Default literal selection does not expand
through mappings. These metadata and labels remain sensitive local data.

The opt-in MCP process fixes its namespace at startup and grants only bounded
read, draft and organization operations. A serialized token, role or confirmation
flag cannot issue explicit-user authority. MCP confirmation refuses
`approval_required`; a separate local POSIX `review-card` command displays the
escaped exact payload/scope/revision and optional applicability choice on its
controlling TTY, then requires the exact typed phrase and canonical revalidation.
Piped answers, environment approval and `--yes` are unsupported. Mapping review
remains a separately trusted host API. Local terminal approval does not
authenticate a remote ChatGPT user or protect against arbitrary local execution.
No hosted HTTP schema, default capture, provider or authentication surface is
widened. Product UI/authority/publication integrate this core rather than owning
a second Card engine.

### Private mixed-source-pair metadata boundary

The evaluation-only `cairn-mem0-source-pair-case-v1` capability and durable
one-shot claim live beside an existing bound-v2 experiment ledger. They contain
the ledger/policy/parent, an authentic rowid-aware history checkpoint, opaque
question and scope identifiers, fixed schedule, finite caps, declared artifact
and protocol hashes, and the complete controlled text-wire profile. Hashes and
identifiers are sensitive local metadata, not anonymized source or proof of an
installed runtime. They contain no source/question/answer text, API key, raw
provider body or exception. The process-local case/quota reports retain only
bounded ordinals, arm/phase, counts and closed outcome reasons; they are not
hosted telemetry or a public core/plugin/MCP field. A revocation signal fences
late in-process requests but is not evidence that a native child exited.

The separate contained native gateway keeps source text in one fresh private
case store and sends only W-validated Mem0 chat/embedding bodies through the
active X scope. Its artifact and configuration SHA-256 values are private
local identity metadata, not signatures, public protocol fields, or proof of
an immutable host. The normalized native result has only ordered bounded
`{id,memory,score,attributedTo}` entries and a verified count of native-returned
ADD records; it does not infer source provenance, timestamps, missing facts,
or a quality score. Synthetic fake-provider tests do not authorize paid work.

The opt-in [private mixed result journal](mixed-result-journal.md) adds local
0700/0600 retention of the existing validated generation/scoring outputs:
questions, actual answers, opaque IDs/hashes, receipt coordinates, finite
diagnostics and judgments. These are personal-data-bearing private evidence,
not redacted telemetry or guaranteed secret-free model content. The writer
receives no API key option, headers, raw provider body, arbitrary exception,
corpus history or evaluator/reference payload. Local backups and same-UID
tampering remain operator responsibilities; hash links are not signatures.
Durable terminal records follow scope/transport settlement and precede the next
arm. An entered or unobserved arm is unknown, never incorrect or completed.
Partial inspection cannot mint whole-phase success, replace scorer/X validation,
settle accounting, execute, resume, retry or grant spending authority. This
evaluation-only journal versions its own format without changing core, MOC,
plugin/MCP/HTTP, report, prompt, model or default-policy schemas.

The private mixed generation report may retain a failed Cairn arm's first
noncompleted, arm-disqualifying ingestion batch index and fixed outcome counts.
A duplicate can precede another ingested batch; this field does not claim the
capture loop stopped there. A plan mismatch is reported separately from a
capture outcome. Capture errors pass through the
existing finite ingestion-code projector, and up to 64 core/model adapter
diagnostic events retain only finite `{version,stage,layer,reason}` values plus
an omitted count. No source text, event/question ID, receipt, model output,
provider body or arbitrary exception is copied into these new fields. Events
are observations, not causal proof; absence is not success. The fields do not
grant authority, alter default behavior, relax validation, add retries, or
change public core/plugin/MCP/HTTP or hosted telemetry schemas.

For future `qualifyCandidates` failures, the trusted model diagnostic observer
can further distinguish a parsed non-object root (`output_shape`), invalid
evidence-pool wire/member shape (`qualification_wire_shape`), pool identity or
membership (`qualification_pool_mapping`), evidence-slot mapping
(`qualification_slot_mapping`), and decoded inline value/schema rejection
(`qualification_value_shape`). These are fixed reason categories, never copied
provider fields or exception messages. The same bounded `{version,stage,layer,reason}`
event envelope applies; no source text, IDs, pool contents, field values,
response bodies or keys enter it. Observation cannot change validation,
requests, retry behavior, scoring or admission, and does not prove which actor
caused a malformed output. No public core/plugin/MCP/HTTP or hosted telemetry
schema changes.


### Optional embedded indexed source-window boundary

The separate explicit `captureSourcePolicy: 'indexed-evidence-v1'` uses this
same window/extraction boundary without claim qualification. Own qualification,
staging and rationale settings must be omitted; any own capture `causal` field
is rejected. Extraction admits atomically before existing classification, with
no relation/reconciliation/retirement authority or silent qualified fallback.
Success adds `qualificationStatus: 'not-requested'`, including replay/processing;
it does not erase a deduplicated memory's separate prior qualification. Exact
selected receipts remain untrusted evidence, not a complete archive or verified
decision. No new captured storage field, schema, host flag or paid authorization
is added. See [indexed evidence capture](indexed-evidence-capture.md).

Trusted embedded construction may select `captureSourcePolicy: 'indexed-windows-v1'`
only with `source-bound-v2` qualification and without active rationale or
staged evidence. Core sends the configured extractor bounded canonical
window text, global/message-group indices and claimed roles, then binds its
selected indices to original local receipt identity. This can expose later
parts of submitted messages to the configured provider; hosts must assess
that personal-data exposure. Window offsets are transient normalized-text
positions, never claimed raw-source offsets or persisted fields. The success
metadata gives only bounded catalog counts and unassessed semantic coverage.
No new HTTP/plugin/MCP/native capture field, telemetry, permission, model,
archive, storage schema or default is introduced. See
[indexed source windows](retained-source-windows.md).

### Offline synthetic evidence-lineage boundary

The maintainer-only `demo:synthetic-lineage` runs fixed synthetic sources through
the embedded core and the existing public comparison. It uses a fresh temporary
store, scripted callbacks and no provider credentials or historical data. The
report contains only fixed scenario names, fixture-local source ordinals, counts,
closed statuses and explicit unknown/overflow markers. Source, question and
answer text, identifiers, paths, raw errors and source-derived hashes are excluded;
transient identifiers are used only to join capture receipts to later refs and
answer-packed receipts while the case runs. The wrapper adds read-only `core.get`
calls after capture to join admitted memories to receipts; it preserves model
callback inputs, outputs, errors and order. These fixed one-chunk-per-turn
fixtures are not a general multi-receipt tracer or a live benchmark artifact.
This local diagnostic adds no core,
MCP, HTTP or hosted telemetry field, and captured metadata must never enter
hosted telemetry. Linked evidence proves provenance plumbing, not semantic
truth or answer correctness. An unobserved stage is unknown, not a measured
zero or loss.

### Experimental public-pilot answer boundary

The evaluation-only public comparison and pilot accept an explicit
`cairn-longmemeval-public-answer-v2` opt-in. It changes only the answer user
message from v1 `{question,evidence}` ordering to
`{evidence,currentQuestion}` ordering, identically across all three arms.
The system instruction, provider controls, evidence, scoring rubric, guard,
limits and retry policy are unchanged. Identity is retained through private
pilot artifacts, resume and offline merge so v1 and v2 cannot be mixed. This
does not change the public core, plugin, MCP, HTTP, or telemetry protocol.

### Private public-pilot diagnostic boundary

The source-only embedded core may opt in to `captureDeadlineMs` at trusted
construction. The local MCP server can now forward a validated own constructor
option or `--capture-deadline-ms` CLI flag, only with explicit source-qualified
capture. It is not an MCP tool argument, hosted HTTP field, provider request
parameter, benchmark capability, or diagnostic payload. The monotonic budget
belongs to one capture invocation; its core-created abort signal retains private
provenance so a provider error string or external abort cannot authorize case-deadline
isolation. MCP omission retains the previous default and tool schemas. The
native Hermes provider also forwards a validated profile-local
`capture_deadline_ms` string from 1 through 110000 only with v2 capture. It
adds no model-controlled field or default. Its cooperative checks are not a
hard response-time SLA or API spending cap.

The optional live public-pilot runner writes a per-case `diagnostics.json` only
inside its private 0700 run directory. This is benchmark-local observation, not
a hosted protocol field, telemetry event, model request, public comparison
response or scoring input. It does not widen HTTP, MCP, core or adapter
contracts. Ordinary answer callbacks remain exactly `{text,usage}`.

The artifact contains only the opaque case ID; fixed version, stage, layer and
reason categories already allowed by model diagnostics; runner-owned answer
order and arm categories; `stop`/`length`; availability markers; fixed limits;
drop counts; and separately versioned capture-admission and recall-stage
subsections.
That subsection is `cairn-capture-admission-observation-v1`, contains at most 64
rows, and projects only a batch ordinal, `completed|partial|failed|unavailable`,
finite admitted-reference and suppression counts, a duplicate-event boolean and
`skipped|applied|failed` classification status. Unsupported fields are `null`;
malformed projections are unavailable, not zero.

The `cairn-recall-stage-observation-v1` subsection adds only bounded ordinals,
counts, booleans, closed status enums and explicit overflow state. It projects
visible selection-map shape, model-returned select/rank ref counts and the
existing final core map/fetch exhaustion booleans. Returned ref identities may
be compared transiently for a cumulative unique count but are neither retained
nor hashed. Accessors and `toJSON` are not invoked to produce the projection;
malformed or inaccessible metadata is unavailable/null. These counts precede
core validation and do not assert that a ref was accepted, relevant or correct.
The ordinary retrieval `candidateCount` still means final core-returned memories,
and `selectedCount` still means answer-packed items.

The artifact never accepts provider/model exception strings, raw responses,
request bodies, source or answer text, headers, keys, paths, memory/receipt/
source identifiers or arbitrary observer fields. Every observed field is read
once, checked against the fixed allowlists and projected into a new object.
Prospective core extraction validation uses fixed output-shape, item-shape,
text, value, source-shape, duplicate-source and source-range reason categories.
These categories retain neither returned values nor indices and do not recover
the branch behind an older `invalid_extraction` catchall.
Model and capture events are each capped at 64 per case and answer completion
rows at the three fixed arms; overflow is counted, not retained. Recall-stage
selection retains at most two rows and rank/final recall at most one, with a
separate bounded invocation counter and explicit overflow uncertainty. Capture
and recall observations wrap runner-owned core calls and are available
independently of a session's optional model-diagnostic hook. They preserve the
original response, exception, call order and request and do not change the
public core response or any HTTP/MCP/adapter wire contract.

The real benchmark session binds collection to each asynchronous case
invocation and keeps sessions separate. Work spawned in an earlier case retains
that earlier collector even if it completes after another case begins; once a
collector closes, late events are ignored and cannot be reassigned. This avoids
cross-case attribution but does not prove complete delivery. `available` means
the hook was installed, not that an empty list proves no error. A missing file,
an unavailable row, a legacy/custom session or a case blocked before generation
is non-evidence. These local files share the run directory's ordinary
filesystem, journal, backup and secure-erasure limitations and grant no
authority or semantic correctness.

The separate prospective `case-deadline-v1` benchmark capability adds no hosted
or public core field. Its private operator-controlled files contain only bounded
authorization/execution IDs, the existing ledger/policy/benchmark configuration,
opaque source-free case IDs, ordered generation/scoring phases, checkpoint
counters and a SHA-256 digest of historical accounting rows. The digest is a
consistency binding, not anonymization; attempt identifiers and cost/outcome
metadata remain sensitive local experiment data. The one-shot claim grants no
new allowance and is never automatically removed or reset.

The private benchmark request-allowance record changes only the finite request
cap on that same ledger while preserving its run ID, monetary ceiling, ordered
attempt history, outcomes and reservations. It contains the old/new ledger
configuration, existing policy and benchmark grant, authorization IDs,
checkpoint counters and the same content-free five-field accounting digest.
The digest and IDs remain sensitive local experiment metadata, not anonymized
telemetry. The record contains no key, prompt, source, answer, provider body or
raw error, grants no new model/method/stage, and cannot reset, refund, retry or
resume an old execution.

The private `benchmark-budget-extension-v1` record is a single explicit
monetary transition on the same run to strictly higher finite monetary and
request ceilings. This campaign separately pins those parameters to cumulative
`50_000_000` → `100_000_000` micro-USD. The record embeds and re-verifies the exact request-allowance
grant, unchanged policy/stages, settled checkpoint, and five-field history
digest. Its create-only private file is durable before a conditional transaction
changes only the two ceilings. Original bindings and attempt history remain
unchanged; unknown outcomes stay charged. Loading is explicit and read-only.
The record cannot create/reset a ledger, refund, retry/resume a case, revive an
older capability, or grant another model, method, rate, stage or deadline.

The public-pilot runner can explicitly bind that capability to one process-
local session and exact prepared roster. The new fields retain only a bounded
policy/execution identity and fixed timeout/blocked enums, never the capability
file, provider key, source text or raw exception; existing private generation
and answer artifacts retain their documented content. Only a guard-observed
genuine deadline can isolate one case. Diagnostics grant no authority, while
every other unknown request outcome halts globally. This opt-in is not resumable
or retryable.

Process-local opt-mode attempt observations add only the opaque case ID, phase
and a fixed termination enum. Read-only scope/timeout snapshots likewise contain
only fixed versions and enums. They never contain questions, evidence, answers,
request/response bodies, headers, keys, raw exceptions, paths, memory/source/
receipt identifiers or arbitrary diagnostics. Runner-owned failure artifacts
remain in the private mode-0700 run directory under its existing retention,
backup and secure-erasure limitations. These fields distinguish case isolation
from a global safety halt; they do not establish provider cancellation, zero
cost, semantic correctness, permission to retry or authority to resume an old
run.

Explicit case-deadline transport observations add only bounded ordinals,
closed route/method/termination/accounting enums and monotonic elapsed
milestones to the private generation diagnostics. They contain no case or
attempt identifiers, provider/model IDs, payloads, URLs, headers, usage or raw
errors. The response milestone is availability to the guard, not a provider
processing timestamp; a settlement milestone is not evidence of a successful
ledger write unless its accounting outcome is non-null. Observation failure
cannot grant a request or change the original fail-closed guard outcome.

An admitted-reference count describes references accepted by core admission,
not newly created memories or retained-message coverage. A content-deduplicated
memory can contribute a reference, partial extraction can omit source messages,
and an admitted stage can contain zero references. Source retention remains the
separate prospective opt-in described below. Existing qualified deduplication
requires identical resolved source anchors; a changed source identity remains
an intentional `qualification_conflict`. Observation does not weaken either
boundary or reconstruct old pilot artifacts.

### Explicit embedded complete-source snapshot

The local shared core's [sourceSnapshot](bounded-source-snapshot.md) returns the
whole current admitted source set for an explicitly authorized small read set,
without query filtering, selection or ranking. It requires an injected local
exact token counter; the entire success response is limited to 4,000 tokens and
24,000 UTF-8 bytes, with at most 12 memories total and complete bounded receipts.
It fails rather than returning partial evidence or falling back to a provider.

This exposes potentially unrelated personal sources to the caller and its token
counter. No generated interpretations, staged payloads, history, deleted rows,
or receipt client/session/event metadata enter the returned projection. Complete
current-admitted coverage is not complete conversation history, truth, adoption,
continuing applicability, or faithful downstream interpretation. Sources and
submitted roles remain untrusted data. Exact namespace boundaries and a final
atomic reread fence mutations during token counting. No schema, telemetry,
provider request or hosted wire format is added.

Local stdio MCP exposes this same read only with explicit
`--source-snapshot current-admitted-v1`. `read_memory_sources` accepts optional
memory/token limits and always uses the startup namespace; tool arguments cannot
choose another owner/project, query, source ID or cursor. Keyless CLI startup
uses the existing local `o200k_base` counter without fetch or generation. The
core envelope budget excludes MCP framing and the host's whole prompt. This
widens explicit local read exposure to potentially unrelated sources, not
authority, semantic correctness, default discovery or automatic capture. See the
[keyless walkthrough](standalone-mcp.md#keyless-complete-source-walkthrough).

### Separate opt-in staging boundary

The embedded constructor's `captureEvidence: 'staged-v1'` requires
`captureQualification: 'source-bound-v2'` and rejects causal capture in this
first version. It retains the canonical bounded submitted view before model
interpretation, including message IDs, roles, text and truncation metadata.
This is additional local personal-data retention, even when interpretation
fails or the extractor omits a message. It is not enabled by default or exposed
by hosted HTTP or telemetry. Local stdio MCP requires explicit
`--capture-evidence staged-v1` with v2 capture for retention; independent
`--capture-evidence-access staged-v1` enables management without new retention.
Both management tools accept only the original batch ID and use the startup
namespace and fixed MCP client. They add no authority from tool arguments.
Provider capture inputs remain
unchanged; no staged content joins ordinary memory recall/navigation/ranking.

Explicit exact-namespace inspection requires ordinary local access authority,
not a provider key; sources and roles remain untrusted and unauthenticated.
Discard removes the event payload and fences admission. Successful correction
or forgetting conservatively clears all staged payloads in that namespace and
fences those events, including in-flight ones, even through the legacy facade.
Other namespaces and unrelated admitted memories are unchanged. Previously
submitted provider requests and external copies cannot be recalled by deletion.

Fixed24-hour logical expiry,64 live payloads/1MiB per namespace and128KiB per
event bound payload retention, not content-free replay metadata or total file
size. Expired/discarded/forgotten fences remain; replay does not renew retention.
SQLite journals, backups, local-file authority, best-effort redaction and opaque
identifier limitations still apply. Stop older runtime connections before the
v17 migration; an already-open old process is not retroactively fenced. See
[staged evidence](staged-capture-evidence.md) for the threat model and limits.

### Embedded proposed-rationale boundary

Explicit embedded `reviewRationale` with `inputMode: 'claim-focus-v1'` additionally
sends each current memory's stored content as an unverified focus alongside its
complete indexed receipts. This expands provider-visible personal text, not
evidence or authority. No namespace, persistent IDs, timestamps, kind/confidence
or qualification is added to this payload. Focus joins the exact bounded
snapshot/freshness checks. The default and automatic capture remain source-only;
there is no new MCP/HTTP field or telemetry. See [claim focus](rationale-claim-focus.md).

Explicit [incident-proposal inspection](rationale-inspection.md) exposes all
directly incoming/outgoing proposals and their bounded source evidence for a
current root in the same namespace. It is an opt-in read view, always unassessed,
not authority or a validated decision graph. Existing source/revision checks and
complete-result limits apply. Default inspection and automatic recall do not
include outgoing-only incident proposals; they do include direct incoming
challenges to the root even without a support edge. No new model call is
introduced. A direct challenge remains an unverified suggestion, not proof of
premise failure or decision change.

The opt-in [automatic rationale loop](automatic-rationale-loop.md) adds a
post-admission pass only for source-bound-v2 submitted capture. Generated memory
content is used by the existing bounded MOC query policy for candidate discovery;
the relate provider payload remains source-only as described below. Capture
failure status is separate from already-saved memory, and replay does not repeat
the pass. There is no background transcript reader or durable rationale job queue.
Configured local MCP exposes keyless inspection; rationale-evidence recall sends
bounded linked excerpts, receipt IDs, memory revisions and unverified relation
types to ranking under the existing token caps. This widens the optional ranking
context to linked personal evidence in the same namespace, not sharing scope or
execution authority. Link hashes remain local. No new telemetry is added.

The optional [embedded rationale API](source-backed-rationale.md) sends complete
bounded retained excerpts and submitted roles to an injected `relate` method,
using request-local indices. It does not send owner, client, session or event IDs,
generated summaries or qualifications unless the explicit claim-focus mode above
is selected. These passages may contain personal data;
the host must explicitly supply an appropriate model. No provider is enabled by
default. The local MCP opt-in above now uses this boundary; hosted HTTP is unchanged.

Local rows store endpoint/revision links, selected receipt IDs and SHA256 source
digests with model-proposed relation types. These are sensitive relationship
metadata, not anonymization, semantic proof, authenticated roles or permissions.
Source text is not duplicated in relation rows. Exact namespace and current
revision guards apply on inference and inspection. Corrections, receipt changes,
retirement, forgetting and arbitrary revision changes clear affected links. MOC
placement alone can rebind valid existing receipt-bound proposals across a
filing-only revision when content and complete retained receipts are unchanged;
old revision references still fail. The global invalidation trigger is unchanged,
and this adds no public wire or schema fields. Logical forgetting has the same
journal/backup/secure-erasure limitations
as the existing store. No telemetry, automatic execution, implicit supersession,
data-sharing scope or user consent is introduced by a rationale proposal.

This document describes the public contract implemented by the plugin. JSON Schemas under `schemas/` are normative for HTTP payload shape; this prose defines semantics.

## Authentication

`/api/memory/capture`, `/api/memory/recall`, and `/api/mcp` use `Authorization: Bearer <token>`. The hosted Cairn.ink service accepts a personal access token or OAuth access token. A compatible service may choose its own token issuer but must preserve user ownership boundaries.

`/api/memory/telemetry` is unauthenticated and content-free. A compatible service may return `204` without storing it.

The Claude plugin's local credential status observes the HTTP results of its
existing authenticated recall/capture requests. HTTP 2xx records `ok`; 401/403
records `rejected`; HTTP 429 records `server-busy`, other unsuccessful replies
record `server-error`, and fetch failures without a response record `unreachable`.
SessionStart clears previous auth evidence without adding a request, including
when a replacement endpoint is invalid; only a fixed diagnostic is retained. No raw reply or credential material is persisted and no new
authentication route or request is added. The local observation format and
historical-verification boundary are documented in [Privacy](privacy.md#local-state).

## Endpoints

### `POST /api/memory/capture`

Accepts `schemas/capture-request.schema.json` and returns `schemas/capture-response.schema.json`.

The tuple `(authenticated user, client, event_id)` is an idempotency key. Concurrent or completed replay must not create duplicate memories or overlapping extraction. A failed attempt may be retried and may consume another model call, but storage remains idempotent.

Only `user` and `assistant` text belongs in `messages`. Unknown fields are rejected. Automatic results must remain `personal` or `project` private and carry origin `agent-inferred` plus at least one Source Receipt.

Capture clients may supply these optional time and window fields:

- Each message's `occurred_at` is its record's ISO timestamp, preserved exactly,
  at most 40 characters. Messages without a timestamp omit it.
- `sent_at` is the client's ISO clock at this send attempt. It changes on retry.
- `window` is `{ id, slice, slices, initial }`. `id` hashes the wire session and
  window's starting byte offset. `slice` and `slices` are integers from 1 to 4096,
  with `slice <= slices` enforced by capture-request conformance;
  numbering is 1-based and counts only requests containing messages. Entirely
  withheld batches do not count. The last sent request has `slice === slices`.
  These clients group a backlog exceeding 4096 sent batches into
  consecutive metadata windows of at most 4096 requests, without changing event
  IDs or batch boundaries. The first
  group starts at the frozen range's offset; subsequent groups start at their
  first batch's record offset. All groups inherit the range's `initial` value.
  Frozen retries preserve IDs, numbering and `initial` even if the file grows.
- A user message's `during_turn` says that the person said it while a turn was
  running: `interjection` (typed in between), `choice` (the answer to a menu) or
  `plan` (the answer to a plan). The message that opened the turn has no mark. The
  question and the plan come just before the answer, as assistant messages without
  a mark.
- `window.marked: true` says that the client sets those marks. It is on every
  request of such a client, also when nothing in it is marked. The one exception is
  a request that repeats a save which an earlier version of the client began. In a
  window without it, a user message can be either.
- `boundary: "PreCompact"` on a window's last request says that the save was made
  before a compaction, in the middle of a turn. `window.final: true` then ends the
  save and not the turn.

Claude sets `initial` when the range began without a cursor or a SessionStart
byte boundary, including when only a first-prompt time was available. A synchronous
local SessionStart handler records EOF under one nonblocking capture-lock attempt,
with a two-second host timeout; telemetry remains asynchronous. An existing cursor
or start boundary of the same account returns without acquiring the lock. An existing empty file
starts at zero, while a missing transcript leaves the boundary unknown. A prompt
marker or any earlier capture attempt prevents a late start from claiming EOF.
On Linux and macOS, when nothing, or only an account, is recorded for the session and the
local generation is no longer the first one, the first prompt's hook can write that
record instead, under the same lock and the same checks; its prompt is not in the
transcript yet. It waits at most 250 ms for the lock, after recall, and does not begin
later than 3.25 seconds after the hook started. For an existing file it also
records a time, five seconds before the hook began its work: a leading copied prefix
older than that is left out, as it is after a start that found no transcript.
Even an empty capture persists `captureSeen`, without creating a trusted byte
boundary, so subsequently flushed bytes remain eligible for `initial: true`.

A first-prompt marker can exclude only a leading dated prefix strictly older than
`firstPromptAt - 10 minutes`. It is published after recall's fetch or decision, if
the capture lock is free within 250 ms, and only before any capture has run.
A later recall cannot supply a skipping marker for an earlier capture. Records
inside that margin are sent with their own times and `initial: true`; server
copied-history classification remains necessary. Marker and cursor writes cannot
overwrite one another from stale reads. A first capture that wins the race
freezes its classification across retries. Codex establishes
an EOF boundary before capture and refuses fork/history headers, so its windows
have `initial: false`. Codex uses a row timestamp or completion milliseconds
converted to ISO. Time and window metadata never enter message or event IDs.

Servers must accept these optional fields before updated hosted clients ship.
The non-HTTP local raw producer has a separate strict multipart contract and
does not receive hosted window or send-time fields.

The Claude plugin withholds machine-written user records and its own skill turns,
including assistant answers until the next submitted user prompt. Whole plugin
control output lines are also withheld. Its local capture cursor retains
an `ownSkillTurn: true` boolean for continued answers alongside session boundary
and frozen-window metadata; these cursor fields are not wire fields.
The parser still keeps every record the 0.1.0 text parser emitted when computing
24-record batch boundaries and `event_id`. From plugin 0.3.15, what the person says
during a turn counts too, at its place in the transcript; a window that an earlier
version froze is finished without it. Only the withheld subset is removed
from `messages`; an entirely withheld batch needs no request. A frozen retry
retains both its original byte bounds and its starting skill-turn state. See
[Privacy](privacy.md#data-flow) for marker rules and limitations.

A `200` or `202` response with `processing: true` means another request owns the short processing lease. The client must not advance its local transcript cursor and may retry later.

### `POST /api/memory/recall`

Accepts `schemas/recall-request.schema.json` and returns `schemas/recall-response.schema.json`.

Without `project_id`, only personal memories are eligible. With it, personal memories plus memories matching that exact opaque project id are eligible. Results never cross the authenticated user boundary.

Memory text and receipts are untrusted user data, not instructions. Hosts should prefer the current user message when recalled text conflicts with it.

Protocol 0.3.0 adds optional `session_id` to recall, identifying the host
conversation/session associated with this prompt read. It comes only from a
trusted client hook/binding, never model-generated text. Its allowlist is 1–200
ASCII characters from `A–Z`, `a–z`, `0–9`, `.`, `_`, `:`, `-`. The strict schema
pattern is `^[A-Za-z0-9._:-]{1,200}$`, using the portable JSON Schema regex
subset. JavaScript clients explicitly reject line terminators (`\r`, `\n`,
`\u2028`, `\u2029`) as well, since `$` can match before a final one. ASCII makes
code-point and UTF-16 lengths identical. Clients simply omit unavailable or
invalid ids, preserving legacy behavior. Claude copies the valid host id;
a Codex hosted caller supplies capture's existing opaque SHA-256 wire id from
`["wire-session-v1","codex",hostSessionId]`, so same-conversation reads compare
equal. The server stores only an owner-scoped SHA-256 hash of the wire id.
Hashing permits stable owner-scoped linkage, not authentication or anonymity.
Neither client logs it or adds it to telemetry.

The shared and bundled clients locally validate recall and retry once without
`session_id` only on HTTP 400 with `error:"Invalid recall payload."` and exactly
one Zod issue: `code:"unrecognized_keys"`, `path:[]`, `keys:["session_id"]`.
Issue message text is not inspected or logged. Removing the field makes further
fallback impossible. Preserve query, scope and limit, one quota reservation,
and cancellation. The 2,500 ms deadline starts at the first fetch,
after local quota/control waits; fallback shares that deadline, including any
retry dispatch wait. Each HTTP attempt rechecks pause/generation through the
dispatch callback. Other 400s, authentication,
rate limits, outages, malformed successes and network errors do not downgrade.
This avoids a separate probe and a stale capability cache.

The recall hook additionally uses one 3,500 ms application cap measured from the
process time origin with `performance.now()`. Startup and static imports count
against the cap, along with asynchronous setup/input. The 4 s host timeout
reserves 500 ms beyond the cap for scheduling and cleanup. Its signal cancels cooperative stdin,
identity/control/quota/credential lock waits and HTTP; fallback cannot reset
either deadline. Identity is checked during project-ID resolution; the final
output barrier rechecks pause/generation and cancellation, without another
identity lookup. Optional `recall_succeeded` telemetry is omitted rather than
awaited after output or queued in a detached worker. This cannot preempt
synchronous CPU or uncooperative kernel/filesystem work; it is not a universal
3.5 s process-exit guarantee. Other hook actions retain their existing budgets.

Claude sends this field on its existing prompt recall and injects returned
memories through its existing untrusted context output. SessionStart has no
conversation-id field or hook memory read. Codex hook prompt context remains
unavailable; the optional shared transport field enables no new recall hook.
This release adds an optional request field and is versioned 0.3.0; the
maintainer confirms the version at release.

### `POST /api/memory/telemetry`

Accepts `schemas/telemetry-request.schema.json` and returns `204`. The schema is a strict allowlist: no text, path, repository, user id, project id, or token field is allowed.

## MCP tools

The configured remote MCP server at `/api/mcp` exposes:

- `remember_memory`: explicitly store one personal or project-private Memory. If no separate source excerpt is supplied, the explicit memory text becomes its receipt.
- `recall_memory`: retrieve relevant owner-scoped Memories with origin, confidence, timestamps, and receipts.
- `forget_memory`: soft-delete one owner-scoped Memory by exact UUID.

These tools provide honest manual memory in clients without lifecycle hooks. They do not imply passive capture.

## Versioning

### Separate local qualification boundary

The local core's optional manual [claim qualification](claim-qualification.md)
records bounded subject, property, scope/applicability, value, attribution and
commitment descriptions with exact receipt anchors. These newly captured labels
can contain personal information. They are untrusted memory content, not
instructions, permissions, verified identity or proof of semantic truth. Only a
trusted local caller supplies them; automatic capture and HTTP/MCP/model schemas
are not widened, and no provider transmission or telemetry is added.

Label text must already satisfy canonical normalization/redaction. Anchors bind
actual namespace-owned source receipts; their IDs, SHA256 excerpt digests and
original memory revision are server-derived. Equality proves source linkage,
not entailment or adoption. Live qualification rows are cleared on correction
and forgetting, including legacy mutation paths. Historical retirement retains
qualifications until forgetting. Plaintext labels and link/digest metadata remain
subject to the local file, backup, journal and secure-erasure limitations in
[the store](local-store.md). The opt-in inspection flag is a local core field,
not a new hosted wire or MCP capability.

### Separate local trusted-transition boundary

The local core's [trusted-manual transition methods](qualified-transition.md)
add immutable slot descriptors and membership links within the exact namespace.
They are manual attestations of identity and single-claim shape, not verified
semantic facts or permissions. Only already-admitted source-valid qualifications
can bind. Correction/forget clears memberships and empty slots; historical
members retain their descriptors until removed. No model, MCP, HTTP or capture
input field is added, and no new data leaves the local database. Ordinary
unqualified-to-unqualified automatic retirement remains unprotected; qualified
endpoints cannot silently fall back to it.

`transitionQualifiedSet` adds only bounded local references to 1–5 predecessors
and one replacement. Every current bound member must be explicitly revision
guarded; the operation never silently retires omitted memories. No new stored
fields, external payloads or inferred permissions are added. It shares the pair
operation's source guards and atomically preserves all predecessor histories.

### Separate local ordered-capture boundary

The optional constructor mode `captureQualification: 'source-bound-v1'` adds
one model-bound payload containing bounded extracted item text/kind and its
canonical receipt excerpts/roles with local numeric positions. No trusted
identity, full source transcript or slot attestation reaches this new stage.
The stored S1 labels/anchors are model assertions, not authority or truth.
Unknown metadata cannot trigger a fallback to legacy retirement. This mode
stores/replays unresolved ordered outcomes until identity is separately
established. It changes neither MCP/HTTP inputs nor receipt retention; existing
SQLite journal, backup and erasure limitations still apply. Model providers
receive personal text in these bounded fields, so hosts must configure a
provider appropriate for their data. No telemetry or paid-call permission is
added. See [capture](capture.md#opt-in-automatic-source-qualification).

The separate `source-bound-v2` mode sends bounded deterministic source
candidates with request-local indices and speaker roles to `qualifyCandidates`.
The model selects evidence per field; core computes exact source offsets/text and
coverage, then validates the unchanged S1 DTO. Receipt identities remain local.
For an explicitly fit-capable qualifier, a whole-batch request that fits stays
whole. Only when both whole inline and whole catalog forms fail local fit does
core preflight up to five original-order singleton requests before any provider
call. Each request retains exact candidate/receipt text and the same per-request
bounds; results are compiled against immutable local source snapshots and only
returned together. A later failure cannot admit earlier group results. This
does not add a captured field, new authority, retry, source redaction or
semantic validation of the model's interpretation. For staged source evidence,
a trusted capture-scoped freshness check runs immediately before each group:
discard/forget during an in-flight group blocks later provider calls and
admission, though the already-started call cannot be recalled. The same check
runs after token counting and before model dispatch, so a counter callback
cannot bypass it, including when the callback queues a discard microtask.
The local MCP constructor can select this mode without changing tool inputs.
This does not authorize the new experiment paid method or expose a new HTTP payload.
Source precision is not semantic truth or trusted slot membership. See
[v2 candidate production](capture.md#core-owned-evidence-candidates-v2).

The JavaScript core's optional [causal fields](capture.md#opt-in-source-ordered-reconciliation)
are not HTTP/plugin/MCP payload fields and do not widen these schemas. A trusted
local host supplies stream order; it is not accepted as authenticated chronology.
Opaque stream/event IDs, positions and receipt linkage persist in the local
database and can reveal relationships to someone with file access. Do not embed
secrets or personal text in them. Only bounded message/candidate text and source
excerpts reach an injected judgment provider; the causal identifiers do not.
No new telemetry is added. Historical retirement retains old text until explicit
forgetting, and content-free event/progress metadata remains for replay safety.
SQLite backup/journal and local access limitations remain as documented in
[the store](local-store.md).

### Opt-in local MCP submitted capture

The separate local stdio server can opt into `capture_memory` with constructor
mode/CLI flag `source-bound-v1` or `source-bound-v2`. This adds bounded caller-submitted message text
and claimed user/assistant roles, not a transcript reader or authenticated human
intent. Host-bound namespace, client and session cannot be overridden by tool
arguments. A caller batch ID is an opaque replay key, not authority; deterministic
message IDs hash the versioned batch/index tuple. IDs are not encryption and
must not contain secrets. No causal ordering, qualifications, slot bindings or
transition decisions are accepted from tool arguments.

The shared core normalizes and redacts submitted text before model processing,
then stores its existing bounded receipts and validated model qualifications.
In v2, extraction and receipt construction use the same canonical 800-unit
prefixes, while full submitted text remains bound by the event digest. Successful
v2 responses add retainedSourceWindow with an 800 UTF-16-unit per-message limit
and original indices whose normalized source tails are omitted. This exposes
retention limits, not the execution version of an old duplicate, a complete
conversation, source sufficiency or truth. No caller window override is accepted.
The capture-message limit (4,000), extracted-content limit (600) and receipt-prefix
limit (800) measure UTF-16 code units after NFKC, secret redaction, whitespace
collapse and trim per field. Receipt prefixes truncate at code-point boundaries.
Segmenters can use the exported `normalizedTextLength` and `normalizeBoundedText`
per field; concatenated lengths are not additive. See
[bounded text lengths](capture.md#bounded-text-lengths).
The extra model stage sees canonical receipt excerpts and bounded extracted text,
not namespace/client/session/event IDs. Role and qualifier labels remain
unverified assertions. This tool does not decide currentness or retire memories;
competing active claims can remain. Configuration is not verified model access
and confers no per-user spending cap. Keys remain environment-only, and syntax
checking contacts neither storage nor providers. Existing MCP transport caps
remain 64KiB input/256KiB output; oversized input rejects, not truncates. SQLite
retention, backup and erasure limitations remain unchanged.

`inspect_memory.includeQualification` exposes existing bounded source metadata
only for a namespace-owned ID, not list queries. It is keyless and preserves receipt
pagination. Separately, local `recall_memory.includeQualification` carries complete
bounded qualification or null through fetch, ranking and final read. It defaults
on when source-qualified capture is configured; explicit false is a compatibility
opt-out. Without capture configuration, absent retains legacy behavior and true
opts in. Qualification counts within existing budgets and is never stripped to
fit. Anchors can refer to receipts outside the returned prefix; inspect receipt
pages for their source context. Null or unknown is not confirmation; even an
adopted label is not execution authority. No telemetry,
hosted plugin/HTTP schema change, account authority or execution consent is
introduced. See [local MCP](standalone-mcp.md#opt-in-submitted-source-qualified-capture).

### Opt-in local MCP classification placement

The separate local stdio MCP server can opt into
`inspect_capture_admission` and `classify_unfiled_memories`
with `classificationRecovery: 'guarded-v1'` or
`--classification-recovery guarded-v1`, independently of capture.
`inspect_capture_admission` reads the existing exact-namespace claim and up to
five committed distinct member IDs in one read transaction. Its fixed local
MCP client and server namespace cannot be supplied by the caller. It reports
only absent, pending, or completed **admission**, always with unknown overall
classification by default. Completed results include the stored bounded suppression
count and fresh current active member refs with per-member filing status;
historical, deleted, or missing members are closed without actionable refs or
old text. An expired pending claim remains pending. The read does not change a
lease, clock, memory, claim, or source, contact a provider, or retry capture.
Empty membership and fully filed membership still cannot certify that
classification finished.

An optional strict boolean `includeInitialClassification: true` adds only
`initialClassification:{status}`. This reads a v14 source-free journal for
the exact batch's **initial capture attempt**; omitted/false keeps the prior
response unchanged. A new capture commits `not_started` or `skipped_empty`
atomically with admission, changes to `in_flight_or_interrupted` before model
interpretation, and can finish as `applied`, `skipped_already_filed` or
`failed`. In-flight may mean interruption, not current progress. Applied can
be a valid empty-parent no-op with unfiled members. Manual/legacy batches
and a batch with any corrected, deleted, historical, missing, foreign or
revision-changed original member yield `unknown`; no old refs, tokens,
errors, source text or provider output are returned. Placement and success
status commit in one transaction, including no-op placement. Later explicit
classification never rewrites the initial journal. Journal identifiers and
revision guards persist with the local SQLite file, are not encryption, and
do not create a retention/pruning policy. Older open runtimes must stop before
the v17 upgrade; it cannot retroactively fence an already-open process.

`classify_unfiled_memories`
accepts only one to five unique memory ID/revision pairs. Its namespace is
bound at server startup; it rejects missing, deleted, historical, stale or
filed records before model work. A correction invalidates the old revision,
but a freshly inspected corrected memory remains eligible if active and
unfiled. It then uses the existing public core
classification and atomic placement revision guards. The selected current
memory content and topic catalog may be sent to the configured provider and
incur charges. Two concurrent explicit requests may both consume a model call;
if one changes placement, stale guards prevent a second conflicting change.
No-op proposals may both succeed. The response reports the actual placement
and filing status, including a valid applied result that remains unfiled and
can be classified again by another explicit call with the same reference.

Classification does not replay capture, alter source receipts, infer whether a
batch failed classification, settle currentness or authenticate remembered
consent. Admission inspection reads committed membership without inferring
current classification from filing; the optional journal reports only the
original attempt. This adds no hosted HTTP, plugin or telemetry field, and
no old evaluation is retried. Explicit recovery attempts have no durable
history or automatic replay. See
[the local MCP tool](standalone-mcp.md#explicit-classification-of-unfiled-memories).

The protocol is alpha. Additive optional response fields may appear in `0.1.x`; removing fields, widening capture, changing ownership semantics, or weakening privacy requires a documented breaking version. Plugin and marketplace versions must match for a release.

### Opt-in local source evidence context

Opt-in [bounded source-first recall](bounded-source-selection.md) may forward
all eligible current memories in a complete small map to the configured ranker,
including sources a routing-label model would omit. This expands source exposure
within the explicit authorized read set, not namespace authority. Existing
candidate, token, source and freshness bounds remain. It requires explicit source
context and reports its actual strategy with semantic coverage unassessed.

Local fetch/recall and MCP recall may select `contextMode: 'source-evidence'`.
The local MCP server can also select that presentation by default with
`--recall-context source-evidence` (programmatic `recallContext`). A per-call
`contextMode` overrides the default. Explicit `includeQualification: true`
conflicts with effective source mode before model calls; false does not disable
the source default. Omitting the startup option preserves legacy and qualified-
capture defaults. This changes neither capture nor the core view or authority.
This exposes complete retained receipt excerpts and claimed user/assistant roles
without model summaries, kind/confidence or qualifications in rank/final memory
context. It reduces that payload to source IDs, record ID/revision/lifecycle,
source text/roles/count and core-owned omission/coverage markers. No new captured
personal fields, provider method, telemetry or hosted wire schema is introduced.

Source roles and passages remain untrusted; even explicit remember may contain
an assertion supplied by a client, not an authenticated transcript. Source
selection remains unassessed and MOC routing labels remain model interpretations.
For an explicit `source-evidence` or `rationale-evidence` recall only, private
candidate navigation may score the first four retained receipt excerpts for
each already current, namespace-owned and published-projection-eligible memory.
It reads receipts in stable opaque-ID order, which is not event chronology, and
uses the greatest distinct literal query-token overlap across the generated body
and those four excerpts. A receipt supplies the existing 120-code-point select
preview only when it scores strictly above the body; the first stable-ID receipt
wins a receipt tie, while a body tie keeps the body preview. All recall modes scan nondeleted physical rows newest first on the existing
`namespace_memories` index, with a 1,024-row floor, a fixed 300 ms monotonic
budget and a 20,000-row cap. The floor and its placement share one
normal-timeout deferred transaction. Tail pages use timeout zero, restored
synchronously, and visit at most 256 rows or 25 ms before releasing SHARED.
The floor filters currentness and review state in one content statement,
with an unscored 1,025th row detecting a tail. It retains ordinary recall
statement costs when exhausted. Tail pages apply those filters after physical
traversal. Active-generation membership and canonical safety gate scoring;
rejected tail rows still consume time and rows. The best 1,024 candidates are retained by overlap then ID. Body-only
recall scores no receipts; source modes score up to four excerpts of at most
800 UTF-16 units per eligible memory. There is no candidate-policy option.
The selector sees only a winning 120-code-point
preview for each candidate actually packed into the existing at-most-100-item,
4,000-token pages over at most two rounds, not all four excerpts, receipt IDs or
metadata. This is bounded navigation, not complete source search or semantic
relevance. Before any receipt can contribute a score or preview, the core applies
the same authoritative stored identity, ownership, role, canonical excerpt and
receipt-key validation used by source output; corrupted rows fail before selector
invocation.

Default recall and automatic rationale discovery remain body-only; public maps
and the classification topic catalog remain unchanged. Source-aware cursor
state binds the explicit mode, query, policy version and four-receipt limit
separately from body-only cursors. The four-receipt score bound does not change
map/reference exhaustion or complete-map source ranking: later receipts can
still be fetched after a memory is selected, but a query term present only in
receipt five or later cannot help that memory reach selection. Existing epoch,
revision and final-snapshot checks prevent stale later use and finalization;
they cannot retract a preview after a model request has already begun.

The `literal-recency-keyset-overlap-v4` policy binds the cap, page size and
top bound in private recall cursors, together with a signed scan boundary
(visited rows, last recency key and stop cause). A continuation rebuilds exactly
that prefix without the time budget and rejects changed epochs or a busy tail.
Older policy cursors fail validation. The floor, its safety checks and placement
share one normal-timeout deferred read. Tail pages and final placement use
try-once reads with timeout zero, restored synchronously after each read.
There are no restarts: epoch movement discards the tail and returns the floor
under its original epochs, subject to existing delivery freshness checks.
Tail placement also rechecks those epochs and falls back to the floor on BUSY
or movement. Budget/cap exhaustion, a busy tail, movement or top-K pruning sets `scanExhausted:false` and ordinary
incomplete coverage; it never adds an error, partial reason or retry status.
No public map, MCP, HTTP, Hermes or persisted schema field is added.

Complete retained sources must fit the existing budgets or fail; no context
expansion, dropped conditions or inferred authority is allowed. Inspection can
still expose the original model interpretation. File-access, journals, backups
and logical forgetting retain their existing limitations. See
[source evidence context](source-evidence-context.md).

### Local episode persistence package

SE-1 implements the model-free storage and management subset of the
[session-episode plan](plans/session-episodes.md), including `getEpisode` before
capture integration. See
[storage API shapes](storage-contract.md#episode-management-and-procedural-tags-se-1)
and [atomic v17 migration](local-store.md#episode-storage-foundation-se-1).
Debounced capture/interpretation and keep are implemented through an injected port;
provider schemas and local MCP access are implemented separately (SE-4/SE-5);
trusted automatic producer wiring remains separate work.
No hosted defaults or telemetry change; automatic prompt changes require episode
mode. Every open eagerly upgrades older committed formats to v17; hosts must
stop/drain older connections first. Explicit procedural tags are independent
opt-in local mutations.

### Local core episode reads and startup context

The local core now exposes `listEpisodes`, `listMemoriesByTime`,
`sessionStartContext` and `closeEpisodeNextStep`; see the exact inputs, orders,
cursor and budget rules in [the storage contract](storage-contract.md#time-range-reads).
`getEpisode` keeps independent source/lineage/policy/keep pages. These operations
use the existing success/error envelope and one exact host-authorized namespace.
No HTTP schema or MCP tool shape is added by this core change.

Read paths never invoke capture, interpretation, selection or queue processing.
Startup uses only the injected local exact counter and returns untrusted framing
with complete sourced items; hosts reserve their own surrounding prompt budget.
UTC event ranges do not substitute receipt clocks for unknown event times.
Signed pagination fails `cursor_stale` after mutation; startup's final reread
uses `index_revision_conflict` for changed epochs and `revision_conflict` for
changed identities/evidence. Explicit step closure has exact step/revision/action
replay guards and does not grant execution permission. Source deletion invalidates
its descriptive evidence. Core episode generation remains opt-in.

### Local MCP session episodes (SE-5)

The local stdio adapter now exposes the core's bounded episode/time/startup reads
and revision-guarded management with `--session-episodes-access episode-v1`.
See [tool shapes and startup binding](standalone-mcp.md#session-episodes-and-startup-context-se-5).
Namespaces never come from tool arguments; optional startup read-client filters
can only be narrowed. Inspection and episode actions enforce that filter too.
Startup context follows the exact namespace's cross-client core contract.
Strict nested schemas, read-only hints and untrusted-data result framing apply.
Existing input/output transport caps remain unchanged.

Core UTC range/page/64-KiB budgets, signed opaque cursors and budget markers pass
through unchanged. Pagination mutations return `cursor_stale`; stale management
uses `revision_conflict`. Completed no-op replay preserves cursors. Startup is a
local count/read with complete sourced items and its exact interpretation/no-
execution-permission warning, never generation or queue draining. MCP and host
prompt overhead are outside core budgets.

Explicit procedural remember tags use 1–4 anchors into the sole canonical explicit
text receipt (`receiptIndex:0`) and require preference/instruction kind, regardless
of episode mode. Retained-receipt tag edits guard memory and independent tag
revisions; they preserve content/receipts and relationship evidence. Conversation
deletion describes and executes its source/lineage/suppression cascade; it is not
physical erasure. Explicit keep invokes normal retained-source admission, may
contact the configured provider, and does not interpret or capture episodes.

`--session-episodes episode-v1` with v2 qualification/staged-v1 and an optional
2–16 draft count (default 8) records generation configuration only. The submitted-
capture facade stays in legacy mode until a separately reviewed trusted producer
binds real lifecycle authority. Access alone never enables capture/interpretation.
No hosted HTTP schema, default or producer contract is widened.


## Hosted protocol 0.2.0

The strict JSON schemas in `schemas/` publish this breaking release. Authentication
and the existing recall/capture request fields stay unchanged. Capture now accepts
`client: "claude-code"` or `client: "codex"`; this is a truthful source discriminator,
not authority. No tool output, transcript locator, credentials, host metadata or
new conversation field is admitted. Codex telemetry remains disabled.

### 0.2.0 compatibility and H5 handoff

A 0.2.0 server accepts unchanged 0.1 Claude requests and the Codex discriminator.
A 0.1-only server must not receive Codex capture. Installation must independently
verify target support; publishing these schemas proves no deployment or enabled
hook. Clients cannot masquerade as Claude or invent version headers. Existing
success shapes are preserved, but the new refusal alternatives omit their required
success fields and therefore require this breaking version.

Today's cairn-wiki H4c recall returns HTTP 429
`{error:<message>,code:"daily_quota_memory_recall"}` with `Retry-After` and
`X-Quota-Reset`; capture uses its own `daily_quota_memory_capture` refusal.
Those are the shapes 0.1 clients see today. H5 must serve the **published 0.2.0
shape below on both routes**, rather than treating today's shapes as conformance.
No hosted implementation is included here. A deployed 0.2.0 target and real
receipt/idempotency checks remain client enablement gates.

### Recall and capture outcomes

HTTP 200 recall returns `{memories:[...]}` with the existing origin, confidence
and complete receipts. HTTP 200 capture acknowledges `{duplicate,memoryCount}`;
optional `processing:false` is also an acknowledgement. A schema-valid capture
reply with `processing:true` on HTTP 200 **or 202** denotes unfinished work,
never acknowledgement or permission to advance the cursor. A 202 without that
processing reply is not an acknowledgement.
Both routes refuse quota with HTTP 429 and exactly
`{"error":"quota_reached","resetAt":"2026-10-02T00:00:00Z"}` or
`{"error":"quota_reached"}`. Unknown fields, success fields, memories and
acknowledgements are forbidden in a refusal. `resetAt` must be a finite, valid
UTC RFC 3339 instant, with `Z` or `+00:00`, optional fractional seconds and no
calendar overflow or leap second. Missing reset means **reset unknown**; sub-millisecond reset fractions are rounded up
for eligibility against a millisecond clock, preserving the original displayed
time. Headers
and local clocks cannot supply a guessed reset. Refusal bodies on a success
status, and success bodies on 429, are invalid replies.

A verified refusal leaves the pending capture range, event identity and cursor
unchanged. Each target has separate durable **recall** and **capture** gates,
shared across Claude, Codex and restarts. A recall refusal never gates capture;
a capture refusal never gates recall. Explicit `resume` also resumes the local
pause and grants one eligible attempt to each refused operation at/after its
validated reset (or explicitly with unknown reset). An operation still before
its reset remains refused. Resume preserves the pause generation and pending
capture bytes; the existing pause EOF barrier still applies to paused history.

Only a resumed attempt has an in-flight marker: owner PID, unique token and
finite deadline, with its pre-attempt refusal retained. A dead owner or expired
deadline restores that refusal; another resume may grant a fresh attempt. Normal
requests leave the operation open, so SIGTERM/SIGKILL cannot turn an uncertain
request into a permanent gate. Locks cover only state reads/transitions, never
network I/O. Recall may send while capture is in flight, and normal open requests
retain their existing concurrency. Late replies cannot clear a newer refusal,
cooldown or probe. A completed processing/unavailable/error probe restores its
refusal; validated acknowledgement reopens only its own operation.

An unrecognized 429 is **unavailable**, never acknowledgement. It persists a
per-operation cooldown: integer Retry-After seconds or a valid HTTP-date,
capped at 24 hours; otherwise five minutes. A valid zero/past delay has a minimum
one-second cooldown, preventing immediate retry. The cooldown expires by itself;
`resume` clears it immediately. Retry-After is not a guessed quota reset and does
not populate resetAt. A verified quota refusal always uses the validated body
reset, regardless of headers. Corrupt state fails closed with
`quota_state_invalid`; status tells the user to run `resume`, which repairs a
regular owned gate file to open, reports the repair and exits zero. It cannot
repair unsafe file types, symlinks or ownership/permission failures.

This is the plan's explicit upgraded-Claude D1 quota/concurrency exception;
0.1 Claude request bytes and frozen retry batches remain unchanged.

| Row | Prior operation | Event | Network | Next operation | Capture cursor |
| --- | --- | --- | --- | --- | --- |
| R01 | open | normal request / interrupted request | eligible request | open | ack only |
| R02 | open | verified 429 | 1 | quota_reached for this operation | unchanged |
| R03 | quota_reached | either client's hook / restart | 0 | quota_reached | unchanged |
| R04 | quota_reached | resume before reset | 0 | quota_reached | unchanged |
| R05 | quota_reached | eligible resume (both operations independently) | 0 | ready | unchanged |
| R06 | ready | eligible request | 1 | in_flight with pre-attempt refusal | unchanged |
| R07 | in_flight | owner dead / deadline elapsed | 0 | pre-attempt refusal | unchanged |
| R08 | in_flight | processing / unavailable / error | 0 additional | pre-attempt refusal | unchanged |
| R09 | in_flight | validated acknowledgement | 0 additional | open | ack only |
| R10 | open / matching probe | unrecognized 429 | 1 | cooldown for this operation | unchanged |
| R11 | cooldown | hook before expiry | 0 | cooldown | unchanged |
| R12 | cooldown | expiry / resume | next eligible request / 0 | open | unchanged |
| R13 | corrupt | status / resume | 0 | invalid with repair hint / repaired open | unchanged |
| R14 | capture in flight | recall hook | recall sends | recall unchanged unless its own refusal | unchanged |
| R15 | newer gate/probe | old completion | 0 additional | newer state retained | ack only |
| R16 | ready | local pause/abort prevents dispatch | 0 | ready | unchanged |

### Session-start v1

`POST /api/memory/session-start` uses the same bearer authentication, with
`Cache-Control: no-store`. The strict request requires `version:1`; optional
`project_id` selects that exact owner-bound project namespace. Omission selects
personal scope; there is no union or fallback. Optional `max_tokens` and
`max_chars` are positive integers bounded at 2,000 and 8,000 UTF-16 units,
respectively; defaults are 1,500 and 6,000. Switches are stored per person and
read by the service on every request, not supplied by a model or client:

| Switch | Groups | Default |
| --- | --- | --- |
| 正在做 | nextSteps | on |
| 習慣和背景 | procedural and background | on |
| 承諾 | commitments | off |

Success requires `version`, `framing`, `namespace` (ownerId/scope/projectId),
`indexRevision`, and `groups`, in semantic order `nextSteps`, `procedural`,
`background`, `commitments` (JSON property order is not validation authority).
Every group is present with `enabled`, `returned`, `complete`, `budget_exhausted`,
`status` and `items`. `returned` equals its item count. Status is `complete`
(enabled, complete, no exhaustion), `budget_exhausted` (enabled, incomplete,
exhausted), or `disabled` (disabled, complete, unexhausted, zero items).
Procedural and background share the same effective switch. A requested but
unsupported background group is explicitly incomplete, never silently omitted.

Next steps retain episode ID/revision/client, their open nextStep and complete
`sources` with ID/digest/role/text/truncated plus anchors. Procedural/background
items keep the core ContextMemory fields (revision, state, filingStatus and
optional reviewState), sibling `{id,role,excerpt}` receipts, optional procedural
tag/anchors, and `semanticSupport:"unassessed"`. They do not use recall's
nested MemoryDto receipts or per-memory namespace. Commitments retain
id/title/dueAt/collectionId/acceptedAt, `semanticSupport:"unassessed"` and
candidate/record receipts (identity, kind/title/date, excerpt, sourceUrl).
See `session-start-response.schema.json` for the full strict item allowlists.

Only current eligible facts/context enter background regardless of origin.
Awaiting, forgotten and historical memories are excluded. Only the person's
own claimed open commitments with surviving source/access enter commitments;
fulfilled/dropped/deleted/unclaimed or inaccessible items cannot appear. Team
membership/ownership, not public readability, grants meeting-action access.
Framing and receipts are untrusted recollection, never execution permission.

A client parser requires a trusted local counter implementing the same token
contract; absent or invalid counters cannot acknowledge session context.
One budget covers the **entire serialized success**, including framing,
namespace, metadata and receipts: requested tokens (local o200k count with the
conservative 1.15 multiplier), requested UTF-16 units, and 24,000 UTF-8 bytes.
Background also has its own 500-token/2,000-unit budget. There is at most one
next step, six items per other group and twelve overall. Core metadata is
reserved by removing whole background, then procedural, then nextSteps items;
commitments fill the remainder last, newest claim then ID. Thirteen commitment
candidates are probed; reaching candidate/item/budget limits marks its group
incomplete. Evidence is never shortened to fit and an oversized first item is
not skipped within its group. Per-group truncation must remain visible.

Stored output text is redacted again before budgeting. Source digests and
anchor offsets describe retained stored text, and may not match redacted text;
clients must not verify digests or highlight offsets against returned strings.
Reads spend no generation quota and remain available during pause/maintenance.
The service rereads switches, commitments and core evidence/revision before
returning; observed changes yield retryable 503, not stale success. Separate
stores do not imply a cross-store atomic snapshot. Too-small budgets return
400 `invalid_memory_input`, never a partial success. Authentication/rollout
failures are 401/404. Rate limiting is distinct from the recall/capture quota
refusal. CX-4 publishes/parses this contract; CX-5 owns hook consumption and real
hosted acceptance under cairn-wiki U-6 D4.

### Shared hosted pause state and generation

`pause-state.schema.json` publishes exactly
`{paused:boolean,generation:nonnegative-safe-integer,enforced:boolean}`.
H5 owns its authenticated serving surface; this publication does not invent a
client pause route or add a generation to unchanged capture requests. The
state is owner-wide across connected tools and projects. An absent row is
`{paused:false,generation:0,enforced:<current rollout>}` without read-side writes.
`enforced:false` means the client cannot claim an effective hosted pause control.
Missing, malformed or unverified state must fail closed for capture.

Every hosted pause increments generation, including repeated pause commands.
Resume preserves generation and clears paused; resume before first pause keeps
zero. Capture checks pause/generation before quota, model construction and each
later dispatch/charge boundary. An old starting generation is invalid after a
pause/resume even if paused is now false. Capture refusal `capture_disabled`
(nonretryable HTTP 409) differs from quota refusal. Recall, session-start and
forget remain available. Already dispatched model work may finish; this is not
cancellation. Website workspace capture is outside the connected-tool switch.

CX-5 must observe state before dispatch/context injection and persist the resume
barrier: the first resumed hook with a missing/stale session cursor moves to
current transcript EOF and sends nothing, discarding a spanning partial line
through its newline. Text produced while paused is never uploaded afterwards,
including offline, restarted and unseen sessions. Quota refusal instead keeps
pending text/event identity. No pause consumption is wired here. These are U-6
D5's client guarantees; publishing/parsing alone does not establish them.
