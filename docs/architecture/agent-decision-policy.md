# Agent assumptions, decisions, and continued delivery

| Situation | Delegated authority | Required record |
| --- | --- | --- |
| Routine implementation choice | Choose an approach and continue within the assigned scope. | Record a material choice if it affects behavior, compatibility, or another lane. |
| Missing design detail | Make a reversible assumption and implement a reviewable result. | Expected behavior, evidence, alternatives, and a concrete review procedure. |
| Conflict with previous direction | Identify the conflict and explain the chosen interpretation explicitly. | Quote or link the relevant direction and label any departure. |
| Existing work may already satisfy a ticket | Verify its actual behavior before proposing implementation. | Landing revision, reproduction, remaining gap, and disposition. |
| Worker stops or fails to deliver | Preserve its changes, inspect the evidence, and retask with a narrower brief. | Observed exit/error, progress, unknowns, next hypothesis, and completion criteria. |
| Material external decision blocks execution | Continue independent useful work and name the blocked decision. | Decision, responsible decider, evidence needed, and work that can proceed. |

The operator authorizes agents to make implementation and design assumptions
so work can continue without repeated clarification. Each assumption must stay
within the assigned authority and be reviewable. This policy does not grant
extra credentials, change authorization rules, relax verification gates, or
override private-repository and resource constraints.

## 1. Record the decision where other agents will find it

Use internal reference omitted from source export for
material product and architecture decisions. Operational deployment details
belong in ignored operator artifacts. The PR description links the relevant
assumption entries and states the resulting behavior. An assumption must stand
alone: a ticket number or a chat reference is insufficient explanation.

For each entry include:

1. A stable assumption ID, status, affected workflow, and responsible lane.
2. The precise uncertainty and the assumed behavior the user will experience.
3. The source: explicit requirement, inspected code, prior design document, or
   an agent's inference. Keep those categories distinguishable.
4. Any previous direction affected, with the intended interpretation or explicit
   departure, its reason, and alternatives considered.
5. Compatibility and authority consequences, the reversible implementation
   boundary, and what evidence would make the agent change its mind.
6. Actual validation and a concrete CLI command or WebUI route for review.
   Label a proposed review procedure until it has been executed.

Use **provisional**, **adopted**, **rejected**, or **superseded**. Operator review
can change the status. Preserve the old entry and explain a superseding decision
so a later agent does not revive a rejected interpretation.

Minor local choices do not need a diary. Prioritize decisions affecting scope,
identity, configuration precedence, user-visible interaction, permissions,
history, failure behavior, API/CLI compatibility, and durable execution.

## 2. Make departures visible

A missing detail permits an assumption. An explicit requirement is evidence
that constrains that assumption. If implementation needs a departure, state
what changes and why; never describe the departure as though the operator
requested it. Preserve established behavior through a reversible boundary when
possible and keep unresolved material conflicts visible in the report.

For example, a persona accessory may be represented as text in CLI history
while the WebUI draws it. That interpretation must preserve worker identity,
handoff ownership, and recorded appearance. Silently replacing a requested
centered search pane with a small dropdown is a departure that must be named;
a generic claim that the selector was improved cannot close that requirement.

## 3. Triage before implementing

Give each inspected ticket one disposition: **IMPLEMENT**, **VERIFY**,
**RESEARCH**, **BLOCKED**, or **CLOSE**. A close recommendation requires evidence
of the existing behavior; implementation direction on already-landed work
creates duplicate mechanisms. A blocked disposition names the decision and
decider. Only prioritize depth after checking the current code and private main.

Prefer a measurement plan over an asserted cause. Attach a falsifier to any
cause that guides a fix. Isolated deterministic failures require investigation
of that input/property; suite-only failures require measurement of shared state,
ordering, and workload before selecting a cause. Preserve useful failed
experiments and mutations that survived, including what the test did not claim.

## 4. Retask from evidence

Keep at least five useful queue assignments active while eligible work remains,
within the operator's paid-model and host resource limits. A waiting process is
not proof that useful work is being completed. Integration and verification are
real assignments; busy-looping or repeated empty investigation is not.

The orchestration lead also owns and delivers a substantive queue item while
managing the fleet. Report that item's implementation and evidence separately
from delegated work; coordinating workers alone does not satisfy this duty.

When a worker ends, inspect its exit status if available, bounded stderr/final
output, report, and actual diff. A missing report or truncated session is
unfinished work. Preserve files and continue from the existing implementation.
If the termination cause was not captured, say **unknown** and improve capture
for the next attempt; do not invent contention, quota exhaustion, or corruption.

A new brief names what was achieved, what failed, the evidence, the next bounded
step, the assumption being made, and a falsifiable completion criterion. Repeated
failure calls for a changed approach or a smaller task. An inaccessible remote
session can be continued in a fresh session against the preserved working tree;
it does not require discarding that tree.

Completed lanes hand off concrete artifacts and move to the next prioritized,
unclaimed item. One lane owns mutations to a working tree. Constrained hosts use
sequential edits and checks; parallel read-only investigation may continue.
Verification and integration follow the cadence in `AGENTS.md`: focused checks
per bounded change, with full suites batched at integration checkpoints or run
sooner for changes with broad impact. Workers hand off focused evidence and
limits; the integration lead owns the full checkpoint, avoiding duplicate whole
runs for each leaf commit.
