# OpenRig alignment and independent runtime evaluation

Status: the isolated terminal-runtime evaluation and two-path native-agent
communication proof are retained in the
internal reference omitted from source export.
A separate owner-scoped native MCP bridge now has a tested API contract for
discovery, queue submission and result readback in an isolated candidate.
A dedicated WebUI queue surface now has a mounted isolated browser acceptance.
Live deployment and autonomous native model completion remain separate gates.

| Concept | Current OS behavior | Direction |
|---|---|---|
| Seat | Four `KindBase` kinds: `api`, `cli`, `remote`, `team`; session bindings belong to an existing seat. | Keep durable identity separate from the native session occupying it. |
| Role | Durable assignments describe purpose; `role@rig` resolves existing seats. | Preserve purpose versus execution authority. A model's temporary persona is not another OS seat. |
| Rig | Sections and team rosters provide the two existing addressable rig families. | Explain organizational sections versus executable rosters; preserve existing IDs, routes and resolver behavior. |
| Topology | `rig_topology.py` projects roster handoffs and tool relationships into named edges. | Describe the existing projection accurately; do not claim full OpenRig specification compatibility. |
| Harness | OS implements its own CLI, API and remote adapters. | Name the runtime, capabilities and ownership explicitly. |
| Pod | A nested team is currently displayed as a pod-like node. | Do not claim a shared-context or continuity boundary merely because a row contains members. |
| Specification and live run | OS stores its own recipes, rosters, conversations and execution state. | Portable desired configuration and live bindings must remain distinct. OpenRig import/export requires explicit validation. |
| OpenRig software | A named remote adapter connects to an external OpenRig MCP runtime; it does not install or launch OpenRig. | Keep runtime ownership separate. Never label an OS-owned implementation as the OpenRig runtime. |
| HerdR | OS already wraps the HerdR CLI, locally or through configured SSH. | Compare terminal access with a rig-aware bridge using the same externally owned swarm. |

## What is implemented

`src/swarm/core/rig_addresses.py` implements qualified addressing using existing
section and roster data. Unknown, ambiguous and invalid addresses fail explicitly.
This resolver remains authoritative; adopting vocabulary does not authorize
changing its resolution rules.

`src/swarm/core/rig_topology.py` is a read-only projection, not a second topology
store. Its `delegates_to` edges come from handoff tools; `collaborates_with` comes
from `as_tool`. `webui/frontend/src/lib/rigLabels.ts` names these relationships and
references the upstream project. An available display label does not prove a
stored relationship or executable behavior exists.

The inspected dependency manifests are `pyproject.toml`, `uv.lock`, and
`webui/frontend/package.json`. This inventory does not exclude an operator's
uninspected external command or later installation. Record the exact inspected
revision with any subsequent runtime proof.

## Vocabulary without identity migration

Use **seat** for stable identity, **role** for purpose, **rig** for the configured
composition, **session** for a native conversation, and **run/job** for execution.
Document the distinction between a section's organizational membership and a
roster's dispatch strategy. Concurrent, sequential, decision-routed and consensus
behavior belongs to the roster's send policy.

OpenRig's upstream definitions include a context-bounded pod and a declarative
specification distinct from live state. These are useful design references, not
features OS may claim merely by renaming fields. Keep legacy `team` routes and
persisted keys compatible while the product language becomes clearer.
[Upstream taxonomy](https://openrig.dev/specs/taxonomy).

## Independent deployment

Run the evaluation outside the OS source and process lifecycle. Pin the installed
version and inspect its own help before choosing commands. Use isolated instance
state, provider configuration and a disposable workspace; upstream documents
automatic hook and trust writes, so changing only the instance directory does not
isolate provider configuration. Preserve the operator's active native sessions.
[Installation effects](https://github.com/mvschwarz/openrig#what-openrig-changes-on-your-machine).

The documented presentation command is
`rig terminal open <rig-name> --provider herdr`. HerdR presents the terminals;
OpenRig remains responsible for its managed seats and rig lifecycle. A terminal
view opening is not proof that OS can coordinate the swarm.
[Upstream first-use guide](https://github.com/mvschwarz/openrig/blob/main/docs/reference/getting-started.md).

Use the operator's already selected account and respect its usage ceiling. Do not
launch a default paid starter team just to demonstrate a dashboard. A daemon,
configuration or terminal probe without inference must be labeled as such. Any
small actual task requires a recorded destination, acknowledgement and result.

## Connection paths to compare

| Path | Observed capability | Remaining limit |
|---|---|---|
| Existing OS Python client → HerdR → OpenRig-managed terminal | A real native seat received the prompt and returned the expected marker. The client reused its existing configurable binary and socket. | Target is a presentation-scoped pane; activity comes from terminal detection. The product adapter's wait path, cross-host transport and correlated OS history were not tested. |
| OpenRig addressed delivery → managed seat; HerdR supplies the view | The same native seat replied through the addressed path. Hook-derived activity moved from working to idle. | Successful submission reported `rendered-unconfirmed` and `verified:false`; neither a durable task receipt nor an OS product integration was proved. |

OpenRig manages execution; HerdR presents its terminals; OS supplies the user
interface and automation. These roles can coexist:

```mermaid
flowchart LR
    OS[OS: chat and automation] -->|rig-aware remote connection| OR[Independent OpenRig runtime]
    OR -->|owns lifecycle| Seats[Managed agent seats]
    OS -->|existing terminal connection| H[HerdR]
    H -->|view and prompt submission| Seats
```

The two arrows into a seat require a submission policy. Multiple viewers are
compatible with one execution owner. Independent submitters can still interleave
prompts; merely keeping launch ownership in OpenRig does not serialize them.

The current OS client already documents that waiting on a busy pane may observe
the previous turn rather than the newly submitted prompt. That is a concrete
limitation to test, not a reason to invent a causal story about every remote
failure. Inspect `src/swarm/herdr/client.py` and
`src/swarm/core/remote_impls/herdr.py` before implementing either path.

An OpenRig connection belongs under the existing `remote` kind hierarchy. OS
must not launch, restart or duplicate a native session owned by OpenRig while
HerdR is also displaying it. One owner controls execution; other surfaces observe
or submit through that owner's contract.

## Proposed bridge contract

Add an optional connection to an externally owned rig, preserving the current
HerdR connection. Discovery binds a configured rig and seat address, then exposes
health and readiness from the runtime's contract. Do not silently pick the first
available seat or substitute a pane identity when addressing fails.

Represent submission, execution and completion separately. A rendered prompt is
an acknowledgement of submission. A queue item records an obligation. Neither
proves that a model completed the requested work. Before using the upstream queue
as the bridge's correlation mechanism, establish who creates, dispatches and
closes the item; creating an item and sending a prompt are separate operations.
Define partial-failure recovery so a retry cannot create a second obligation or
submit the same prompt twice.

Reuse `OperateResult.data` and the existing `ChatRepository` turn-payload metadata
where they can carry an external receipt and its origin. Do not add a second
conversation store, queue or authoritative activity flag merely for this adapter.
Persist a correlated user-visible result through the existing message owner;
terminal scrollback and `idle` alone cannot identify that result.

The first product slice must prove discovery, explicit target binding, one
correlated turn, busy/blocked handling, reconnect without replay, and a visible
failure when correlation cannot be established. Cancellation must say whether it
cancels OS's wait, the external task, or both. Do not advertise remote execution
cancellation until the installed OpenRig contract supports it and it is measured.

## Review evidence and decision

The first isolated evaluation exercised published OpenRig CLI version `0.6.4`
with a terminal-runtime rig and a separate HerdR session. It observed addressing,
terminal delivery, queue transitions and restart persistence. No model inference
ran in that pass: shell markers and manually driven queue transitions prove
plumbing, not a functioning model swarm or a reply in canonical OS history.

The follow-up used one isolated native Codex seat with an existing working account.
Two read-only marker prompts returned distinct final answers through OpenRig and
the existing OS HerdR Python client. Direct inspection of the isolated native
rollout confirmed both answers, independently of terminal scraping.

OpenRig also submitted a startup identity action. That action accounted for two
additional model requests in this run: four requests total, including the two
authorized probes. This is an observed run cost, not a universal fixed overhead.
The isolation layout caused a startup state-directory mount failure, and a
read-only launch also conflicted with directories injected by the adapter. Keep
those setup conditions distinct from the successful communication probes.

The HerdR proof driver exited with a logging error after submission and readback
succeeded. Its entire run did not pass. Neither probe created canonical OS chat
history, tested the existing remote adapter's wait semantics, or established
live-agent queue ownership. No latency, reliability or cost ranking follows from
two trivial prompts. HerdR discovery and terminal readback were demonstrated;
no native desktop-window or browser recording was made. The isolated seat,
daemon and HerdR server were stopped;
the evidence is retained, but this is not a running product demo.

**Recommendation:** retain HerdR and evaluate the rig-aware bridge as an optional
remote connection. Use OpenRig's runtime identity and coordination where that
contract proves stronger; keep HerdR's terminal view and broader terminal access.
Removal requires a product-path comparison, including lifecycle ownership,
correlation and the existing terminal workflows the replacement would displace.

Capture version, command, timestamp, stdout, stderr and exit status for every
claimed proof. Compare discovery, a uniquely identifiable task, a busy or blocked
destination, reconnect, and result visibility in canonical OS history. Distinguish
observed behavior, source-supported capability and untested capability.

Keep topology and credentials in ignored deployment artifacts. Tracked evidence
uses configurable variables and relative review routes. Return a comparison with
measured limits before proposing removal of the existing HerdR implementation.


## Owner-scoped native MCP bridge

The bridge uses OpenRig's own Streamable HTTP MCP tools, not terminal scraping,
a second native queue, or a cloned execution engine. The server operator assigns
one named connection to an authenticated active staff account. No shared-preview
or generic static-token access is available. Provision the native scoped bearer
grant to its own sender seat and rig, with exactly the required tools
(`rig_team`, `rig_queue_create`, `rig_queue_show`), not an OpenRig owner grant.
The secret is referenced only by its environment variable name; use a unique
credential for each connection.

A server-managed configuration shape (illustrative placeholders only):

```json
{
  "remotes": {
    "openrig-example": {
      "kind": "openrig",
      "openrig_bridge": {
        "owner_key": "u<assigned user pk>",
        "rig": "rig-name",
        "sender": "pod-bridge@rig-name",
        "endpoint": "https://operator-host.example/mcp",
        "token_env": "OSWARM_OPENRIG_EXAMPLE_TOKEN"
      }
    }
  }
}
```

Use HTTPS for a remote host or a loopback HTTP endpoint behind a configured
tunnel. The browser setup accepts an explicit endpoint only from an authenticated
administrator, creating a new identity. It derives a dedicated credential name
(e.g. `OSWARM_OPENRIG_EXAMPLE_TOKEN`), checks the pre-provisioned native file
grant's three offered tools and exact rig roster before saving, and never accepts
a pasted bearer or arbitrary environment reference. Existing connections cannot
be rebound through generic Settings, protecting the receipt identity. The
minimal grant does not expose a separate authenticated `rig_whoami` read; its
sender must be provisioned correctly by the native operator and the exact
sender/creator grant are checked when the native item is read back. No redirected
bearer, ambient proxy, grant fallback or native owner token is used.

The ordinary remote catalogue does not advertise generic health/chat/model/
session/agent or Paperclip task controls. A distinct `native_queue` capability
opens the dedicated queue from the rail and Search; the owner checks and actual
native tool catalogue still decide which actions the operator can use.

| Owner API operation (`POST /v1/remotes/<id>/operate/`) | Exact body fields | Native operation and result |
|---|---|---|
| `openrig-team` | `op` | Scoped `rig_team`; exact rig name and native rig ID, seat address, declared role/pod/logical ID, runtime, activity and recorded links when present. Source seat is omitted from selectable destinations. |
| `openrig-submit` | `op`, `request_id` (UUID), `target` (exact address), `prompt` | Read the same native qitem first, then issue at most one create after durable owner admission. Acceptance is not a result. |
| `openrig-result` | `op`, same `request_id`, same `target` | Read only that owner's saved native qitem ID, verifying sender and creator grant plus destination. Return native queue state, pickup/delivery evidence and closure. |
| `openrig-requests` | `op` | Read the latest 100 retained owned local status receipts, even if the native credential is unavailable. No native call or side effect. |

All calls may supply `timeout` between zero (exclusive) and 60 seconds
(inclusive); default is 15. Discovery checks the advertised tools on each
operation. A successful native request may be pending, blocked, failed,
handed off or completed without an answer. Only a native `done` closure
with reason `no-follow-on`, non-empty resolution and the exact destination as
recorded closing actor is returned as an answer. The terminal seat proof below
is intentionally manual; the discovered `automatic_pickup: false` and failed
delivery are reported, not rewritten as an agent response.

The Django owner status history records the immutable request identifier and
intent before dispatch. Retry the same UUID, not a new one. If a create was
claimed for dispatch and its receipt cannot be verified, a later call can read
the same native qitem but never automatically create again, even if the remote
row has been erased. Keep the local admission history while retrying; intentional
erasure of both native and local records removes that evidence. These are status
rows, not fabricated assistant messages. The latest native status receipt and
a previous answer on reopen are preserved; native timestamps prevent stale
reads from overwriting newer receipts. The native queue remains authoritative.

### Capability contract for the future UI

| Capability | Current bridge |
|---|---|
| Native exact rig and seat discovery | Owner API; native roles and relationships are display metadata only, not OSwarm role-pipeline assignments or permissions. |
| Queue create/status/result, exact ID retries | Owner API, native MCP verified. |
| Terminal vs actual agent pickup | Native activity/pickup and delivery facts, without inferring automatic completion. |
| Generic chat/session history/model picker | Not enabled. |
| Dedicated native queue UI | Registered connection setup, exact seat with remembered valid preference, active/finished receipt cards, manual refresh, same-ID browser recovery. |
| Durable background notification, cancellation, successor routing | Not enabled. A queue status or handoff is not a cancellation or an answer. |
| ACP decision/approval, artifact transfer and native permissions | Not enabled; no automatic approval or broader-grant fallback. |

### Native proof, 29 December 2026

Two independent disposable runtime runs used published OpenRig 0.8.5
(`e27e2947`) and source-built OpenRig 0.8.6 (`d956519b`), respectively.
Both used a loopback daemon with no kernel or model process, isolated home
and tmux namespace, two terminal-only seats and a minimal MCP grant; an
unauthenticated HTTP probe returned 401. Both exercised Swarm's authenticated
owner API: exact roster and one newly queued request, repeated same-ID readback,
manual native claim and closure, exact resolution and one persisted Swarm
status row. The 0.8.6 run additionally manually parked and resolved the same
request on a disposable external gate and verified the closing actor and
failed terminal wake. Neither run exercised automatic agent execution, real
model inference, remote LAN routing, a public UI, or production deployment.
Both runtime namespaces and listeners were stopped after the proof.


A third, separate 0.8.6 disposable browser journey exercised the mounted
Swarm UI through its genuine Django session-authenticated routes. A test
administrator registered an exact scoped connection in Settings, selected a
native terminal seat and submitted one harmless request. Its native receipt
was manually claimed, parked, resolved and closed. The queue UI displayed
pending, in-progress, blocked and finished with the exact result, and one
finished card remained after reloading. No generic chat composer or model
selector was used. The final compact design hides the new-request form when
existing work is visible and restores the valid selected seat when reopened.
Desktop and 390×850 dark browser captures were made against that same native
task, and the final read-only recapture generated no additional request.
The first real browser attempt revealed lazy Django session-user lookup
errors; actual session-authenticated regression tests now cover both setup
and dispatch recheck. This remains a manual terminal queue protocol proof,
not autonomous agent inference or production activation.

### Optional scoped native workspace capabilities (OpenRig 0.8.6)

A new OpenRig connection may optionally include a native queue-history grant
(`queue:list`) and an explicitly registered native person (`--person <id>`,
`question:read,answer`). The administrator provisions the exact file-issued
native grant and binds it to the OSwarm owner's connection. The setup checks the
complete offered tool set and verifies the returned native person address;
scope is checked again for each operation. An old minimal grant continues to
provide team discovery and the original queue submit/result flow without either
new capability. A broad owner or workspace grant is not accepted for these
controls.

The dedicated OpenRig screen shows native team topology (pod, role, delegation
edges, and native lead when reported), a bounded read-only list of additional
native queue items involving the bound seat, and the person's exact structured
questions for the configured rig. It submits one explicitly selected option or
the person's exact words with the displayed native revision; it rereads the
question and rechecks the OSwarm account/connection before dispatch. Choosing
an option alone writes nothing. A declined, changed, or uncertain answer is
not automatically submitted again. Native queue history is a bounded snapshot,
not an event stream or proof that no older work exists.

Proof on isolated real OpenRig 0.8.6 (`d956519`): a native worker terminal
created a disposable structured color question and a separate incoming queue
item. The mounted OSwarm browser registered the exact scoped person grant,
showed the question, and submitted the explicitly chosen Blue option. Native
readback recorded `humanAnswers.color=blue` and state `done`; no additional
answer was sent on reload. This is a genuine native human-decision and queue
history integration check, **not autonomous model execution**.

Native workspace-owner-only tools (global missions/slices and context packs,
raw event streams, workspace modification, rig lifecycle, runner permission
approvals) require different authority and are not proxied through this
scoped connection. Words-only approvals and parks, or structured prompts
carrying context/evidence that cannot be safely displayed, are read-only
here; address them in native OpenRig. The adapter neither widens the token
scope nor imitates these capabilities with generic chat controls.

OpenRig 0.8.6's runner permission subsystem can itself offer structured
choices and uses the reserved `qitem-runner-permission-` namespace. Those
items are read-only in OSwarm even when their visible structure resembles a
normal question. Explicit permission tags (where supplied) and unknown
question types are likewise not submitted.

A separate **native autonomous worker** check used real OpenRig 0.8.6,
Pi 1.6.0 and a single pinned local Muse Glimmer 1.5 route, inside a fresh
filesystem/network namespace with no production credentials or external
network. One native bridge task woke the worker. The model used the actual
`rig queue show`, `rig queue claim` and `rig queue update` tools itself;
the native database recorded pending from the bridge, in-progress and done
from the worker with `writer_runtime=pi`, `closureReason=no-follow-on`, and
resolution `OPENRIG_PI_AUTONOMOUS_OK`. The run exited successfully; a hard
six-request relay budget included a startup timeout and one final response
interrupted by safe teardown after durable task completion. The native proof
is distinct from the mounted OSwarm manual queue and native person-choice
proofs, not a claim that they ran together on the deployed service.
