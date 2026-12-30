# Conversation targets, routing and consensus

This is proposed direction for discussion, grounded in the current implementation.
It records the operator's four requested chat behaviors without introducing another
seat kind or conversation store. Read [seats, harnesses and personas](seats-harnesses-personas.md)
for identity boundaries.

| User-facing behavior | Conversation target | Execution plan | Visible result |
|---|---|---|---|
| Chat with an agent | One existing seat | Resolve its configuration for the turn and invoke its harness | That seat's response |
| Group chat | Existing team roster | Run the eligible members concurrently with bounded concurrency | Each member's response and status |
| Routed group | Existing team roster | Optional categorizer, or the default constrained-output LLM, selects one eligible member; invoke that member | A routing event followed by the selected seat's response |
| Consensus panel | Existing team roster | Run eligible members, then ask a judge to assess the collected responses | Member responses followed by synthesis, disagreements and coverage gaps |

These are distinct product behaviors with shared infrastructure. A collection of
seats remains a team roster. The UI must distinguish the execution plan even when
the same roster is reused. Existing sequential relay behavior also remains a
distinct, supported scheduling relation; it should not silently become routing or
consensus.

## Separate the decisions the code makes

Three questions must stay explicit:

1. **Membership:** which real seats belong to this roster?
2. **Dispatch:** which eligible members receive this turn, and when?
3. **Result:** are their responses presented individually, or followed by a judge?

`team_rosters.py` owns membership and stored roster configuration.
`team_roster_executor.py` already dispatches blueprint, CLI and remote members and
tracks per-member completion, timeout and cancellation. `grouping.py` owns the
names and relation meanings. Extend those owners coherently; do not create a
second roster registry or a parallel dispatcher.

The UI can offer named presets rather than a matrix of arbitrary combinations:
**Everyone replies**, **Choose a responder**, and **Compare and synthesize**.
Their descriptions must explain the actual execution, including the extra model
call for routing or synthesis. Underlying policy fields must not create invalid
combinations with existing sequential behavior. Taxonomy changes require an
explicit coordinated update rather than labelling every plan a concurrent group.

## What exists, and what does not yet establish the feature

| Owner | Current responsibility | Consequence for implementation |
|---|---|---|
| `decision_question.py` | Formats and parses user-answerable question cards | It is not a decision-model router; its existence does not implement responder selection |
| `router_designs.py` | Stores metadata for designed agents | Reuse appropriate configuration seams, while keeping roster membership canonical |
| `llm_task_routing.py` | Resolves configured model profiles and task bindings | Reuse model resolution and availability rules; do not create another catalog |
| `llm_route_probe.py` | Describes model/provider deployment routes | A deployment route is not a choice of roster responder |
| `team_roster_executor.py` | Executes heterogeneous member seats and exposes their outcomes | Use it for actual work, timeouts, cancellation and visible provenance |
| `consensus.py` | Runs a CLI panel and optional judge; exposes synthesis helpers | Reuse its useful pieces without forcing API and remote members through CLI adapters |
| `AgentRouterBlueprint.run_consensus` | Collects specialist replies, then appends a fixed claim of agreement | This does not satisfy the requested judge completion; replace that claim with measured synthesis behavior |

The existing `consensus.py` fallback chooses a response by shared word overlap.
That is a heuristic selection, not proof of agreement. Its result must not be
presented as a successful judge decision when the judge was absent or failed.

## Optional categorizer and the default LLM decision path

The operator requested an optional dedicated decision/classification service to
make categorization faster and cheaper than a generative model call. This is a
different capability from constraining a chat LLM's output schema. When only a
chat LLM is configured, schema-constrained LLM inference is the default selection
path; it does not require a separate decision-service installation.

Expose the optional categorizer binding and the effective fallback in settings.
Reuse the existing distinction between categorizer and chat profiles; a categorizer
must not enter the general chat model auto-picks. Its transport may have a decision
endpoint rather than Completions or Responses. Verify the deployed API contract
before implementing the adapter. Proposed resolution semantics:

- If an explicit categorizer profile is selected, use that binding. If it is missing,
  disabled, invalid or unavailable, report that problem and offer configuration or
  retry. Do not quietly spend on another provider after an explicit selection fails.
- If no categorizer is configured, first resolve the configured default chat profile. If
  there is no usable default, choose deterministically from eligible, enabled API
  chat profiles using the existing model-resolution owner. Show the effective
  binding and why it was chosen. Completions and Responses transports are both
  eligible through their existing adapters. A configured categorizer's failure
  may use a configured equivalent service failover; switching to an LLM on failure
  must follow an explicit fallback policy and be visible in the routing event.
- For the LLM path, prefer enforced structured output when the provider supports it.
  Otherwise instruct the model to return the same JSON shape and validate it on
  the server. Prompting for JSON is a weaker generation mechanism; it must not
  weaken the validation contract. The dedicated decision-service response must
  pass the same member-set and eligibility checks before dispatch.
- With no usable configured model, routing cannot choose a responder. Keep the
  user message recoverable and show the missing configuration. Sending to everyone
  must be an explicit user choice because it changes execution and cost.

This is a routing control, not a tool-approval gate. `gate_dispatch.py` controls
whether pending tool calls may run; its absence/failure policy must not be copied
implicitly into responder selection.

Equivalent service twins provide failover, not independent corroboration. If
independent decision arms disagree on the selected member, abstain and offer
manual selection or retry; do not compare confidence scores from different
calibrations to choose a winner. Mock endpoints and diagnostic rankers must not
be accepted as production decision providers merely because health checks pass.
Live inference smoke evidence establishes the supported contract; accuracy,
calibration, speed and cost claims require their own measured evaluation.

## Selecting from a large roster

Take an immutable eligible-member snapshot for the turn. Encode each candidate
with a stable member ID, display name and concise routing-relevant description.
Names are for explanation; IDs are for dispatch. Indices may shorten a prompt,
but any index must resolve through this exact snapshot rather than a subsequently
reordered live roster.

Require a decision shaped like a selected member ID and a brief explanation.
Constrain the selection to the supplied IDs when schema enforcement is supported;
always validate membership, eligibility and permissions on the server. Duplicate
names, invented IDs, multiple selections, empty selections and malformed output
must not select a first member or trigger a fan-out.

For hundreds of candidates, measure prompt size, latency and selection accuracy.
Use concise descriptions and an explicit input budget. Do not silently drop the
tail of the roster. If a shortlist or hierarchical selection becomes necessary,
record its selection stage and prove eligible candidates remain reachable; that
is a separate design change, not an invisible optimization.

A bounded repair attempt may correct malformed output. Persistent failure yields
a visible routing error with retry or manual selection. Record the candidate
snapshot, effective decision binding, validated selection and status through the
existing conversation/event pipeline. Store an explanation, not hidden reasoning.

## Genuine consensus

Resolve the judge binding before spending on the panel, then execute eligible
members through the existing heterogeneous roster dispatcher. Preserve each
member's status, identity and full response according to normal conversation
retention. Pass successful responses with their provenance to the judge; identify
missing or failed members explicitly.

The judge must distinguish agreement, disagreements, missing information and
individual insights. It may conclude that no consensus exists. A synthesis must
remain traceable to the panel and must not claim unanimity after excluding failed
members. Cancellation must stop pending panel work and prevent a cancelled run
from starting a judge later.

If judging fails, retain the actual member responses and report that synthesis
failed. A heuristic fallback may be offered and labelled as such; it is not the
requested judge completion. Preserve legacy CLI callers when reusing or extending
`consensus.py`; generalize through existing member/result interfaces rather than
copying its execution loop into another module.

## Settings and history

Roster editing should explain **Who answers?**, the effective decision/judge
model, and fallback behavior. The composer continues to select routing parameters;
it must not overwrite the seat or roster identity. Provider configuration belongs
to the existing settings and agent configuration surfaces.

History should show meaningful stages: selecting a responder, selected member,
member execution, panel completion and judging. Reconnect and reload must preserve
their order and identities. Internal SDK personas are a separate scope: their
accessories help identify handoffs and agents-as-tools without turning them into
new roster seats.

Use canonical `ChatRepository`, `ChatMessage` metadata and existing event
projections. Snapshot resolved configuration and membership for the run so later
edits affect future turns, while history remains honest about what actually ran.

## Evidence required before calling the modes complete

Verify routing with explicit and fallback profiles, both API transports, strict
schema and prompt-only JSON, duplicate display names, reordered rosters, invalid
IDs, missing configuration, timeout and cancellation. Verify a large roster with
measured input bounds and end-to-end selection, not just a generated prompt.

Verify consensus with disagreeing answers, partial member failure, no successful
members, judge failure, cancellation during both stages and reloaded attribution.
A regression must demonstrate that the fixed agreement sentence cannot qualify
as synthesis. Deliberately break critical selection validation and judge invocation
to prove the tests fail.

Live proof should use harmless tasks and actual OS dispatch. A labelled synthetic
history may demonstrate rendering, but cannot establish that routing, members or
the judge executed. Final review links must point to real persisted conversations
and say which form of evidence they contain.
