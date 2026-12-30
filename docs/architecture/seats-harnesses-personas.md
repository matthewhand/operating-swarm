# Seats, harnesses, personas, runs, and conversations

| Concept | Meaning | Identity and lifetime | What the user sees |
| --- | --- | --- | --- |
| **Seat** | An OS identity the operator can address, configure, and place in a group. | A stable identity across conversations and executions; current surfaces commonly call its identifier `agent_id`. | An agent entry, its settings, capabilities, and conversations. |
| **Harness** | The execution system or adapter through which a seat performs work. | A configured execution binding; processes and connections can be replaced during its lifetime. | The execution kind and the capabilities it actually supports. |
| **Internal persona** | A named set of instructions and permitted tools acting within a seat's programmatic workflow. | A participant identified within its owning workflow; it may speak after a handoff or return a delegated result. | The seat's face with a persona label and distinct accessories. |
| **Run / job** | One request to perform work, including its progress, delegated actions, cancellation, and result. | A bounded execution with a stable correlation identity; a durable job also has a persisted receipt and outcome. | Running work, progress, approval requests, cancellation state, and the final outcome. |
| **Conversation** | The persisted history the operator can return to, with message and action provenance. | A durable thread belonging to an owner and seat, containing many turns and potentially many runs. | Chat history, session selection, handoff notices, and delegated action cards. |
| **Harness-native session** | A conversation or execution session maintained by an external harness. | An external identifier bound to an OS conversation where the adapter supports it. | Resume/import controls appropriate to that harness. |

This document records the operator-approved conceptual direction. It explains
implementation boundaries rather than announcing that every requirement is
implemented. The current-code mapping below was inspected at revision
`5de4422666af3969a416b2a309809b1653bcf5a0`; each implementation must recheck its
actual base revision. Unqualified **persona** in this document means an internal
workflow participant. The repository also has role-addressed real seats with
persona-oriented names; their different scope is explained below.

## 1. Seat: the identity the operator addresses

A seat is the durable product identity around which configuration, access,
conversations, capabilities, and grouping are organized. Replacing a process,
changing a model, or handing work between internal personas preserves that
identity. A blueprint is a recipe used to construct behavior; several user seats
can be created from the same recipe without becoming the same seat.

### Existing owners

- [Kind bases](../../src/swarm/core/kind_bases.py) define the four first-class
  kinds: `api`, `cli`, `remote`, and `team`, all through `KindBase`.
- [Rail seats](../../src/swarm/core/rail_seats.py) distinguish addressable seats
  from catalog recipes. Discovery of a recipe alone does not imply a peer seat
  should appear in the agent rail.
- [Role assignments](../../src/swarm/core/role_assignments.py) own durable role
  assignments; [rig addresses](../../src/swarm/core/rig_addresses.py) resolve
  `role@rig` without guessing.
- [Grouping](../../src/swarm/core/grouping.py) owns grouping vocabulary and
  behavior. This document introduces no additional grouping family.

### Configuration and permissions

Seat settings describe the chosen execution binding and defaults. Composer
provider/model controls set routing parameters for a request; they preserve the
selected seat and its blueprint identity. A persona's tools operate within the
seat's authorized scope. Changing a persona label or visual accessory conveys no
additional authority.

Two seats using one harness or recipe retain separate identity, conversation
ownership, and configuration. A team seat may coordinate work performed by
several member seats. Membership and concurrent/sequential behavior continue to
come from the canonical grouping model.

### UI consequence

The top-level agent selector selects a seat. Its label and base avatar express
that stable identity. The persona currently working within a seat can be shown
as additional information. A persona change alone does not create a new rail
entry or silently navigate the operator to another seat.

## 2. Harness: the system that executes work

A harness is the execution mechanism behind a seat: the programmatic API
runtime, a native CLI integration, a remote execution adapter, or the
coordination used by a team. It determines how work starts, emits events, asks
for approval, stops, and binds to external sessions.

This is a conceptual boundary within the existing kind hierarchy. It does not
authorize a parallel `HarnessBase` hierarchy or a fifth seat kind. Existing
kind bases, adapters, and capability declarations remain the implementation
owners.

### Capabilities must describe actual behavior

A shared interface can carry common operations without promising that every
runtime supports every operation. A capability includes whether the operation
is available and, when useful, why it is unavailable. The current kind bases
already expose capability declarations for this purpose.

Examples to check per adapter include attachments, context compaction,
programmatic delegation, cancellation, interactive approval, native session
resume, and work that survives a disconnected browser. Adapter authors should
map these to actual runtime behavior and preserve useful failure information.

Programmatic SDK handoff graphs currently execute inside API seats. CLI and
remote harnesses retain native execution and sessions. A mixed team can contain
those seats; describing a graph node as CLI or remote does not make it an SDK
edge source. [The graph owner](../../src/swarm/core/handoff_graph.py) states and
enforces that boundary.

### Two instances of one kind: the `(dev)` display-name convention (#1752)

One remote of a kind is the ops/production instance. When a second, or a
designated non-ops, instance of that same kind is configured, its **display name
carries the suffix `(dev)`** — that exact string — so a roster, a remote list, a
hero capture or a screenshot explains why multiples exist. Named by convention:

```
Open WebUI          ->  http://<ops-host>:3000            (production / ops)
Open WebUI (dev)    ->  http://<integration-host>:3000    (software-dev integration)
```

The properties that make this a convention rather than a feature:

* **The suffix is a display name, and the operator owns it.** `RemoteSpec.title`
  flows to `public_dict()["label"]` and is read by one resolver,
  `remoteOptionLabel`. OS does **not** append, strip or synthesise `(dev)`.
  A second source of truth for a name the operator owns is the dead-knob shape
  `webui/frontend/src/lib/responsivePrefs.ts` documents at length: two ways to
  spell one name is how `(dev)`, `-test` and `(dev) ` end up in the same roster.
  The contract is pinned in
  `webui/frontend/src/lib/__tests__/remoteDevSuffix1752.test.ts`.
* **Identity and routing do not move.** The remote `id` and `kind` stay stable,
  so naming an instance is never a routing decision. Request routing remains
  separate from seat identity (see §1) and from provider identity (§6).
* **A single remote is never forced to carry a suffix.** Nothing is appended when
  only one instance of a kind exists, so single-remote installs are unchanged.
* **The pattern is kind-agnostic.** It is a property of the label resolver, not of
  Open WebUI, so it applies unchanged to a dual TrueForge, dual Flowise or any
  other harness pair. That reuse is what the regression above checks.
* **Everywhere the remote name is shown, the same resolver answers.** A surface
  that renders `remoteKindLabel` where an operator reads a *name* is the defect —
  that is how two instances of one kind became two identical rows in one pane.
  This is display only: a suffix never changes which instance a send reaches.

**Not covered by a component test.** Whether both labels are actually *painted*
when dual remotes are configured is a layout question, and jsdom has no layout.
That belongs to a built-browser gate, not to a resolver or component assertion.

### Session and process lifetime

An OS seat may perform several runs while a native harness session carries its
own history. A process identifier, native session identifier, seat identifier,
and OS conversation identifier answer different questions. An adapter should
keep their bindings explicit and state what survives a process restart.

UI controls should follow declared capabilities and current execution state.
They should present a precise unavailable reason when that helps the operator
choose an action. Guessing support from a provider name creates an unreliable
contract.

## 3. Internal persona: who is performing the current work

An internal persona is a workflow participant with instructions, configured
tools, and a role in the current task. An SDK may call that participant an
`Agent`; OS needs to express its scope because an SDK object can exist inside
one addressable seat.

The owning seat continues to supply the durable product identity. Internal
persona identity should be resolvable within its workflow rather than guessed
from a display name shared by unrelated graphs.

### Handoff and persona-as-tool

| Operation | Control and response ownership | Visible history |
| --- | --- | --- |
| **Internal persona handoff** | Control passes to the receiving persona within the seat's workflow. That persona can produce the next user-facing reply. | A transfer notice, followed by the receiving persona's attributed reply and recorded appearance. |
| **Internal persona-as-tool** | The calling persona delegates a bounded subtask and receives its result. The caller retains user-facing response ownership. | A distinct delegated action showing the worker persona, its appearance, lifecycle, and appropriate result; the caller's reply remains a separate message. |
| **Cross-seat delegation or transfer** | Work is addressed to another real OS seat under the existing coordination/addressing rules. | Provenance includes the participating seat identities and the actual operation. A conversational transfer is explicit. |

[Handoff graphs](../../src/swarm/core/handoff_graph.py) already distinguish
`handoff` and `as_tool` channels. [Turn-phase hooks](../../src/swarm/core/turn_phase.py)
emit their events; [handoff notices](../../src/swarm/core/handoff_notice.py) are
UI events rather than model turns. The as-tool result belongs to the calling
workflow, while its visible action gives the operator evidence of the work.
Giving that action visibility does not turn its result into another assistant
reply.

### Existing persona terminology needs explicit scope

[Persona dispatch](../../src/swarm/core/persona_dispatch.py) already defines
`PersonaSeat`, which resolves role-addressed **real seats** through `role@rig`.
That object participates in cross-seat consultation. It must not be collapsed
into the internal-persona concept or given a second role-assignment store.

Likewise, current graph code sometimes calls graph nodes seats. Its SDK
`Agent.name` comes from the node identifier, and handoff hooks propagate that
participant identifier into presenter attribution. Implementations must map
those values using the owning graph/seat context. They must preserve existing
wire compatibility and distinguish real seat identities from internal nodes;
they must not assume every current presenter string identifies a rail seat.

### Appearance and historical identity

Internal personas share the seat's base face. Hats, glasses, and monocles can
identify the persona without adding a peer agent to the rail. Accessories are
presentation metadata, with readable labels for accessibility.

History must preserve the persona and appearance that performed each action.
Editing the current persona's appearance should affect future actions; it must
not repaint old replies or tool cards. A recorded snapshot should survive
persistence, reload, import/export, and theme changes, using the existing
message/event projection path. The accessory vocabulary can be rendered
differently across themes while preserving the same recorded identity.

The shared avatar component and [seat avatar resolver](../../webui/frontend/src/lib/seatAvatar.ts)
remain authoritative for the base face. Internal-persona presentation extends
those owners. It should not become a separate avatar-source resolver or be
automatically applied to every ordinary seat.

## 4. Run and job: the lifetime of a piece of work

A run represents a bounded request to execute work. It can include model
generation, tool calls, internal handoffs, and delegated subtasks. A conversation
can contain several runs. Each operation needs enough correlation information
to attribute progress and results to the correct run and caller.

### Durable receipt and execution are separate properties

An interactive turn can depend on an open connection. A server-owned job has a
persisted request receipt, ownership, status, and outcome that the browser can
query after reconnecting. Persisting that record alone does not make every
in-flight action restartable.

The current [ChatJob model](../../src/swarm/models/chat_jobs.py) and
[job lifecycle owner](../../src/swarm/core/chat_jobs.py) provide server-owned
receipts for supported API seats. The current implementation checks seat kind
and interactive-approval requirements. Its worker runs in a server process;
expired work becomes interrupted, and interrupted tools are not automatically
replayed. This is a bounded existing capability, not a promise of restart
recovery for every harness.

### Required lifecycle distinctions

- Request acceptance, worker execution, and successful completion are different
  events. Report each only when there is evidence for it.
- A cancellation receipt records a request to stop. The UI should distinguish
  that receipt from confirmation that an in-flight action has stopped.
- Duplicate delivery should resolve to the same logical request where the
  existing idempotency contract allows it. Reusing an identifier for different
  input should fail explicitly.
- Interrupted work needs an honest outcome. Retrying side-effecting tools
  requires a safe execution contract rather than a blanket replay policy.
- A client disconnect, page unmount, or phone lock should not imply user
  cancellation of server-owned work.

These rules form the foundation for the next document on durable jobs and
mobile continuity. They should extend the existing job owner rather than add
another independently maintained running-state registry.

## 5. Conversation: the durable record the operator returns to

A conversation is an owned OS thread containing user messages, user-facing
replies, and the visible actions needed to understand how the work happened.
It persists across page navigation and browser reconnection. Its relationship
to a seat and an external native session is explicit.

### Canonical storage and bindings

[Django conversation and message models](../../src/swarm/models/__init__.py)
and [ChatRepository](../../src/swarm/core/chat_repository.py) own canonical
conversation storage. `chat_store` JSON is a derived cache. A new persona or
accessory feature must use this pipeline rather than create a parallel history
store.

`ChatConversation.agent_id` names the owning seat; `cli_session_id` binds a
native CLI session where applicable. [Agent sessions](../../src/swarm/core/agent_sessions.py)
manage the OS conversation index. External session browsing/import remains
adapter-specific and should preserve its actual provenance.

### Producer, presenter, and delegated worker

Existing [speaker attribution](../../src/swarm/core/speaker_attribution.py)
distinguishes `produced_by` from `speaker_agent_id`. Those fields answer
different questions and must survive storage and projection. Internal persona
metadata adds scope and presentation only where the current event/message
contract lacks them; it must not replace those canonical keys with aliases.

An assistant reply records who produced and presented it. A delegated action
records the worker and the relationship to its caller. Aggregates and old rows
may genuinely lack a single producer. Missing information should remain missing
rather than be filled from whichever seat happens to be selected in the UI.

The current presenter pointer moves on a handoff and remains unchanged for an
as-tool invocation. Its turn-scoped cleanup matters: a previous turn's handoff
must not leak into a later turn or another concurrent run. Scoped persona
presentation must preserve that behavior.

### History presentation and demonstrations

Keep model context and UI-only history events distinguishable. A handoff notice
or decorated tool card need not become a synthetic model message. Reconnecting
should reconstruct recorded progress and history without duplicating actions.

A demonstration session should use the real storage and rendering paths, be
clearly labeled synthetic, and live separately from existing user history. It
can prove persistence, attribution, accessory rendering, and handoff/as-tool
presentation. It does not prove a live model or external harness executed the
illustrated actions.

## 6. Implementation and review contract

Before changing a boundary, identify its existing owner, the exact missing
behavior, and how the change will be verified. Keep the four kind bases,
grouping taxonomy, role resolver, provider routing, and canonical conversation
pipeline authoritative.

| Property | Review evidence |
| --- | --- |
| Seat identity survives persona changes | Handoff/as-tool tests preserve the owning seat and routing identity. |
| Internal and cross-seat identities remain distinguishable | Fixtures cover an internal node and a real role-addressed seat with similar labels. |
| As-tool work is visible without changing response ownership | The delegated action carries worker attribution, and the caller presents its reply. |
| Historical persona appearance is stable | Save, reload, and edit-current-preference cases preserve earlier snapshots. |
| Concurrent runs do not exchange presenters | Tests exercise scoped handoff state and cleanup across consecutive and concurrent turns. |
| Durable work has honest interruption and cancellation semantics | Disconnect, duplicate submission, worker interruption, and cancellation receipt/outcome cases are verified. |
| Avatars remain usable across themes and viewport sizes | Browser inspection proves bounds and readability; accessibility and reduced-motion behavior are preserved. |
| Every interface reports the same identity boundary | A workflow performed through the WebUI, REST API or CLI is observable through the others under the same identity and permissions, and its receipt is filed under `docs/proofs/` against the [interface parity contract](interface-parity.md). |
| CLI, WebUI, and REST expose the same supported operations | The [interface parity contract](interface-parity.md) requires shared semantics, automation-safe commands, and verbatim workflow receipts. |

Use actual behavioral assertions and demonstrate which deliberate break they
catch. An isolated deterministic failure requires investigation of that failure;
a suite-only failure requires measurement of ordering, state, and workload
before selecting a cause. Follow [Contributing guide](../../CONTRIBUTING.md): focused checks for
each bounded change, full suites at integration checkpoints and sooner for
changes with broad impact. Record which scopes actually ran.

The next architectural directions are durable jobs/mobile continuity, then UI
structure and the extension framework. Their details should reference this
identity contract and the existing owners rather than duplicate it.
