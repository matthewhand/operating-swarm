# Provider overview and Orca metadata

## Operator workflow

The bare application root and `/fleet` show the configured API connections,
CLI runtimes and remote runtimes as provider tiles. Opening or refreshing this
view does not choose a provider or change an unsent chat draft. Each tile keeps
its availability, observation age and agent-count evidence visible without a
hover interaction. Chat and settings actions are deliberate navigation.

Any root URL with a query or fragment retains the chat entry behavior. Explicit
`/chat`, room and team links keep their existing owners. This preserves saved
links whose parameters the overview does not know about.

For example, a configured runtime that answered its latest metadata check can
show Online. An explicit unknown health answer shows Unknown while retaining
the last successful observation. A transport-request failure retains the dated
verdict until it ages to Stale; an authoritative failed check shows Unreachable.
An API connection with a saved successful check
shows dated historical evidence; merely opening the dashboard does not prove
that connection is online now.

## One configuration and health owner

| Information | Existing owner | Interpretation |
| --- | --- | --- |
| API connections | `llm-profiles` query and stored connection identity | One tile per connection; model rows do not multiply connections. Disabled connections remain visible. |
| CLI runtimes | `cli-agents` configured list | A configured runtime is distinct from an installed launch choice. |
| Remote runtimes | `remotes-list` configured list | An explicit empty configured list does not resurrect catalog defaults. |
| Remote health | `lib/remoteHealth.ts` | Existing owner-scoped, batched polling, throttle and retry authority. |
| API check history | Stored profile `health` and `checked_at` | Historical only. The current API-seat probe performs inference and is not an automatic dashboard operation. |

The overview does not create a new seat kind, provider registry or per-card
polling loop. Remote observations retain the server's check timestamp. A cached
response does not become a new successful observation, while a later same-state
success can advance it. Older responses cannot overwrite newer status, kind or
observation metadata. Unknown transport evidence is distinct from an explicit
offline result.

Remote last-success history is limited to the current browser session. This
slice does not add durable history, promise continuity after reload, or equate a
connection's edited configuration with its former identity.
Invalidation follows configuration fields exposed by the current API; an
invisible credential rotation or an unobserved remove/recreate cycle with
identical exposed fields requires a future server configuration revision.
An initial binding can adopt an existing valid shared observation; a known
replacement rejects cached observations from before the configuration change.

## Agent counts

Total, Active, Idle, and Attention require a runtime's actual activity evidence.
Configured blueprint bindings, model rows, conversation history and installed
executables are not live agents. Missing or incomplete inventory remains
`Unknown`, never a manufactured zero. A complete empty inventory is the only
evidence for zero.

Generic HTTP remotes still lack an activity inventory wire payload and keep
`Unknown` until an adapter exposes one. The native `orca` remote adapter
populates an optional normalized `inventory` summary (`total`, `active`,
`idle`, `attention`, `complete`, `scope`, `reason`) through `HealthResult`,
`SeatVerdict`, `SeatHealthRow`, and `RemoteHealthObservation`. When
`complete` is true and the observation is fresh (`online`), the provider tile
displays the observed local total and active/idle counts (plus `Needs attention` when
positive). Stale, offline, unknown, or incomplete observations clear counts back
to `Unknown`.

## Orca collector & native read-only connection

Both `src/swarm/core/orca_metadata.py` (used by the application adapter) and
`skills/orca-cli/metadata.py` (standalone skill entrypoint) share the bounded
read-only contract pinned to Orca v1.4.299. They resolve only `orca-ide` (or
the server host's `SWARM_ORCA_IDE_BINARY` env var for the backend adapter),
execute fixed local `status` and bounded `worktree ps` arguments without a
shell under one 15-second deadline and 256-KiB output cap, and redact all
workspace/session identities, titles, prompts, assistant messages and tool
content. Failures expose allowlisted reason codes, never raw CLI output.

## Application connection boundary

Orca is registered as an opt-in read-only `remote` implementation (`orca` in
`swarm.remotes.registry` and `swarm.core.remote_harness`, `OrcaAdapter` in
`src/swarm/remotes/orca.py`, impl in `src/swarm/core/remote_impls/orca.py`) —
never a fifth seat kind. It declares `health=True`, `transport="cli"`, and
`list=False`, `send=False`, `agents=False`, `sessions=False`, `tasks=False`.
Browser input never supplies executable paths, CLI flags, host selectors, or a
`base_url`; `persist_remote` rejects `base_url` values for read-only CLI
connections, and `AgentSidebar` / `FleetDashboardPage` / `RemotesSettings`
keep `Open in chat` and `Send` hidden while showing live Orca availability and
local total/active/idle/attention counts on `/` and `/fleet`.

### Assigned local chats

In **Add Agent → Remote**, select **Orca** and open **Remote settings**. Select
the Orca connection there or add it with **Add remote → Orca**. Use **Health**
to verify that the Swarm service can reach the local Orca runtime. The service
must resolve the Orca CLI as `orca-ide` or through its host-managed
`SWARM_ORCA_IDE_BINARY` setting. Register the CLI in Orca under
**Settings → General → Orca CLI** when using the desktop application. For a
containerized runtime, the CLI must execute in the runtime's local context.
For this setup, bind the service's CLI launcher to the intended container
instance so a runtime replacement cannot change the destination of a send.

A host administrator can assign a native structured chat by setting the
service's `SWARM_ORCA_CHAT_ROOT` to a private directory that contains
`assignments.json` and is writable by the service for its receipt database.
Use the authenticated Django account's primary key, the configured Swarm remote
ID and the exact Orca session UUID. The value is the local runtime UUID from the
native CLI's `status --environment local --json` receipt
(`_meta.runtimeId`). Confirm the session using
`agent read orca_session_id:<uuid> --environment local --json` and verify that
the receipt identifies a structured chat and the same runtime. Grant access only
to an account authorized to read and write that conversation. Avoid binding a
private chat to an account shared through network login.

The file shape is
`{"<account pk>":{"<remote id>":{"<chat UUID>":"<runtime UUID>"}}}`.
Reload Remote settings to pick up a new assignment. Choose an **Assigned Orca
chat** and open it to restore recent history. Swarm confirms an admitted message
using that chat's native request receipt and transcript. If a send is uncertain,
open the chat again to check its receipt before sending anything new. The generic
remote inventory remains aggregate and read-only.

### Named Orca runtimes

Set `SWARM_ORCA_ROUTES_FILE` to an absolute path to a host-managed JSON file
to select each Orca runtime by its configured Swarm remote ID. Each entry has
an absolute `launcher` path and the expected native `runtime_id` UUID:
`{"orca-example":{"launcher":"/absolute/host-managed/launcher","runtime_id":"<runtime UUID>"}}`.
Use a different remote ID for each host. The launcher executes the official
CLI in that runtime's local context using a fixed target and the existing
operator-approved transport. Keep its location, target, and credentials under
administrator control. The browser cannot supply or change these values.

With a routes file configured, an absent remote ID has no fallback. A bound
chat must match that route's native runtime UUID. A health check validates
the UUID before collecting aggregate inventory. Without a routes file,
existing single-runtime installs continue to use the host-resolved CLI.

## Verification and limits

Focused tests exercise provider deduplication, disabled/unknown states, passive
API history, remote freshness/races and bare-root routing. The Orca tests use
fake commands and clocks, including malformed/private payloads, incomplete
inventory, output limits and process cleanup. Existing provider-switch controls
remain in regression scope.

`e2e/provider-overview.spec.ts` drives the built SPA with synthetic catalogs and
health results, measures phone/tablet/desktop tiles and touch targets, blocks
external requests, and checks chat/draft preservation. Its screenshots and
measurements establish fixture behavior only. An execution receipt must name
the exact source tree, commands, results and unrun gates; this document itself
does not establish a pass, live provider acceptance or deployment.

See internal reference omitted from source export
and internal reference omitted from source export
for the reversible scope decisions.
