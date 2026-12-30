# Architecture and repository boundary

See the [delivery roadmap](plans/delivery-roadmap.md) for remaining work,
delegation, acceptance gates and the public-core/hosted migration sequence.

The [memory architecture alignment](plans/memory-architecture-alignment.md)
records the agreed target: the same public engine owns Raw/Source, Memory and
private Knowledge Card lifecycles, provenance, invalidation and typed bounded
reads, including Memory/Card MOC mapping. Products own UI, publication,
destination governance and answer rendering, and reuse this engine. Full Raw
and Card contracts are not shipped; technical-contract owner review precedes
implementation. This planning addendum preserves the reliability gates and raw
policy, and does not change current hosted behavior or product UX. Standalone
does not require hosted Cairn services; model providers remain injected choices.
The draft [three-layer engine contract](plans/three-layer-engine-contract.md)
specifies proposed lifecycle, provenance, typed reads and standalone acceptance
for owner review; its APIs and retention choices are not approved implementation.

Cairn Memory is moving toward a shared open-source memory core. The public
repository now includes local storage and injected capture/recall orchestration
(`core/`). The deployed service remains unchanged until a separately staged migration.

```text
Claude Code
  ├─ UserPromptSubmit hook ── POST /api/memory/recall ─────┐
  ├─ Stop / PreCompact ───── direct stdin pipe             │
  │                           └─ detached worker            ├─ compatible service
  │                                └─ POST /api/memory/capture
  └─ MCP tools ───────────── /api/mcp ─────────────────────┘

This public repository                    Cairn.ink private application
  plugin + marketplace                      authentication
  transcript allowlist                      extraction and ranking
  local redaction                           persistence and quotas
  project identity                          billing and operations
  protocol schemas                          hosted UI
  conformance tests
  local SQLite store (not yet connected to the plugin or hosted service)
```

## Source-of-truth rule

This repository owns plugin behavior, marketplace packaging, public wire schemas, and compatibility documentation. The private Cairn.ink application owns its implementation of those contracts and runs its own conformance tests; it does not maintain a second plugin copy.

`core/` is the reusable public memory implementation used by the local host
adapters. It contains no account system, model client, HTTP/MCP
server, or telemetry. Its exact-namespace JavaScript API is documented in
[Local store](local-store.md); it is not the hosted wire contract. Public source
is authored independently of private application code and reuses the already
public redactor. The hosted implementation is unchanged in this milestone;
the optional model and local MCP adapters now use this same core. A
behavior-tested hosted migration remains a separate step, not a permanent second
engine per host.

The [S2a contract facade](storage-contract.md) shares this store's transactions
and mutation helpers; it adds model-free lifecycle/inspection contracts, not a
second database engine. [S2b](moc-placement.md) adds persisted MOC organization,
bounded maps and an injected classification port over that same runtime. No model
provider or MCP adapter is bundled. No private source, prompt or fixture contents
are copied into these slices.

The [asynchronous topic reader](topic-overview.md) supplies owner-bound Memory
MOC metadata through a fixed read-only Worker over the same store and index
authority. It uses bounded physical traversal and short deferred snapshots;
it has no model/counter, second index or admission gate. Its ephemeral cursor
state does not change model-facing `map` or authorize product enablement.
Its explicit schema 29 compatibility is a read port over existing Memory/index
authority, not a new Raw source read grant, migration or second engine.

[S2c](fetch-recall.md) adds bounded fetch/recall to that same runtime. Recall
uses injected selection/ranking adapters and an authoritative final read;
no model provider or network host is bundled. The released plugin is unchanged.

[Admission claims](admission-claims.md) add guarded inferred commits and replay
coordination to the same transaction runtime. Extraction orchestration remains
separate from storage transactions. [Capture](capture.md) now composes these
methods with an injected extractor and trusted receipt construction. No private
source or hosted path is migrated by these methods.

[Conflict hints](conflicts.md) add revision-bound, attributed assertions to that
same admission transaction. Every memory revision mutation invalidates incident
links, including the legacy facade and filing transitions. No second engine or
semantic contradiction detector is introduced.

[Index rebuild](index-rebuild.md) stages bounded validated organization
projections and atomically switches their authority. Normal mutations maintain
the active projection in the shared transaction; readers still validate current
memory identity and revisions. Rebuilding is not a second classification engine.

[Recall continuation](recall-continuation.md) adds bounded next-page traversal
and receipt prefixes without changing the final authoritative snapshot. The
[operation inventory](plans/core-contract-inventory.md) distinguishes tested
source contracts from provider, standalone MCP and commercial migration gates.

The [optional OpenAI adapter](openai-provider.md) lives outside core with isolated
dependencies. It supplies the existing model ports, local tokenization and
provider framing checks, not a second engine. Alongside offline HTTP fixtures,
an opt-in [synthetic live lifecycle](plans/live-provider.md) has passed. The
isolated [local MCP host](standalone-mcp.md) and [install artifact](install-artifact.md)
also use this same core. Installed stdio acceptance includes an actual-provider
recall after a fresh process restart, with source verification and forgetting.
General semantic quality remains a separate gate: the frozen full suite still
fails source support. These protocol/lifecycle results do not establish release
readiness or universal client compatibility.

A public protocol change lands here first with a schema and test. Hosted support can ship before or with the corresponding public release, never after a client begins depending on it.

## Trust boundaries

The plugin is the only component allowed to read a Claude Code transcript. It parses an incremental byte range and emits only allowlisted user/assistant text. It redacts locally before constructing the network payload.

Stop and PreCompact synchronously pipe session id, transcript path, working
directory, a content-free control generation, the hook's name and, when they are
known, the transcript's size, the id of the prompt and a hash of the last answer to
a detached worker, close the pipe, then return. Assistant text present elsewhere in the hook event is
discarded. The handoff is never written to a queue file or added to the worker
environment. This keeps response latency low and lets capture finish when the
session ends. Before starting each request, the worker
checks the pause generation under the control lock; waiting workers cannot
cross a pause/resume boundary and upload the previous generation's history.

The service authenticates the user, applies defense-in-depth validation and redaction, extracts durable memories, and enforces ownership on every recall or deletion. An inferred Memory and its Source Receipt commit atomically.

Private Memories and governed shared knowledge are different aggregates. Automatic capture has no team/community scope. Sharing is a future explicit human action, not a hidden side effect of recall or capture.

## Distribution boundaries

The hosted Claude Code plugin still uses Node.js built-ins and native plugin
distribution; it has no additional npm distribution channel. Its behavior and
release channel are unchanged.

The local core/MCP preview has a separately generated, npm-installable archive.
Its explicit file allowlist copies the checked-in runtime into temporary staging;
that generated artifact is not a second maintained engine. The preview manifest
and root contributor package remain private, and nothing is published to npm.
Installation retrieves pinned dependencies; no public `npx` command, remote
connector or named-client chat integration is implied. The third-party
[Hermes native provider preview](hermes-memory-provider.md) now has actual
MemoryManager lifecycle and model-backed sourced-recall evidence. Interactive
agent tool selection, other host versions and general semantic quality remain
separate gates; no upstream listing or endorsement is implied.


### Hosted protocol 0.2.0 handoff

The shared hosted transport validates distinct acknowledgement, processing,
quota-refusal, unavailable and error outcomes. Its owner-private target gate
coordinates separate recall/capture gates across paired clients. Short locks
cover state transitions only. Verified quota refusals persist; unrecognized 429
starts a bounded cooldown. Normal retries survive interruption; resumed probes
use stale-safe owner/deadline markers and one permit per operation. The distributed Claude plugin uses this same bundled code.
Capture advances only on a validated acknowledgement. Claude's 0.1 request
payloads remain unchanged under the explicit quota/concurrency D1 exception.

[Protocol 0.2.0](protocol.md#hosted-protocol-020) also publishes and parses the
session-start groups/receipts/combined budget and hosted pause state/generation.
CX-5 owns lifecycle consumption and the resume EOF barrier; H5 owns hosted
serving. No hosted/service code or client hook enablement is delivered here.
The local automatic-capture connection remains LAC's separate work.

### Trusted local capture controls

Explicit public Raw construction also selects optional schema 29 and exposes
trusted local `getLocalCaptureControl`/`setLocalCaptureControl` methods. These
content-free exact-store/owner/namespace/client controls share the registration
and publication transaction domain. The optional frozen `localAuthority`
startup snapshot is validated before host policy/sealing, after sealing and
at registration; it cannot refresh itself after settings changes. Persisted
consent bindings fence ordinary/staged admission and the recorded episode
watermark at attempt start and commit, even through a later unmanaged caller.

Automatic interpretation consent, Raw disclosure acknowledgement and the
per-client Raw saving switch have independent meanings. Notice/saving changes
do not cancel eligible admitted interpretation; consent revocation does. No
serialized capture field, MCP tool, hook, provider or setup path acquires these
trusted setters. See [the local guide](raw-local-journal.md#durable-local-authority-b2b).

### Opt-in local one-shot adapter

The private artifact also includes `adapters/local/cli.mjs`, an explicit POSIX
process for one already selected/redacted capture-v2 request. A private fixed
configuration supplies the existing store and frozen managed authority; stdin
cannot grant consent or select a different owner, client, scope or provider.
The adapter invokes the same `captureRaw` source-bound-v2 engine and existing
OpenAI baseline, not a second interpretation or storage implementation.

The product runtime-usage guard shares durable daily port-invocation counts and
concurrency across both clients for the same store/target and usage root.
Local planning/replay/continuation needs no key or permit; actual model ports
use a lazily selected environment key. Dispatch and every HTTP request recheck
consent, independently of Raw notice/saving. A slot remains owned until the
underlying invocation settles or a dead process is recovered. This is a count
limit, not a dollar budget or cancellation/refund guarantee.

The CLI validates truthful bounded acknowledgements and does not equate retained
Raw with completed interpretation. It never installs hooks, writes a producer
cursor, changes controls, enables MCP capture or alters hosted/v1 routes. Setup,
outer host-worker supervision and complete installed local V1 remain separate.
See [configuration, replies and limits](raw-local-journal.md#local-one-shot-adapter-b3).
