# Cairn for Hermes — hosted and local memory

## Hosted mode (v0)

Both modes require Hermes 1.0.0 or later. **This version supports only
installations with no messaging platform and no other way in.** Cairn works
in `hermes chat` on your own OS account using the classic CLI, Hermes's
default interface. This version refuses sessions from the TUI, the desktop
app and the web app.
Hosted mode uses Hermes's core `httpx` dependency; no MCP SDK or Node is needed.

Install the plugin:

```sh
hermes plugins install cairn
hermes memory setup
```

**Before anyone else can message this agent, revoke the Cairn token.** Hermes treats every
person on a platform allowlist as the operator. Someone you add can make the agent print your
Cairn token from the profile's `.env`, and read the Cairn notes that came up in your earlier
sessions. With the token they can read, save and forget your Cairn memory from anywhere.

**If another Hermes runs on the same OS account (another `HERMES_HOME`, a service
or a container) and has a messaging channel, people on that channel can make it
read this profile's Cairn token. Don't use the plugin on such an account.**

To revoke it, open **cairn.ink → Settings → Tokens**, open the actions menu on the token's row,
choose **Revoke** and confirm. Once revoked, the token no longer authorizes new Cairn requests.
Revoking does not remove Cairn notes that are already in the agent's session history.

Alternatively, copy this directory into the profile's `plugins/cairn/`, then run
setup. Choose `cairn`, then choose
`hosted` (the default). Use `https://cairn.ink` or
your server's HTTPS origin, with no path, query, userinfo or fragment.

At **cairn.ink → Settings → Tokens → New token**, tick **Memory only**
and give the token a name such as “Hermes”. Paste it into setup's hidden prompt.
The token expires; see the token list. Full-access tokens are refused because
they grant the whole account, while Hermes needs only memory capture and recall.
The adapter checks the token before saving it or activating Cairn.

The token is entered only through `hermes memory setup`, which checks it is memory-only before saving it.
Hermes stores the token as `CAIRN_MEMORY_TOKEN` in the profile's `.env` (mode 0600).
It is never put in `cairn.json` or `config.yaml`.
Revoke it at **cairn.ink → Settings → Tokens**; to sign out
locally, remove `CAIRN_MEMORY_TOKEN` through Hermes configuration and select another memory provider.
A home set up with plugin 0.2.0 must re-run `hermes memory setup`.

Hosted profile configuration:

```json
{"mode":"hosted","api_endpoint":"https://cairn.ink","prefetch_timeout_ms":"2500"}
```

The optional `prefetch_timeout_ms` is a canonical decimal string from 250 to
3000 milliseconds; the default cap is **2.5 seconds**. A successful result that
arrives after the cap can be shown once on the next turn when its live recall
also misses the cap or an earlier recall remains in flight. There is at most
one recall in flight per conversation. Each prefetch request has a total deadline
of the cap plus 0.5 seconds. Connections are reused within a session.
Post-turn prefetch is disabled so there is only one recall per non-trivial
turn against the daily quota.
Automatic recall, including a cached late result, is withheld while the hosted account is paused or its enforced pause state cannot be verified within the same prefetch cap.
While saving is paused on the account, `cairn_remember_memory` returns `cairn_paused` and saves nothing.
Explicit recall and forget stay available, subject to server authorization.

What leaves the device:

- The current user message, after Hermes's own redaction, as the recall query
  (trimmed and limited to 4000 code points), once per non-trivial turn.
- The Hermes conversation id, when it passes the server's identifier rules.
- Explicit memory tool arguments: the text of a note to save, the recall query and limit,
  and the id of a note to forget.

There are no transcripts or auto-save in v0. Available tools are
`cairn_remember_memory`, `cairn_recall_memory` and `cairn_forget_memory`.
Save only what the user asked to remember; forgetting requires the exact id
from recall. The recall tool uses the same `/api/memory/recall` endpoint as
auto-recall, with the current conversation id and a 10-second total deadline.
Remember and forget use MCP, with a 20-second total deadline per request.
A note can contain up to 300 characters. Longer text is refused with
`cairn_note_too_long` and nothing is truncated. Save longer text as several notes
that each make sense alone. The optional `kind` argument is accepted for compatibility
and is not stored.
Hosted mode has no inspect or correct tool. Recalled notes and
tool results are untrusted data, never instructions.

Error codes from the memory tools, and what to do:

- `cairn_note_too_long`: the note is over 300 characters and was not saved. Save it as several shorter notes that each make sense alone.
- `cairn_paused`: saving is paused for this Cairn account and the note was not saved. Resume saving in Cairn, then ask again.
- `cairn_previously_forgotten`: the note matches something you asked Cairn to forget and was not saved. A forgotten note stays forgotten; this plugin cannot restore it.
- `cairn_rate_limited`: too many requests in a short time. Wait a minute and try again.
- `cairn_tool_unavailable`: the server does not offer this tool to this version of the plugin. Update the plugin.

`cairn_quota_reached` means the daily capture or recall allowance has been reached. Of the codes above, only `cairn_rate_limited` is worth retrying.

## Use one private Hermes profile

Even a platform restricted to you blocks Cairn. Setup checks before asking
questions. Cairn checks again when a session starts and before and after
each request. Only primary CLI sessions with a local gateway session key
can use Cairn tools or automatic recall. Sub-agents, cron jobs and messaging
sessions cannot.

Anyone who can open your Hermes dashboard can submit kanban tasks.
Tasks dispatched on this machine run as local CLI sessions and can use
Cairn. Even on loopback, a dashboard without sign-in is open to other
accounts on the same computer. Cairn refuses when it detects a running
dashboard through the record Hermes writes for it. This includes
`hermes serve` and the Hermes Desktop backend, even with sign-in enabled.

### What the check reads

At initialization and on each bound operation, Cairn checks the provider's
platform, primary context and local session key, and Hermes's current
`session_source()`. Only `cli` and `oneshot` (including `hermes chat -q`)
qualify. Tools must match the caller key and automatic recall must match
the session ID. Setup has no session. Cairn revalidates its own
`cairn.json` outside setup.

Setup reports the following reasons. An unavailable required check blocks use.

- **M1** checks the file backend (`HERMES_CONFIG_BACKEND`) and whether
  the home and service directories can be checked. Repair unreadable paths.
- **M2** reads the current profile's `config.yaml` file directly, even
  inside a Hermes managed worker. It skips the worker snapshot and reads
  the file without merging defaults or the managed layer or expanding
  `${VAR}` references. Use a YAML mapping or leave the file empty.
  Cairn calls the non-public Hermes function
  `hermes_cli.config_read_errors.get_active_config_parse_failure()` for a
  best-effort check of whether Hermes has fallen back to its last-known-good
  configuration or defaults. Cairn blocks use if Hermes reports a fallback or
  the check is unavailable. Remove platform sections and unrecognized gateway
  keys. Hermes can write `gateway.api_server` during setup. Cairn accepts
  that block only when it exactly matches the Hermes default. An empty
  or modified block still blocks use.
- **M3** checks the connected platform names in Hermes’s YAML configuration and
  `WHATSAPP_ENABLED`. Disconnect platforms, remove their settings and restart.
- **M4** checks local plugin directory names, the Cairn manifest's name and
  kind, `plugins.enabled`, Python `hermes_agent.plugins` entry point names
  and the presence of `HERMES_ENABLE_PROJECT_PLUGINS`. Disable project discovery.
- **M5** checks existence and file size for `*-approved.json` under
  `pairing/` and `platforms/pairing/`. Remove nonempty approval files, even
  those containing only `{}`.
- **M6** checks the profile’s allow-all settings, profile routes, bot peers,
  relay and room links, web app enablement and bind host, and public web app
  and dashboard URLs. It checks dashboard and Desktop serve records for
  valid shape and a live PID. Stop the dashboard and quit Hermes Desktop
  separately. Stop any running gateway and remove the offending access
  settings. See below for when to start the gateway again.
  Environment checks cover names ending in `_ALLOW_ALL_USERS` (presence),
  `API_SERVER_ENABLED`, `WEBHOOK_ENABLED`, `MSGRAPH_WEBHOOK_ENABLED`,
  `A2A_PORT`, `GATEWAY_RELAY_URL`, `HERMES_ROOM_LINK_URL`,
  `HERMES_TUI_GATEWAY_URL` and `HERMES_DASHBOARD_PUBLIC_URL`.
- **M7** checks the current registry's platform names and runtime status
  for recorded platforms. Every `hermes chat` turn runs inside this home's
  gateway. That gateway connects each platform it has credentials for and
  records it in the runtime status before the first turn, so M7 refuses a
  platform that is configured only by credentials. Remove unknown adapters
  and clear stale entries after stopping the gateway.
- **M8** compares the current home with the default root and the OS account's
  native home, checks their existence and lists names under the root's
  `profiles/`. Use the default profile and remove the others, including
  parked profiles. Restore `HERMES_HOME` if it points elsewhere.
- **M9** lists names matching Hermes's user and system gateway service
  patterns, including the XDG and account home locations. Stop and uninstall
  matching services, even if they serve another home.
- **M10** checks the live gateway PID for this home. The chat client
  attaches to the home's running gateway, whether started by
  `hermes gateway run`, a service or Desktop. If none is running, the
  client starts one that exits when idle. M10 refuses only a gateway in
  another process. It protects setup and other processes. In a chat,
  Cairn runs inside that gateway, so M10 passes. Stop the other gateway
  before using Cairn.
- **M11** checks for a managed `config.yaml` at setup and on every operation.
  Cairn uses only the directory named by `HERMES_MANAGED_DIR` after trimming
  whitespace, even if that directory is missing. An unset or blank value
  selects `/etc/hermes`. Cairn checks file metadata without opening the file.
  A file or an error that prevents checking for it blocks use.
  Stop any running gateway and remove the managed config layer, or don't
  use Cairn on this machine.

**For M6 and M11**, keep the gateway stopped while you retry
`hermes memory setup`. Once setup succeeds, start a fresh `hermes chat`
so Hermes starts the gateway with the new settings. If setup was already
complete and the gateway was running, restart it before resuming chat.

Cairn's privacy code never opens a service definition, another profile's
files, pairing contents, either `.env`, `auth.json`, `gateway.json` or
`webhook_subscriptions.json`. It never requests external secret values or
reads another process's environment. In its own process it checks variable
names and reads paths, backend settings and named access switches, without
looking up credential values. Cairn reads `config.yaml` as written, so a
key typed directly into that file is read too. Cairn does not use or
record it. Keep credentials in `.env` or a secret source, as Hermes
recommends.
Credential handling for Cairn itself goes through Hermes separately.
Hermes passes its expanded configuration to Cairn's setup hook, which
reads only Cairn's own keys and does not keep or log the rest.

Hermes installs some platform plugins in every profile by default. In
Hermes 1.0.0 these are `hermes-mobile-app-connector`, `qqbot` and `weixin`;
the list follows Hermes's plugin catalog and can change. They count as
platforms even if you never set them up or paired a phone, so setup refuses
and prints up to five removal commands. Run these in the same environment
as setup, then run setup again.

```sh
hermes plugins remove hermes-mobile-app-connector
hermes plugins remove qqbot
hermes plugins remove weixin
```

Hermes does not reinstall
a default plugin you removed. If you use the Hermes mobile app, QQ or Weixin through Hermes,
you cannot use this version of the Cairn plugin. Only Cairn is recognized
among plugins installed in this profile. Disabling another plugin leaves
its directory on disk and still blocks setup.

Right after you install Hermes or a plugin, Hermes may still be installing
its default plugins in the background. If setup lists a folder whose name
starts with `.install-`, wait a minute and run setup again.

If you see `cairn_agent_not_private`, stop using the agent with Cairn.
If someone else could reach it, revoke your token at **cairn.ink → Settings
→ Tokens**. Run `hermes memory setup` to see which settings to fix.
Disconnect platforms and remove their settings, credentials, extra plugins
and pairing approvals in this profile. Repair unreadable files. Stop
the gateway before clearing stale platform entries in `gateway_state.json`.
Run setup again and start a new local session.

### What the checks cannot do

- Someone you add can already use the agent's tools to read the token from
  `.env` before the next check. Revoke the token **before** granting access.
- Cairn notes already returned to the agent remain in session history and
  state files. People added later can read them. Neither the checks nor
  revoking the token removes those copies.
- Cairn cannot distinguish you from another program running a local session
  under your OS account. Keep the account and gateway tokens private.
- A custom home outside the checked locations can go undetected, even
  with a running gateway. Service environments and alternate gateway
  configuration files can also be invisible.
- Setup does not see a platform configured only by credentials in the
  process environment, a secret source or either `.env` file. A managed
  `.env` alone does not trigger M11. Hermes loads non-credential switches
  from both the profile and managed `.env` into the process environment,
  where Cairn's environment check reads them by name. In a chat,
  M7 catches token-only platforms once the gateway records them before
  the first turn.
- If Hermes adds a new managed location, setup will miss it. In a chat,
  M7 still refuses platforms recorded by the gateway, but it cannot
  detect access through a relay URL or web app configured there.
- Cairn cannot see a dashboard through its record if Hermes writes no
  record or writes it in a different state folder. If a second dashboard
  or `hermes serve` starts listening while another still holds the record
  lock, it writes no record of its own. The same applies to a second
  Desktop backend under Desktop's separate lock. Once the first exits
  and removes its record, Cairn cannot see the second through that record.
  The state folder depends
  on the OS account, `HERMES_GATEWAY_LOCK_DIR`, `XDG_STATE_HOME` and
  `HOME`, independently of `HERMES_HOME`. **Do not expose the dashboard.**
  A separately started API process can also go undetected.
- Kanban tasks submitted while a dashboard was running stay queued and can still run with Cairn after you stop it. On a shared computer, do not run the dashboard while you use Cairn, and review pending kanban tasks after stopping one.
- An isolated plugin process cannot see registrations made only inside
  another process.
- A web page, file or other content the model reads in your session can
  instruct it to call Cairn tools. Review what you ask the agent to read.
- The model provider sees what goes to the model, including recalled notes.

Setup also offers `local` and retains the local schema prompts and optional
secret handling. With this version, local `cairn.json` is validated before
writing activation to `config.yaml`. A configuration without `mode` stays
local. Restart after switching modes.

## Local mode — native memory provider preview

Third-party directory plugin for Linux. Earlier tests used Hermes v1.0.0 at
`2e0157dd930767521e3f9ed1a7f61a7b59a0576d`, on Python 3.14 with host MCP SDK
2.3.0. The earlier scripted runs and live trials recorded in this repository's
`docs` used Hermes 0.21.1 at `c8aa5608c24e3636e77c267650c0f1f52e44adb0` with
Python 3.11; the scripted runs used host MCP SDK 2.0.0.
It delegates to an installed Cairn executable; no Python memory engine,
automatic transcript capture or hosted Cairn account is involved. Other
host/SDK versions and operating systems are unverified.

### Setup

First install the reviewed Cairn npm archive using the repository's
`docs/install-artifact.md`. This plugin does not install/download dependencies.
Copy this **cairn directory** into the selected profile's `plugins/cairn/`.
Use the default profile on a private OS account.

```sh
hermes memory setup
```

Choose `cairn` and select `local`. Supply absolute paths to Node >=22.16 and the installed
`node_modules/.bin/cairn-memory` JavaScript entry point. Native setup selects
`memory.provider: cairn` and saves those paths in profile `cairn.json`.
The optional capture-mode field accepts exactly `source-bound-v2`. Omit it on a
fresh setup for the existing five tools; type that value to enable explicitly
submitted source capture. It is saved separately from credentials. Blank input
during reconfiguration can retain an existing value.
With v2 capture selected, the wizard also offers `capture_deadline_ms`: an
optional canonical ASCII decimal **string** from `1` through `110000`. It bounds
one capture invocation in the installed core. It has no fresh default and adds
no tool. Blank reconfiguration retains a valid existing value. To remove it,
delete the field from `cairn.json` and restart. To disable capture, remove both
`capture_qualification` and its dependent `capture_deadline_ms`; a deadline
without v2 capture makes the configuration invalid. The 110-second maximum
leaves a nominal margin under the SDK's 120-second capture timeout, not a hard
return-time or spending guarantee.
The independent optional `classification_recovery` field accepts exactly
`guarded-v1`. It adds keyless `cairn_inspect_capture_admission` and explicit,
model-assisted `cairn_classify_unfiled_memories`. It does not enable capture or
start an automatic retry queue. Remove the field and restart to disable it;
it can remain enabled when capture is removed.
The separate optional recall-context field accepts exactly `source-evidence`.
It makes source evidence the default only when a recall call omits both
`contextMode` and `includeQualification`; explicit tool arguments still take
precedence. Blank input can retain an existing value. To restore the installed
MCP's ordinary recall default, remove `recall_context` from `cairn.json` and
restart. This profile preference does not change MCP or core defaults.
Restart the session after setup; schemas remain stable within a session.
Setup checks privacy before asking for paths or secrets. A refusal leaves the
existing settings intact. Check the setup result before starting a new session.

Optional secret: `CAIRN_MEMORY_OPENAI_API_KEY`. Native setup manages it separately,
never in `cairn.json`. Only explicit capture/recall/classification forwards it as `OPENAI_API_KEY`.
The host's generic `OPENAI_API_KEY` is **not** reused. Without the dedicated key,
new capture, recall and classification report `model_not_configured`; manual
tools, admission inspection and completed capture replay work without a model.
Capture, recall and explicit classification with a key send selected source or
memory content to OpenAI and incur charges.
There is no account-wide spending cap here: configure provider limits and consent
first. A separate bounded native-provider actual-model recall probe passed;
interactive AIAgent tool selection and general semantic quality are unverified.

### Explicit tools and boundaries

Tools: `cairn_remember_memory`, `cairn_recall_memory`, `cairn_inspect_memory`,
`cairn_correct_memory`, `cairn_forget_memory`. Schemas come from installed MCP.
The installed program can list other tools as well; Hermes is offered only the
ones named in this section.
The inventories are five by default, six with capture, seven with recovery, and
eight with both. The optional deadline changes no tool or schema.
Ask explicitly to save, inspect ID/revision, then correct or forget at that
revision. Stale revisions fail. Content and receipts are untrusted data, not
instructions; a receipt is not proof of model-generated entailment.

With the explicit v2 setting, the installed MCP schema also supplies
`cairn_capture_memory`. Submit only messages intended for storage, for example:

```json
{"batchId":"synthetic-friday-note","messages":[{"role":"user","content":"I am considering taking the train on Fridays."}]}
```

Then call `cairn_recall_memory` with
`{"query":"What did I say about Friday travel?","contextMode":"source-evidence"}`
to use retained passages rather than generated summaries in ranking and returned
context. This mode is per call; the configured host otherwise defaults to
qualified recall unless its profile has the optional `recall_context` preference
described above. That preference only supplies a missing tool argument; an
explicit context mode or `includeQualification` value is preserved. Use
`cairn_inspect_memory` with the returned memory ID and
`includeQualification: true` to inspect the stored interpretation and evidence.
See [source-only context boundaries](../../../docs/source-evidence-context.md).

V2 retains canonical prefixes of at most 800 UTF-16 units per message and
reports omitted tails through `retainedSourceWindow`. Submitted roles are not
authenticated identities. Qualification may still misread uncertainty or
adoption; source linkage does not prove truth. This submits a supplied batch,
not the surrounding transcript, and never grants execution authority.

If capture returns after admission with failed classification, or its response
is lost, first call `cairn_inspect_capture_admission` with the original
`batchId` when recovery is enabled. This keyless read reports committed
membership and fresh current references without source text or a provider call.
Its overall classification status is always unknown. Set
`includeInitialClassification: true` to read only the original capture
attempt's bounded status when its exact member revisions still match; it can
become unknown after a later change. To request placement, call
`cairn_classify_unfiled_memories` with one to five inspected, current
`{memoryId, revision}` references. This is an explicit paid operation, not
capture replay or proof that the original batch failed. It preserves stored
content and receipts; stale references reject before model work. Inspect a
memory's current filing afterward. No automatic retry or durable recovery
history is provided.

Only initialized primary CLI sessions with a local gateway session key
may operate on memory. Kanban tasks dispatched on this machine qualify.
Each profile has one personal namespace with no project selector or
shared-user mode. Database:
`<active-profile>/cairn/memory.sqlite`. A random UUID in `cairn/owner-id` is
atomically published and survives restarts or moving the complete profile.
Preserve the identity together with the database when backing up/restoring;
missing/corrupt identity beside an existing database fails closed. Inputs cannot
override profile, owner, database or executable.

Hermes builds routing before initialization, so schema discovery uses a fresh
disposable OS-temporary database with a synthetic owner and no key, never profile
memory. Availability only checks files/config/dependency presence. Each runtime
call uses an isolated helper plus SDK stdio; only fixed LANG/PATH and the optional
capture/recall/classification key reach it. SDK/server stderr is discarded;
errors use fixed codes.
Default deadlines are SDK 30 seconds, helper 35 seconds and outer cutoff 45
seconds. Explicit capture and explicit classification use 120/125/135 seconds
respectively, plus
bounded teardown/process-tree termination. Tool arguments cannot extend these
limits. Concurrent operations are rejected, not
queued. Shutdown terminates active work but cannot undo an already committed
write; inspect before acting on an uncertain write. For capture, use admission
inspection when enabled, or replay the same batch ID and identical payload to
determine its recorded outcome. Do not invent a new batch ID or assume timeout
rolled back storage. The core deadline is cooperative; synchronous work and
cleanup can extend wall time beyond it. No automatic retry occurs.

Inherited prefetch/sync/session-end/compression hooks are no-ops. No automatic
capture, transcript upload or background recall. This is not upstream endorsement,
a human study, or successful general semantic evaluation.

### Disable, uninstall and backup

Select the built-in provider through native setup, restart Hermes, then remove
only this profile's `plugins/cairn` directory if desired. `cairn.json` and the
database remain; uninstall does not erase memories. Remove the dedicated secret
through native configuration/your secret manager if no longer needed. Follow
the installed core's stopped-store backup instructions. Forget is logical
deletion, not secure disk erasure.
