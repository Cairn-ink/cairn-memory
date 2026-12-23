# Codex installed runtime and capture building blocks (CX-5)

Installer 0.6.3 wires the hosted runtime for format-qualified **Codex CLI / app-server** on
Linux/WSL. It installs four user-level command hooks, a private versioned runtime,
browser memory-scoped credential, adopted/shared project identity and endpoint
policy. Publication is a separate release step. See [setup, qualification and gates](../../docs/codex-setup.md).

`entry.mjs` owns exit-0/no-log automatic failures and process deadlines:
750 ms for Stop/PreCompact, 2 s for session startup, 3.0 s for prompt submission,
and 62.5 s for a detached worker. Prompt recall has a 2.5 s fetch deadline inside
a 4 s host timeout; startup and imports count against its process-clock cap.
It dynamically imports the runtime so missing/corrupt modules also fail quietly.
Only vetted context JSON (including a fixed SessionStart `systemMessage`
when automatic memory has stopped) or capture `{}` may reach stdout. The bounded output
write has its own 50 ms flush deadline; worker stdout/stderr are discarded.

A Stop or PreCompact hook writes how far its worker may read. When it cannot do so within
500 ms from the start of the process, because the disk is slow or a worker of the same
session is still sending an earlier turn, the hook hands its worker the facts as they are
now, without content: the pause generation, the conversation, and the identity and size of
its file. The hook goes on with its own write until its time is up. The worker checks the
installation and the pause generation when it starts, repeats the pause, source and binding
checks under the session's lock, and checks once more before it sends. It releases the text
only of that file and up to that size, and sets no boundary. After a pause, an end of the
installation or a new generation it sends nothing and moves nothing.

`installed.mjs` reads owner-private installation/credential state, checks the
current binary on every invocation and verifies binding/policy. Stop/PreCompact
foreground work is local only: no credential read or pause-state request. A
closed stdin handoff carries byte range/binding and LOCAL generation metadata,
never source text, credentials or hook extras. The worker observes enforced
hosted pause, preserving generation/EOF barriers and rechecking before dispatch. Worker/version
children receive a closed environment without Node preloads, proxies or plugin
tokens. Npx cache paths are never installed as commands.

The frozen creator qualification accepts 0.157.1, 0.160.1, 0.161.0 and 0.162.0 flat paginated
`cli`, `vscode` and `exec` JSONL. `vscode` is the source the app-server records for every thread
it starts; since 0.160 the interactive TUI runs on the shared app-server daemon, so TUI sessions
carry it. The app-server writes each client's self-declared name as `originator`, so automation
also records `vscode`. Capture and recall treat a `vscode` thread as interactive only for the
originators `codex-tui` (TUI), `codex_vscode` (VS Code extension) and `Codex Desktop` (desktop
app); any other or missing originator is gated like `exec` and needs the exec opt-in. The 0.160.1 fixture is derived from the installed binary’s schemas, embedded hook
wire schemas, native synthetic UserMessage transcript and serde/type evidence;
no successful model assistant response was observed. 0.161.0 has schema-only synthetic evidence. Unqualified versions/layouts,
fork/subagent metadata and other sources fail closed. Binary and fixture hashes are frozen
in `test/fixtures/format-evidence-0.160.1.json`. Reproduce schema evidence with
`scripts/qualify-codex.mjs <native-binary> <new-private-dir>`.

`hosted-lifecycle.mjs` adapts the protocol 0.3.0 transport to CX-3’s capture
worker, retaining processing/quota/uncertain ranges. Endpoint server quota and
local pause remain shared; the installer daily cap/concurrency policy applies
only to Codex workers. Claude hooks retain their released behavior; only status
adds best-effort policy/pause availability diagnostics when a policy exists. `SessionStart` establishes pause EOF boundaries;
no startup context is acknowledged without a qualified local o200k counter.
A session's first observation is its EOF boundary in every root. `UserPromptSubmit` is an
observation: Codex materializes the rollout and runs that hook before it records the prompt,
so a new session's first turn falls after its boundary. `tripwire.mjs` keeps the legacy
`paused` path as a dangling symlink to `.paused-tripwire`, so a pause made only with that
marker leaves a trace after it is deleted. Cursors record the arm token in
`codex-tripwire.json`. A broken tripwire is re-armed with a new token, and every Codex session
starts again at its next hook. Codex never writes control.json.

The UserPromptSubmit recall port redacts/bounds queries, hashes the host session
identity, rechecks hosted/local generations before dispatch and injection, and
uses one 3.0 s process-clock signal and a 2.5 s fetch deadline. `context.mjs` quotes bounded complete entries/receipts under
a fixed trusted untrusted-data preamble and rejects execution/authority attempts.
The installed context gate follows the actual running host’s binary-identity format verdict,
using the delivery format covered by the A7 pinned-host adversarial evaluation
([results](../../evaluation/codex-a7/RESULTS.md)). Pending or changed formats do not call recall
or inject. The owner-private `prompt-recall.json` kill switch beside the
installation (`prompt-recall-off|on --client codex`) disables injection; a missing
file means on, and an unreadable/unsafe/malformed file means off. It is read before
recall and again as the last step before context is returned, so switching off
during an in-flight recall injects nothing. Startup context
stays independently disabled.

The lower-level `hook.mjs` seam remains usable by CX-3 synthetic callers, with
no implicit network transport, credential read or registration. The installed
launcher supplies those responsibilities explicitly. The hook conversation ID is
`session_id`; no model-derived alias or old-session discovery/drain is allowed.

`prepareCapture(binding)` durably freezes a content-free pending manifest before
launch. `runWorker(binding,{transport,guard,mode})` revalidates the supplied source
and manifest under the cursor lock and covers one bounded read window. A launched
worker (`byteEnd`) goes on window by window, each under its own lock, to the file end
that the last hook saw. All its windows share one 60-second deadline; what is left
waits for another launched worker or the next hook. A binding consists of the resolved private
root, opaque target/project IDs, authorized session ID and that invocation's
source path. Bindings come from the launcher, never conversation content.
Sources are supplied anew on each invocation; no old-session discovery/drain.
The source reader currently requires Linux fd-relative nonsymlink traversal;
other platforms report `source_platform_unverified` until qualified. Cairn state
is private 0700/0600. Host-owned transcript directories need not have Cairn modes.

Codex state is `codex-cursors/<hash>.json`, never Claude's `sessions/`. It holds
opaque identity, epochs/digests, finite coverage counters, pending byte/batch
boundaries and event IDs. No path, raw session ID or source text is stored.
Acknowledged and reason-skipped byte counts conserve the offset; truncation and
unknown final tails remain visible. An authorized later hook may retry the same
pending range. Losing that source ends in `source_unavailable`; a new session
cannot recover it. Replacement/truncation/mutation/path changes establish EOF
with a gap. A changed project binding (including resume in another cwd) creates
a new EOF epoch with `binding_changed`; old text is never sent under the new
project. Pause-generation changes establish EOF and discard spanning lines.
Only a hook, or a call without `byteEnd`, records these changes in the cursor. A
launched worker that meets one stops without writing it.
A frozen handoff whose binding differs from the current cursor returns
`superseded` without changing that cursor. It cannot switch a resumed session
back to its old cwd or skip the resumed project's first turn.

The injected transport must provide idempotent admission by event ID, return an
exact `{status:'complete'|'duplicate'|'empty'|'processing', eventId}` descriptor,
honor AbortSignal and expose synchronous `terminated()`. The internal refusal
descriptor is `{status:'refused', code:'quota_reached', resetAt?: epochMs}`; this is
adapted from the public quota reply; it is not a new wire schema. Unknown replies stop automatic
retry. Lost replies replay stable IDs; uncertainty is never acknowledgement.
The `invalid_reply` latch survives project changes and SessionStart; the
documented explicit stopped reset/repair remains required.
The shared guard must be supplied for every call. A model that ignores abort
retains its reservation until confirmed termination. Local uncertainty has a
125-second not-before fence; only later authorized hooks retry, never timers.

Corrupt cursors fail closed during automatic work. With workers stopped, restore
a trusted private backup or use the explicit EOF reset below. Reset also recovers
a changed binding, unsupported format or corrupt JSON, with an authorized readable
source; unsafe ownership/permissions still refuse. For a stopped cursor,
`resetCapture(binding,{hostsStopped:true,confirm:true})` deliberately establishes
EOF and records `state_reset`. This
does not replay old bytes. Runtime-guard corruption similarly needs a trusted
backup; unknown reservations need verified termination. Explicit quota resume
cannot clear global pause, known reset/daily caps or grant source access.

Run the new suites with an explicit synthetic HOME, worktree TMPDIR/npm cache:

```sh
node integrations/client/testing/run.mjs integrations/codex/test/*.test.mjs \
  integrations/client/test/runtime-usage.test.mjs \
  integrations/client/test/runtime-policy.test.mjs
```

The worker table generates 37 cases; the usage policy table generates ten cases.
Both reject misspelled facts and assert every result column with a closed vocabulary.
Mutating any result cell, even to another valid value, must fail its test.
The seeded history oracle and exhaustive durable-write interruptions supplement
those examples. No real host, subscription, credentials or session files are used.


Cursor v2 uses HMAC-SHA256 for transcript anchors and pending ranges, derived from
owner-private 0600 `codex-digest-key` under the bound 0700 state root. That key is
never stored in the cursor/handoff or sent. Existing v1 cursors deliberately start
a new EOF epoch with `digest_migrated` on the first authorized source read; their
old pending text is skipped with that recorded reason. Missing sources retain the
unresolved migration/gap until an authorized source returns. Lost digest keys
cause a detected digest change and an EOF gap, never an old-text replay.
For a corrupt owner-private key, the same stopped `resetCapture` recreates it
and records `digest_key_reset` in a new EOF epoch. It first publishes an EOF
intent without an anchor, then replaces the key and publishes the keyed anchor.
Repeating reset after any interrupted write completes that same epoch/reason;
automatic workers do not dispatch while its intent remains incomplete. Existing
v2 cursors gain the new reason counter as zero on read, conserving their bytes.

Quota replies persist a closed reset/latch intent before touching the shared usage
latch. Lock/persistence failure remains `quota_reached`; later hooks retry the
latch before dispatch. The shared policy is staged for the next UTC window, and
only daily-cap refusal becomes automatically eligible on the next UTC day.
An unconfigured refusal guard does not mark that intent latched. Installed
clients supply named policy declarations to the shared guard; disagreement
refuses with `policy_conflict` until installer repair aligns them.


Round 3 installer corrections: the node-upgrade test uses the running Node and a
private second-node shim, with no machine-specific executable paths. Pairing
accepts stable `>=0.1.2 <1.0.0` plus the native `pairing_record` capability, including
0.3.1 and future patches; current plugin metadata is covered by a compatibility
regression test. Standalone reruns disclose target retention and uninstall/setup
steps instead of silently implying a new pairing.

`uninstall --client codex` now unpairs completed and pending bindings under the
shared setup lock. It clears Claude's native pairing option, retains Claude's
root/key/fingerprint history and local pause, and checks enabled resolution before
reporting success. Recovery failure returns exit 1, cleans Codex credential/state,
and supports retry without another grant. Unsafe optional policy paths are reported
and skipped; cleanup never follows their symlinks. Claude status reports only an
observed endpoint problem, with its timestamp, rather than treating a fresh or
stale healthy observation as unavailable. Capture's strict H5 guard is unchanged.

## Format re-qualification

`qualification.mjs` compares eight embedded command schemas and the relevant
app-server definitions, including transitive `$ref` content/phase/delivery/trust
types and serde marker presence. Native 0.161.0 matches 0.160.1. Native 0.162.0
adds `MessagePhase.partial_answer`, supported as stable independent text. Offline
binary thread/searchOccurrences SQL UNION ALLs partial items and the turn final
item as separate indexed content; seeded history readback validates serialization
only, not whether model text repeats. capture sends each once from item_completed, excluding starts/deltas and
mirrors. An interrupted turn can retain completed partials, but never unfinished
text. Unknown phases fail closed. Both capture and recall are format qualified;
the eight hook schemas are unchanged. The seeded assistant records are not model
outputs or a new A7 campaign. Frozen fixtures, native readback and hashes record
the evidence; `scripts/probe-codex-phases.mjs` reproduces seeded readback without
turn/start. The SQL excerpt is pinned to its native ELF byte offset and hash.
Unknown versions with identical evidence are accepted and cached by binary
identity; changed evidence stays closed with an explicit status message.

Hooks detect the closest native Codex ancestor through `/proc` and distinguish
`app-server` from CLI. They only stat identity/read a private verdict; no schema
subprocess or binary hashing blocks a hook. Pending qualification schedules one
background probe and withholds automatic work. The first turn after setup or after an
update of Codex does not wait for this first probe: `UserPromptSubmit` records the
content-free boundary of its session, and the hook at the end of the turn starts a worker,
which waits up to 30 seconds for the verdict before it opens the conversation. The boundary
carries a token for that binary alone (`armWhileChecked` in `worker.mjs`). It is void when
the first probe ends without a pass, when a hook finds it abandoned after ten minutes, when
another binary passes, and after a pause or a new generation; the next hook then sets a new
one. By default, exec runs get neither. A probe without a pass leaves an empty `<identity>.failed` next
to the verdicts, also when `status` or setup ran it (not in a dry run), because the screen
then says that memory is paused; it makes every such boundary of that binary void. Setup
removes these files. Setup/status also qualify outside
the hook hot path, in disposable HOME/CODEX_HOME with no model calls. Detached workers
re-check the originating binary’s identity/verdict before capture. Unknown rollout
creators require trusted current-host or current-policy cached creator format
evidence; arbitrary version strings cannot open the parser.

Recall’s safety comes from filtering, untrusted framing, quoting and the model.
A7 must run again if additionalContext delivery/placement changes. Evidence
comparison follows delivery references where exposed; native placement hidden
from schemas still requires separate verification when a change is discovered.
The prompt-recall kill switch remains unchanged.

Unseeded rollout creators can use any private cached qualified verdict under the
current known-format policy, even after the creator binary is updated or removed.
A version-only refusal returns retryable `creator_unqualified` without latching
`unsupported_format`. Existing unsupported_format cursors lack a recorded cause, so they stay latched
until an explicit stopped-worker reset. Genuine format latches survive pause,
resume and SessionStart; later Stop hooks return before reopening the transcript. Host verdicts continue to bind to the running binary identity.
Status reports pending or failed probes with a retry hint, and changed formats
with a plugin-update requirement; wording is neutral about version age. Status without a valid
installation only reads cache and does not generate schema or create cache state.
The A7 installer primes the actual native verdict in its disposable home before
the first prompt, without modifying runtime qualification gates.

## Native format evidence

The five-marker profile and thirteen distinct fingerprints cover native
0.160.1–0.180.0 snapshots, the test build 0.180.0-alpha.28, and nine test builds
from 0.171.0-alpha.13 to 0.180.0-alpha.5 that the VS Code extension carried.
Frozen historical fixtures are unchanged. Test
loaders replace only their marker arrays. The registry change invalidates
both old qualified and old changed verdicts. An observing hook schedules
qualification and stays closed; later eligible hooks run after success.
The seeded creators include the [29 tested versions](test/fixtures/answer-fields.json)
from 0.167.1 through 0.179.0 and those test builds.
Replies that the service hid, blocked or replaced are not saved.
If an older writer omits the mark, the reply looks like an ordinary answer.

[The native probe](../../scripts/probe-codex-rollout.mjs) enforces a fresh
loopback-only network namespace before native execution. Each of 0.163.0,
0.164.0, 0.165.0, 0.166.0, 0.167.0 and 0.167.2 passes final, two turns,
interruption, partial/final, resume, dynamic-tool lifecycle, trusted hooks,
context inventory and hook-origin recall placement. Each makes 13 mock
requests and zero real provider calls. Local compaction and continuation also
pass. Hook execution is proven by native app-server notifications; none
persists hook lifecycle rollout rows. All produced rollouts parse without
unsupported formats.

The canary remains in a developer message after the submitted user input and
outside canonical captured messages. A placement change still requires A7
re-evaluation. Dynamic-tool replacement and security-risk rows were not
produced. The accepted exception admits top-level `dynamic_tools_updated`
and excludes its tool definitions before payload inspection. No event, item
or content discriminator is widened from binary strings alone.

[The generalized seeded probe](../../scripts/probe-codex-seeded-readback.mjs)
separately checks synthetic partial/final, interruption and unknown-phase
readback. The historical 0.162.0 probe stays byte-identical. Per-host
`native-evidence-<version>.json` manifests in [test fixtures](test/fixtures/)
record script hashes, native exits, mock counts, discriminator inventories,
absent types, raw/normalized rollout hashes and `modelCalls: 0`.
The [freezer](../../scripts/freeze-codex-rollout.mjs) replaces paths with
placeholders and noncanonical native context prose with synthetic text.
The engine is unchanged from 0.6.2 except the three Codex format qualification
modules. EOF boundaries, pending batches and permanent format latches are
unchanged; qualification does not reset old sessions.
