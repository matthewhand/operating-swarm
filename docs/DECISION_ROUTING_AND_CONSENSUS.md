# Decision routing and consensus group chats — investigation and design

**Status:** design only. Nothing in this document has been implemented.
**Scope:** the operator's four chat variants, mapped onto what the tree already
does, with the three decisions that gate implementation put to the operator
explicitly (§10).

Every claim below names the module and symbol that proves it, not a line number
and not a quoted string, so it stays checkable as the tree moves. Where I could
not determine something, it is marked **UNDETERMINED** rather than guessed.

---

## 1. How to read this document

The operator described four chat variants. Before designing anything, this
document establishes which of them are already built and under what name,
because a design that re-invents a shipped mechanism is worse than no design.

§2 is that establishment, one subsection per variant, with a verdict of
**EXISTS**, **PARTIAL** or **ABSENT** and the code behind it.

§3 onwards is the design, answering the six questions asked:

| § | Question |
|---|---|
| 3 | The four variants mapped onto what exists |
| 4 | Where the decision model is configured; explicit-vs-fallback precedence |
| 5 | How enumeration decisions are expressed and bounded; failure modes |
| 6 | One row type, or a property of a group — argued, with what would change it |
| 7 | The consensus path end to end |
| 8 | What must not regress |
| 10 | Questions only the operator can answer |

---

## 2. What already exists, per variant

### 2.0 The vocabulary the tree already owns

`src/swarm/core/grouping.py` is the single declaration of grouping names and
relations, and `AGENTS.md` §3 makes that binding. What it currently declares:

- `GROUPING_RELATIONS` is a closed tuple: `none`, `concurrent`, `sequential`.
- `concurrent_group` — "every member answers the same send at once", realised by
  the roster stored with `sequential` off, executed by
  `team_roster_executor.execute_roster`.
- `sequential_group` — "one member hands off to the next", realised by the roster
  stored with `sequential` on.
- `relation_for_roster` derives the relation from the same stored flag the
  executor reads, with the same coercion — the module's stated purpose is to be
  the *anti-type-switch*: the caller hands over data and gets the behaviour's
  name back.
- `relation_has_edges` and `relation_orders_members` are both true only for
  `sequential`.
- Ten entries are declared in total. Four are groupings whose members relate by
  `none` rather than by concurrency or order — `section` and `nested_group` are
  groupings with no member-to-member relation — and the remaining six
  (`remote_host`, `profile_alias`, `member_palette`, `delegated_task`,
  `delegation_brief`, `cross_group_consult`) are declared with `relation=None`,
  which that module defines as *this is not a grouping at all*. Stating the six
  explicitly is the point: they share the reused word without grouping anything,
  and a silent omission is how one word ended up naming three unrelated things.

Two facts from that module's own docstring drive most of §6:

1. **A group chat is not a third rig family.** It is a stored roster with
   `sequential` off. The stated reason: there is no per-conversation membership
   column to resolve against.
2. **The relation between members is the discriminator, never a label and never
   a type switch the operator flips.**

`src/swarm/core/rig_addresses.py` confirms the two-family limit from the other
side: `RIG_KIND_DYNAMIC` (Sections) and `RIG_KIND_STATIC` (rosters), with a
distinct error code per failure — `ERROR_EMPTY`, `ERROR_INVALID`,
`ERROR_UNKNOWN_RIG`, `ERROR_UNKNOWN_ROLE`, `ERROR_AMBIGUOUS_ROLE` — and a
resolver that refuses to guess.

---

### 2.1 Variant 1 — chat bound to one original agent, multiple discussions of the same seat

**Verdict: EXISTS. Nothing to build.**

What proves it:

- **One row per discussion, keyed to a seat.**
  `swarm.models.ChatConversation` (`src/swarm/models/__init__.py`) has
  `conversation_id` as primary key and `agent_id` as an indexed column. Several
  discussions of one seat is simply several rows; the declared index on
  `(student, agent_id, -updated_at)` exists precisely for that listing.
- **Seat config is resolved at runtime, per turn, not snapshotted into the
  conversation.** `BlueprintBase._resolve_framework_chat_model` in
  `src/swarm/core/blueprint_base.py` calls `llm_task_routing.resolve_chat_model`
  against freshly-loaded config on every run, and
  `apply_agent_model_defaults` pins a bare agent's model from that same live
  route. The websocket's legacy chat path does the same in
  `consumers.respond_with_default_model`. Nothing on the conversation row
  freezes a model.
- **Per-seat operator settings are durable and allowlisted.**
  `agent_settings.merge_agent_settings` writes one JSON row per agent and
  rejects any key outside `_ALLOWED_KEYS`; secret-shaped keys are rejected by
  name. `agent_settings.is_new_chat_per_task` is the "fresh session per task"
  switch, already a seat property.
- **The SPA addresses a seat by kind and clears cross-seat state.**
  `webui/frontend/src/lib/seatRouting.ts` declares `SEAT_KIND_PARAM` as a
  `Record` over the whole seat-kind vocabulary — so a kind with no URL param is a
  compile error — and `SEAT_STATE_PARAMS` (session, model) is cleared on any
  seat change so nothing bleeds across.
- **Durable per-operator role wiring** is already in
  `src/swarm/core/role_assignments.py`, in the Django `UserPreference` JSON bag
  under its own key, with a validating writer that raises on an edge it cannot
  store rather than silently accepting it. Its own docstring is explicit that it
  is **storage only** — nothing there decides whether a wiring is consulted on a
  dispatch. A decision-routed group therefore has a durable store to reuse for
  operator-level wiring, and a documented reason not to assume that wiring implies
  behaviour.

The operator's phrasing "inheriting its config at runtime" is therefore already
the behaviour, and the right implementation of variants 2–4 inherits it for free.

---

### 2.2 Variant 2 — group chat, a message goes to all members

**Verdict: EXISTS, and is the reference implementation the other two variants
build on.**

What proves it:

- **Storage.** `team_rosters.py` normalises, validates, serialises and persists
  rosters to `team_rosters.json`. `upsert_roster` stores an explicit whitelist of
  fields; the code comments on it that a field missing from that dict is a
  setting that resets on every reload. **This matters for §6** — any new
  per-group property must be added to `normalize_roster`, `serialize_roster`
  and `upsert_roster`, not just to the UI.
- **The send-behaviour switch already exists and is exactly the shape variant 3
  needs.** `team_rosters.normalize_sequential` coerces the stored flag (absent,
  empty, `None`, `false`, `0` all mean off, so a roster written before the flag
  keeps fanning out). `grouping.relation_for_roster` reads the same flag with
  the same coercion.
- **Execution.** `team_roster_executor.execute_roster` runs members
  concurrently, bounded by `per_member_timeout`, isolating every member failure
  into its own `MemberResult` rather than failing the roster. `FanOutCancel`
  cancels one leg without touching siblings; a leg's status stream is
  `queued → running → done|error|cancelled`. A cancelled leg is omitted from the
  aggregate.
- **Per-member dispatch is by source prefix**: `blueprint:` instantiates and
  drains one turn, `cli:` one-shots an adapter, `remote:` goes through
  `remotes.operate`. `dispatch_target` is the single place that maps a member to
  a runtime.
- **Send wiring.** `consumers.py` dispatches on the presence of `params.team`.
  `team_roster_executor.team_send_fans_out` decides between the executor and the
  single-blueprint path; `team_rosters.blueprint_id_for_team_target` resolves
  the single-member case and, for `target=all`, falls back to the chief of
  staff rather than collapsing onto an arbitrary member.
- **UI.** `useChatSend.ts` builds `{team, target}` for a team compose;
  `lib/teamRosters.ts` owns the `ALL_MEMBERS_TARGET` sentinel and the
  `members=all` URL marker that makes an explicit "all members" pick survive a
  reload. `TeamComposer.tsx` renders the roster's relation.

**Two structural limits found, both of which shape §5 and §7:**

1. **There is no "some of them" target.** `resolve_members_for_target` accepts
   `all`/`*` or *exactly one* member id; anything else resolves to an empty list
   so callers fall back. `find_member` returns the first match. A selection of
   k > 1 has **no input** in today's executor.
2. **Roster size is unbounded, and member ids are not required to be unique.**
   `normalize_member` bounds id length and name length but there is no roster
   size cap and no duplicate-id rejection — only `add_member_if_absent` guards
   the *append* path. A posted roster with two rows sharing an id is accepted,
   and every id-keyed lookup then silently resolves to the first. This matters
   directly to any index-keyed enumeration (§5).

---

### 2.3 Variant 3 — decision routed: a decision model picks which member responds

**Verdict: the delivery half EXISTS for exactly one member; the decision half is
ABSENT; the model-resolution half is well built and reusable.**

What exists, and is genuinely useful:

- **A routing-strategy vocabulary already exists on a blueprint.**
  `agent_router/blueprint_agent_router.py` (`AgentRouterBlueprint._run_turn`)
  branches on `routing_strategy` ∈ {`auto_route`, `direct`, `router`,
  `consensus`}, with `target_agent` overrides. `views/agent_router_views.py`
  exposes it on a POST route and echoes a `routing_decision` block back.
- **A deterministic router exists.**
  `AgentRouterBlueprint.route_message` matches the message against
  `self._handoff_rules` — substring hits on a per-agent pattern list, longest
  pattern first. **This is not a model.** It cannot rank, cannot weigh, and
  cannot produce an out-of-set result.
- **An LLM-instructed-to-be-a-router exists, in shape.**
  `AgentRouterBlueprint._run_router_agent` runs a router agent with the
  specialists described in its instructions and hands it the consult tools. That
  is the operator's third tier ("an LLM instructed to act as a decision model")
  already present as a *pattern* — but it emits free text and delegates by tool
  call, so nothing constrains its answer to the member set.
- **The structured-verdict contract already exists and is the right precedent.**
  `core/classifier_verdict.py` implements "a decision role must finish by
  calling a named verdict tool; the runtime never scrapes a verdict from prose;
  if generation ends without it, inject a bounded number of continue nudges
  naming the tool; after the budget is exhausted, fail closed." `safety.py`'s
  `classify_pending_tool_call` consumes the resulting verdict structurally. That
  is precisely the shape a routing decision needs, already built, already
  tested, and already with the fail-closed semantics decided.
- **A "decision model" *type* already exists.** `llm_provider.py` declares
  `MODEL_TYPE_CATEGORIZER` alongside `MODEL_TYPE_CHAT`, with
  `is_categorizer_model_type` and an alias table that folds the System1/gate/filter
  vocabulary onto it. `llm_task_routing.resolve_for_task` already carries the
  rule that a chat task class must not resolve onto a categorizer. So the
  codebase already distinguishes "a model that answers" from "a model that
  decides" — it just has no caller that asks a categorizer to route a group.
- **Structured-output enforcement exists, in exactly one place.**
  `blueprints/suggestion/blueprint_suggestion.py` builds an agent with
  `output_type=` bound to a Pydantic model. That is the only structured-output
  enforcement in the tree, and it proves the framework supports it.
- **A tolerant JSON reader exists.** `consensus.safe_json` accepts a bare JSON
  object or one embedded in surrounding prose.

What is absent:

- **No decision model is bound to a group.** `ChatConversation` has no roster
  column and no mode column. `upsert_roster`'s stored whitelist has no
  dispatch/mode key. `normalize_roster` has no such field.
- **No roster dispatch mode exists anywhere** — not in the Python store, not in
  `lib/teamRoster.ts`, not in `TeamComposer.tsx`.
- **No enumeration decision exists.** Nothing anywhere renders a bounded
  candidate set for a model to choose from, and nothing validates a returned
  choice against that set.
- **No k-of-N selection input** in the executor (§2.2, limit 1).

**A name collision that must be respected.** `core/decision_question.py` is
**not** the decision model, despite the name. It formats and parses a fenced
`question` block that an agent emits so the *operator* answers a multiple-choice
question — its only callers are the Support builders
(`support_socratic.py`, `support_nl_blueprint.py`,
`support_interactive_create.py`). The related `core/agent_question.py` is the
transcript turn payload for an agent stopping to ask the operator, and it bounds
an enumeration at `QUESTION_MAX_OPTIONS = 12`. **Both are "ask a human", not
"choose a seat".** Any new module must not reuse either name.

**Where the operator's "up to hundreds of choices" precedent already lives:** the
one existing hard bound on a rendered enumeration is that 12-option cap in
`agent_question.py`. The tree has already decided, once, that a choice list
rendered for a human is bounded. §5 argues the model-facing bound should be
stated the same way.

---

### 2.4 Variant 4 — consensus: all members tasked, outputs collected, a final completion decides

**Verdict: PARTIAL. The algorithm exists twice; the wiring from a group chat to a
final completion does not exist; and the one code path that claims to do it is a
placeholder.**

What exists:

- **A real, tested panel→judge→synthesize service.** `core/consensus.py`:
  `run_consensus` runs a panel concurrently under a semaphore, never raises for
  a member failure, judges only the successful answers with `JUDGE_TEMPLATE`,
  parses the judge with `safe_json`, and returns a `ConsensusResult` carrying
  `answer`, `analysis` and every `results` row. `synthesize` prefers the judge's
  grounded answer and falls back to `most_corroborated`, which scores each answer
  by token overlap with the others rather than by length.
- **Its fallbacks are already the right ones.** No judge ⇒ most-corroborated, not
  longest. All panelists failed ⇒ empty answer and `ok` False. Both are stated in
  the module docstring as the contract.
- **It is composable as a tool.** `core/cli_tools.py` wraps a panel plus a judge
  into an async callable and `as_function_tool` into an openai-agents tool, so an
  orchestrating agent can reach for consensus on one sub-question.
- **A second, independent implementation of the same idea.**
  `core/moa/` — `MoAOrchestrator.collect → determine → optional act`, with
  `Determination`, `ParticipantOpinion`, and `moa/schema.py`'s optional
  structured proposal plus `score_proposals`. It has its **own** token-overlap
  corroboration (`moa/orchestrator.py` defines a second `_tokens` and a second
  scoring path), because it operates on `ParticipantOpinion`, not `CliResult`.
- **A third verdict-collecting blueprint family** (`cli_orchestrator`,
  `cli_planner`, `cli_recurse`, `cli_map`, `cli_roundtable`) imports
  `consensus.safe_json` to parse judge output.

What is absent, and what is wrong:

- **The blueprint's own consensus is a stub.**
  `AgentRouterBlueprint.run_consensus` exists and is reachable — `routing_strategy
  = consensus` calls it — but it runs its participants in a plain `for` loop
  (**serial**, not concurrent), and its "Synthesized Consensus Decision" line is
  a **hardcoded string** that is the same for every query. It never calls
  `consensus.synthesize`, `consensus.most_corroborated`, or any judge. This is
  the single most important finding for variant 4: a path that looks like the
  feature and produces a fabricated answer. It must not be extended; it should be
  either replaced by the real service or explicitly labelled non-answering.
- **`consensus.py` operates on `CliAdapter`, not on a group's members.**
  `CliResult` is produced by a CLI adapter. A group's members produce
  `team_roster_executor.MemberResult`, which has the same two fields consensus
  actually reads (`ok`, `text`) plus `member_id`, `label`, `kind`, `error`,
  `elapsed_ms`, `status`. There is no adapter and no shared protocol.
- **The judge is only reachable as a CLI adapter.** `run_consensus`'s `judge`
  parameter is a `CliAdapter`. A group's deciding seat is at least as likely to
  be an API seat.
- **Nothing consumes a `RosterRun` as a panel.** `chat/stubs_mixin.py`'s
  `respond_with_roster_run` records the aggregate as one assistant turn and
  **deliberately** leaves `produced_by` empty, because the row is the aggregate
  of N members and has N producers. A consensus synthesis row has exactly *one*
  producer — the judge — and saying so is a change to a deliberate decision that
  has to be argued rather than quietly made.
- **Nothing in the group-chat path calls `run_consensus` at all.** `consumers.py`
  never imports it.

---

## 3. The four variants mapped onto what exists

| Variant | Exists as | New mechanism needed? |
|---|---|---|
| 1. chat, one seat | `ChatConversation` + runtime seat-config resolution | **No** |
| 2. group chat, all members | roster + `execute_roster` + `{team, target}` send | **No** |
| 3. decision routed | *composition*: a group (§2) plus a decision step that picks a target | **One step**, plus a mode switch to enable it |
| 4. consensus | *composition*: a group (§2) plus a final completion over the collected results | **One step**, plus the judge-as-seat seam |

**The headline claim of this document: variants 3 and 4 are not new chat kinds.**
Both are a group chat with one extra step on send. The operator's own framing
says so — "a group whose incoming message *first* goes to a decision model" — and
the tree's `grouping.py` docstring already recorded the decision that a group
chat is not a separate family, for the same reason.

What is genuinely new, therefore, is narrow:

1. A **decision step** that runs before the executor, over a bounded candidate
   set, and produces a member selection.
2. A **synthesis step** that runs after the executor, over the collected results.
3. A **per-group switch** saying which of {fan out, route, consensus} a send does,
   plus wherever the decision model is configured.

Everything else — membership, storage, persistence, cancellation, per-member
isolation, streaming, UI surface, seat identity — is already built and is reused
unchanged.

---

## 4. Where the decision model is configured, and the explicit-vs-fallback rule

### 4.1 Where it is configured

**Proposal: on the roster, not in a new store, and resolved through the existing
resolver.**

- The roster gains a dispatch block (shape in §6.2). It names the decision model
  by **connection or catalog id**, never by an upstream model slug — for the
  reason `llm_route_probe.py` documents at length: a gateway alias is a weighted
  pool, so a durable seat label naming one upstream model is a falsehood that
  silently becomes wrong.
- Resolution goes through `llm_task_routing.resolve_binding`, which already
  distinguishes four distinct outcomes — missing, disabled, not-allowed,
  ambiguous — and refuses to resolve a bare model id when two enabled
  connections serve it. That is exactly the "no silent substitution" contract a
  routing decision needs, and reimplementing it would be a second source of
  truth for the same question.
- **An alternative worth putting to the operator:** the decision model could be a
  **seat addressed by role**, reusing `rig_addresses.resolve_rig_address`. The
  `gate` role already means "the seat that decides" in this codebase, and
  `gate_dispatch.py` already implements "resolve the rig's deciding seat and
  dispatch a pending decision to it". That would let an operator use a
  full-featured seat (with its own tools, config and transcript) as the decider
  instead of a bare model. The cost is that there is no `router` role in
  `ROLE_REGISTRY` today, and adding one is the five-coordinated-edits change
  `AGENTS.md` §3 requires. This is **question 3** in §10.

### 4.2 The precedence order

The ladder reuses the shape `llm_task_routing.resolve_for_task` already
implements — a resolver that returns *both* a resolution and a reason, and falls
back **loudly** with the operator-visible reason rather than silently. That
resolver already distinguishes `env` / `default` / `map` / `alias` / `auto` /
`fallback` in a `source` field and carries a `used_fallback` flag and a
`warning`. The decision ladder should have the same shape, because a routing
decision that quietly used a different model than the operator chose is exactly
the silent-substitution bug `resolve_binding` was written to prevent.

Proposed order, highest priority first:

1. **Explicit.** The roster names a decision model. It must resolve through
   `resolve_binding`. *Ambiguous* is treated as **not chosen**, with the
   operator-visible reason, and the ladder continues — because picking one of two
   matching connections silently is the failure mode that resolver exists to
   prevent.
2. **Categorizer-typed connection, if the operator has one enabled.** A routing
   decision is a categorizer-shaped job, and the model-type taxonomy already
   distinguishes it. This tier is a *fallback*, and it is the one place where
   the existing rule "a chat task class must not resolve onto a categorizer" is
   deliberately inverted: here the categorizer is exactly what is wanted.
3. **The auxiliary task class.** `resolve_for_task(TASK_CLASS_AUXILIARY)` —
   cheap and fast, which is the right shape for a routing decision. This tier
   automatically inherits the operator's `override_per_task` setting, the stored
   per-task map, and the auto-pick that applies when the operator has never
   opened Settings.
4. **The chat task class.** `resolve_for_task(TASK_CLASS_CHAT)` — "any configured
   chat model, completions or responses". Note the codebase already knows the
   distinction: `litellm_agent`/`BlueprintBase` drive openai-agents over the
   chat-completions route, and the configured profile carries a model type, so
   the ladder does not need to care which surface the operator connected.
5. **No route at all — see §4.4.**

### 4.3 Structured-output enforcement, and what happens when it is unavailable

Tiers 1–4 differ in *what can be asked of them*, so the enforcement has to be
per-route, not global:

- **Preferred:** a constrained output — the `output_type=` path the suggestion
  blueprint already uses, or a verdict tool whose argument is typed to the
  candidate set. Both are already reachable in this codebase.
- **Fallback:** the `classifier_verdict` contract — a named close tool, bounded
  continue nudges, fail closed. This works on any chat model and needs no
  provider support.
- **Refused:** scraping a member name out of prose. The tree has already decided
  this once, for gate and skeptic, and the reasoning generalises: prose scraping
  is what lets a model name something outside the set.

Which tier applies must be decided from the **connection's** declared
capability, not from the model id — again because `llm_route_probe` exists
because a gateway alias does not tell you what it really is.

### 4.4 When nothing is configured

**This needs an operator decision and is question 1 in §10.** The two honest
options are:

- **Fan out, and say so.** Task every member, and record on the turn that the
  send fell back to fan-out because no decision model resolved. The group chat
  still answers; the routing intent is visibly unmet.
- **Refuse and ask.** Task nobody, surface that no decision model is configured,
  and point at Settings.

This design does **not** choose silently, because the difference is "I asked one
expert and got one answer" versus "I asked two hundred seats and got a wall of
text", and the operator can only judge that for their roster. What this design
will insist on either way: **the fallback must be recorded on the turn**, never
invisible. A routing decision that degrades to a fan-out without saying so is
worse than an error, because the operator reads "one seat answered" on a send
that in fact woke the whole group.

---

## 5. How enumeration decisions are expressed and bounded

### 5.1 The cost, stated honestly

"Up to hundreds of choices" is three costs, not one:

1. **Context.** Each candidate needs at least an id, a name and enough
   description for the model to route on. The roster store already bounds a
   member name and a member description, so a hundred-member roster is a prompt
   of real size on *every* send.
2. **Reliability.** Enumeration accuracy degrades as the list grows. This is the
   failure the operator is describing, and it is why "just render them all" is
   not an answer.
3. **Latency and cost**, once per send.

And one correctness cost specific to this tree: member ids are **not guaranteed
unique** by `normalize_roster`, and `find_member` returns the first match, so any
id-keyed choice list is ambiguous on a roster that has duplicates.

### 5.2 Recommended: deterministic pre-filter, then a bounded enumeration

The recommended default is a **two-stage decision with no extra model call in
stage one**:

- **Stage 1 — deterministic pre-filter.** Rank the roster's members by cheap
  lexical relevance to the incoming message (role, name, description; the token
  helper already exists in `consensus.py`). Keep the top **K**. K should be a
  named, stored constant with a stated ceiling, in the same spirit as
  `agent_question.QUESTION_MAX_OPTIONS`.
- **Stage 2 — the decision model enumerates only the survivors.** The candidate
  list is rendered as `[{index, id, name, role, description}]`, with the message
  and the roster's purpose. **The model returns indices.** Ids travel with the
  candidates for validation and for the record, but the model never has to copy
  a 64-character id back — copying long opaque identifiers is where enumeration
  actually fails, and paying for ids in the prompt while asking for indices in
  the answer is the cheapest reliability win available.
- **When pre-filtering is not confident** — an empty or near-empty lexical match,
  a question that is not about the roster's subject — **widen to the whole
  roster** rather than route on a bad shortlist. Silently routing on three
  lexically-similar members is a wrong answer delivered confidently.

### 5.3 When hundreds are genuinely needed

If a roster is large enough that even K survivors is too many to render
reliably, the escape hatch is a **two-round decision**: summarise the roster into
coarse buckets in one cheap pass, decide the bucket, then enumerate within it.
This costs an extra completion and an extra failure mode (a bucket decision that
is wrong cannot be recovered from), so it should be opt-in per roster, not the
default. **It is question 2 in §10.**

### 5.4 The failure modes, defined — not left to chance

The operator is right that a decision model able to name something outside the
set is a routing bug. Every one of these must be a specified behaviour with a
test, not a consequence:

| Failure | Defined behaviour |
|---|---|
| **Returned choice is not in the candidate set** — unknown index, unknown id, or free text | **Reject. Do not fuzzy-match, do not substring-match, do not "closest" it.** A near-miss is exactly the routing bug. Then: one bounded retry, re-rendered with the valid set and an explicit note that the previous answer was not one of the options. If the retry also fails, escalate per §4.4. |
| **Empty selection** | Legal and meaningful: "no member claims this". Task nobody, record a decision card naming the empty result and why the group did not answer. |
| **Selection larger than the cap** | Truncate deterministically in candidate order and say so on the record. Never silently drop seats. |
| **Duplicate member ids in the roster** | The candidate renderer must de-duplicate, or (better) `normalize_roster` should reject duplicates on write the way it already rejects self-nesting. Until then an index-keyed choice list is the only unambiguous form. |
| **Decision model unreachable, timed out, or returned unparseable text** | Fall back per §4.2's ladder with the reason recorded on the turn. Never reinterpret prose. |
| **Decision succeeded, executor then failed for every selected member** | Record the selection *and* the failures. The operator must be able to see that routing worked and answering did not. |

### 5.5 Recording the decision

The decision must be a first-class turn fact, not a log line. The tree already
has the vocabulary: `ChatMessage.extra` carries typed turn keys through three
fixed-key whitelists (`chat_store._normalize_messages`, `chat_db`'s
`_TURN_EXTRA_KEYS`, `thread_load.public_message`), all fed by one shared
normalizer. A decision record — the candidate count, the pre-filter that ran, the
selected members, the route source, whether it fell back, and the operator's
reason when it did — belongs on that path, not in a bespoke side channel. This
is also what makes the failure modes above auditable after the fact.

---

## 6. One row type, or a property of a group?

### 6.1 The argument: a property

**My answer: a property of the group (a per-roster dispatch mode), not a fourth
row type.** Five reasons, in descending weight:

1. **They differ on send, not in identity.** A routed group and a fan-out group
   have the same members, the same stored shape, the same thread id, the same
   rail row, the same cancellation, the same per-member isolation, the same UI.
   The only difference is what happens between "the operator pressed send" and
   "the members were tasked". A row type is a statement about *what a thing is*;
   this is a statement about *what a send does*. `sequential` already made
   exactly this distinction and it is the strongest precedent in the tree: one
   stored flag, one coercion function, one derived relation name, one composer
   switch that renders only where it means something (`supportsSequentialRun`).
2. **A new relation would be *wrong*, not merely redundant.** `grouping.py` is
   keyed on the relation between members. Routing does not change that relation:
   a routed group is still `concurrent` — members answer at once, order means
   nothing — or still `sequential`. What routing decides is *which subset*
   answers. Since `relation_orders_members` and `relation_has_edges` are already
   meaningful and already true only for `sequential`, adding a third relation
   would either duplicate `concurrent` (collapsing a row the taxonomy forbids
   collapsing) or assert an ordering routing does not have.
3. **A third family has nothing to resolve against.** `rig_addresses` resolves
   against exactly two rig kinds. A new row type would need a third, and
   `grouping.py`'s docstring already records why that was refused for group
   chats: no column exists to hold per-conversation membership. A decision-routed
   group would inherit exactly the same problem.
4. **They compose.** A group can be sequential *and* routed. A group can be
   routed to exactly one member. A consensus group is a routed group that picks
   all of them and then adds a synthesis step. As a property these compose for
   free; as separate row types every combination needs its own type, and the
   taxonomy's "one name per distinct grouping behaviour" starts accumulating
   aliases for what is one behaviour with two axes.
5. **Reuse is the house rule.** `AGENTS.md` §4 says a second source of truth for
   the same question is a bug, not an abstraction. A fourth row type duplicates
   the entire roster store.

### 6.2 What the property would look like

Illustrative only — the exact key names are for the implementer to settle, and
must be added to `normalize_roster`, `serialize_roster` **and** `upsert_roster`
(the last is the whitelist that reaches disk) or the setting will silently reset
on reload.

```
dispatch:
  mode: fan_out | route | consensus      # absent means fan_out
  decision_model: <connection/catalog id>  # optional; absent means the §4.2 ladder
  max_candidates: <int>                    # the K from §5.2
```

The `mode` key is a **send-behaviour switch in the same family as
`sequential`** — which means, per the taxonomy's own anti-type-switch rule, that
the *behaviour* must be derived from stored data through one pure function, not
read from a label at the call site. `relation_for_roster` is the model to copy.

The composer switch should mirror `TeamSequentialToggle`: a real button, with a
hint that states the consequence, rendering **nothing** for a roster where it
would be meaningless — for example, a decision mode offered on a roster with one
runnable member, or on a roster whose members have no descriptions to route on.

### 6.3 What would change my mind

Stated up front, because this is the argument's weak joint:

- **If a decision-routed group must be addressable as its own rig** — resolvable
  in `role@rig` against its own catalog, with its own rail identity and its own
  conversation namespace — then it wants to be a row. A property on a roster
  cannot be a rig, because a rig is a thing you address.
- **If the decision model is a seat rather than a model** (§4.1's alternative),
  the tension gets worse, not better: a seat that is itself a member of the group
  it routes is a containment problem, and `nested_group` is the taxonomy's word
  for that. That combination should be a deliberate decision, not an accident.
- **If the mode needs different *membership lifecycle* rules** — for instance
  candidates owned by the router and not part of the group — then it is a
  different object.
- **If per-conversation mode matters.** If one roster needs to behave as fan-out
  in one thread and routed in another, the property has to move somewhere with
  per-conversation scope, and the absence of a per-conversation column becomes
  load-bearing rather than incidental.

---

## 7. The consensus path, end to end

For a roster whose dispatch mode is consensus:

**Step 1 — task every member. EXISTS.**
`team_roster_executor.execute_roster` with the normal all-members target,
concurrent, per-member timeout, per-member `MemberResult`, `FanOutCancel`
honoured. No new code. (If the roster is also sequential, the existing
`sequential` path runs; consensus over a relay is a different product question and
should be refused or explicitly allowed — see §10 question 4.)

**Step 2 — collect. EXISTS.**
`RosterRun.results`, each a `MemberResult` with `ok`, `text`, `error`,
`member_id`, `status`.

**Step 3 — adapt to the consensus type. MISSING, and small.**
`consensus.synthesize`, `consensus.most_corroborated` and `safe_json` are written
against `list[CliResult]`. `MemberResult` carries everything they actually read.
Two options:

- **Generalise the helpers** to a minimal structural protocol (anything with
  `ok` and `text`). Smaller diff, removes the type split, and makes the helpers
  usable by every panel producer.
- **Add a thin adapter** from `MemberResult` to `CliResult`.

Recommend the first. But note the tree already has **two** token-overlap
corroboration implementations (`consensus._tokens` and
`moa/orchestrator._tokens`), and the temptation to write a third for this path
is exactly the duplication `AGENTS.md` §4 forbids. Whichever way this goes, one
of the two existing implementations should be deleted or reduced to a re-export,
and a test should assert the tree has exactly one.

**Step 4 — the final chat completion. MISSING at this seam.**
The pieces exist and are not wired together:

- `consensus.JUDGE_TEMPLATE` already asks for the right shape — agreement,
  contradictions, gaps, unique insights, a grounded answer, and a done flag.
- `consensus.safe_json` already tolerates the judge wrapping it in prose.
- `consensus.synthesize` already implements the precedence: judge's grounded
  answer, else most-corroborated.

What is missing is **the judge as anything other than a `CliAdapter`**. The
group's deciding seat is at least as likely to be an API seat, and the API path
already exists elsewhere (`respond_with_blueprint` /
`respond_with_default_model`). So step 4 needs a judge that is resolved like any
other seat, and the decision model resolution in §4.2 is the natural thing to
reuse — the judge and the router are the same kind of job, run at a different
point in the send.

Two properties must be preserved from the existing service, because they are
already stated as its contract:

- **No judge ⇒ most-corroborated, never longest.** The docstring says the
  longest-answer rule "rewarded verbosity over agreement". Do not reintroduce it.
- **Every panelist failed ⇒ empty answer, not a fabricated one.** There is a test
  file (`tests/blueprints/test_no_non_answers.py`) asserting that a scripted
  panel must be *labelled as such* rather than synthesized into a consensus — the
  discipline is that a panel nobody ran is never dressed up as an answer. That
  must survive this wiring.

**Step 5 — record the result. Needs a change that has to be argued.**
`respond_with_roster_run` deliberately records the aggregate with an empty
`produced_by`, on the reasoning that the row is the aggregate of N members and
therefore has N producers and no producer of its own. A consensus synthesis is
**not** an aggregate — it has exactly one producer, the judge seat. Recording it
with a named producer is therefore *more* correct under the existing
`speaker_attribution` model, not less. But it is a deliberate decision recorded in
a comment, and changing it needs the argument made explicitly rather than a quiet
edit.

The decision/routing record from §5.5 rides on the same turn.

**Step 6 — what is left is a control.** The operator should be able to see, per
turn, whether the answer was the judge's, the most-corroborated fallback, or
nothing at all. `ConsensusResult.analysis` already carries the judge's own
agreement/contradiction/gap breakdown for the first case; the other two need
their own marker.

### 7.1 What should happen to the existing stub

`AgentRouterBlueprint.run_consensus` should be **replaced**, not extended. It is
reachable from a public route, it runs participants serially, and it emits a
hardcoded consensus sentence that is identical for every query. Leaving it in
place next to a real consensus path means the tree has two consensus
implementations, one of which answers without having asked anyone. Either it
delegates to `consensus.run_consensus`, or it stops claiming to be consensus.

---

## 8. What must not regress

These are the constraints any implementation of §4–§7 has to hold. Each names the
thing that currently enforces it.

**Seat identity.**

- `ChatMessage` carries `produced_by` and `speaker_agent_id` as **two** columns
  with two names, and blank means "not recorded" rather than "unknown seat" —
  every projection omits the key instead of substituting. A routed or
  consensus turn must not invent a producer, and must not collapse the two into
  one agent-shaped field. The enforcing reasoning is in the model comments in
  `src/swarm/models/__init__.py`.
- The aggregate-with-no-producer rule in `respond_with_roster_run` must survive
  for a fan-out (§7 argues the consensus case is the exception, explicitly).
- `rig_addresses.resolve_rig_address` must not be modified. It carries a distinct
  error code per failure condition and fails closed on ambiguity; `grouping.py`
  names it as untouchable for exactly this reason.
- `grouping.py` is the single declaration of grouping names and relations. §6 adds
  **no new grouping entry** — a dispatch mode is a send-behaviour property, and a
  new entry would be a fourth claimant to a name the taxonomy owns. If an
  implementer concludes a new entry *is* required, that conclusion has to be
  argued against §6.1 in review, not slipped in.
- The four seat kinds in `AGENTS.md` §3 (`api`, `cli`, `remote`, `team`, all
  subclassing `KindBase` in `kind_bases.py`) are unchanged. A decision model or
  judge that runs as a seat runs as one of those four; it does not become a fifth.

**Composer routing.**

- The composer provider picker lives in the composer row and may only set routing
  parameters — it must never switch the active seat and never overwrite
  `blueprint_id`. `lib/seatRouting.ts` is the enforcing helper: `SEAT_KIND_PARAM`
  is a `Record` over the whole seat-kind vocabulary (so a kind with no URL param
  is a compile error) and `SEAT_STATE_PARAMS` is cleared on any seat change.
- `ComposerProviderKind` in `lib/composerPicker.ts` already includes `team`, so
  the group chat is already reachable from the picker. A decision-mode control
  belongs **beside** `TeamSequentialToggle` in the composer, not in the top
  navbar, and it is a roster property — not a seat switch.
- A send to a group carries `{team, target}` and the SPA's explicit all-members
  marker (`members=all` in `lib/teamRosters.ts`) must keep working; a routed
  send must not make "all members" indistinguishable from "no choice made".

**Persistence.**

- The Django database is canonical for conversations: one `ChatMessage` row per
  message via `ChatRepository`; the `chat_store` JSON is a derived cache. A
  decision record added to turn `extra` keys must clear all three whitelists,
  through one shared normalizer — the pattern `agent_question.py`'s docstring
  documents, because a key missing from one whitelist vanishes there and nowhere
  else.
- Durable role wiring stays in `role_assignments.py`; per-agent settings stay in
  `agent_settings.py` under its `_ALLOWED_KEYS` allowlist. Neither store grows a
  group key. Singleton role cardinality is enforced at the write in
  `role_cardinality.py`, under a lock that spans the read, the decision and the
  write — a check held without the lock is the race that module exists to
  prevent, so a new role-bearing write must follow the same discipline.

**Failure discipline.**

- `classifier_verdict`'s bounded-nudge-then-fail-closed contract is not
  weakened. A routing decision must not become a path that guesses.
- `llm_task_routing`'s loud-fallback behaviour — a stored binding that does not
  resolve falls back **and names the pick that was set** — is the precedent for
  every fallback in §4.2.
- The `bootstrap` provider stays out of the general composer dropdown. It is for
  zero-config onboarding on the `starter-admin` seat only.
- Cancellation: a decision step that runs before the executor is itself a leg with
  a timeout, and an interrupted send must not leave a decision half-taken. The
  existing `FanOutCancel` semantics (one leg cancelled, siblings unaffected,
  a cancelled leg omitted from the aggregate) are the model.

---

## 9. Implementation surface, if the operator approves

Listed so the operator can size it. **This is a plan, not work that has been
done.**

| Change | Files that must move together |
|---|---|
| Dispatch mode on the roster | `team_rosters.py` (`normalize_roster`, `serialize_roster`, `upsert_roster`), `lib/teamRoster.ts`, the roster editor UI |
| Derived behaviour from stored data | `grouping.py` gets a sibling pure function in the shape of `relation_for_roster` — **not a new `Grouping` entry** |
| Decision step | one new module (name must not collide with `decision_question.py` / `agent_question.py`), called from the `params.team` branch in `consumers.py` before `execute_roster` |
| k-of-N selection | `team_roster_executor.resolve_members_for_target` currently accepts all-or-one; a selection needs a new input |
| Model resolution | reuse `llm_task_routing.resolve_binding` / `resolve_for_task`; no new store |
| Verdict contract | reuse `classifier_verdict`'s pattern rather than a second nudge implementation |
| Structured output | reuse the `output_type=` path from the suggestion blueprint |
| Consensus over a roster | generalise `consensus.py`'s helpers off `CliResult`; resolve a judge as a seat; de-duplicate the two existing `_tokens` |
| Turn record | one shared normalizer across the three `extra` whitelists |
| Composer control | beside `TeamSequentialToggle`, with the same "render nothing where it is meaningless" rule |
| Removing the stub | `AgentRouterBlueprint.run_consensus` either delegates or stops claiming to be consensus |

Gates for the eventual implementation are the five in `AGENTS.md` §2, unchanged.
No test may assert on literal source text, per `AGENTS.md` §2, and each new
assertion must be proven to go red when its property breaks.

---

## 10. Questions for the operator

These are the decisions only the operator can make. **Questions 1, 2 and 3 gate
implementation**; the design in §4 and §5 assumes an answer to each and says
which.

1. **Nothing configured — fan out, or refuse?** When no decision model resolves
   at any tier, should the send task every member with the fallback recorded on
   the turn, or task nobody and ask the operator to configure one? The design
   refuses to choose (§4.4). This is the difference between "one seat answered"
   and "the whole group woke up", so it should be your call per deployment.

2. **How should a hundreds-item enumeration be encoded?** The design recommends a
   deterministic lexical pre-filter to a bounded candidate set K, with the model
   answering in **indices** rather than ids, and — for rosters too large for even
   that — an opt-in two-round bucket-then-enumerate decision (§5.2, §5.3).
   Alternatives you may prefer: render the full list inline and accept the
   reliability cost; render ids only, with no descriptions, to save tokens at the
   cost of removing the model's only routing signal; or a fixed K with no
   escalation. **Please also state a ceiling for K** — the tree's one existing
   rendered-enumeration bound is twelve options in `agent_question.py`, which is
   a human-facing card rather than a model-facing choice, so it is a reference
   point rather than an answer.

3. **Is the decider a model or a seat?** The design's default is a model id
   resolved through `llm_task_routing`. The alternative is a **seat addressed by
   role**, reusing `rig_addresses` and the existing `gate` role concept, which
   would let the decider be a full seat with its own tools and config. The cost
   is that there is no `router` role today and adding one is the
   five-coordinated-edits change in `AGENTS.md` §3. This also interacts with
   §6.3: a decider that is itself a member of the group it routes is a
   containment question, and `nested_group` is the taxonomy's word for that.

4. **May a consensus group also be sequential?** Consensus over a relay means each
   member sees the previous replies before answering, which changes what "all
   members were tasked with the same question" means. Refuse the combination, or
   allow it?

5. **Is one row type or a property correct?** §6 argues for a property, with
   §6.3 naming what would overturn it. If you have a use in mind for a
   decision-routed group as an addressable rig in its own right, that is the
   answer that changes the design.

---

## 11. UNDETERMINED

Stated rather than guessed, per the brief:

- **Whether any operator configuration outside this tree already binds a decision
  model to a group.** I searched the Python and TypeScript sources and the docs
  directory; nothing under a name resembling a decision/routing binding on a
  group surfaced. I did not audit git history or closed issues, so I cannot rule
  out that such work shipped and was reverted.
- **The cost and latency profile of a hundred-member roster fan-out.** The
  executor bounds each member with a per-member timeout, but there is no
  measured figure in the tree, so §5's argument about "hundreds of choices" is
  argued from the shape of the input, not from a measurement.
- **Whether a LiteLLM-gateway connection can be asked for constrained output at
  all, in this deployment.** `llm_route_probe` exists precisely because a
  gateway alias does not declare its own shape; whether a given connection
  supports the structured path is a runtime property I could not determine from
  the source.
- **Whether the operator ever wants a decision-routed group in the rail as its
  own row** — i.e. whether §6.3's first "changes my mind" condition is real for
  them. That is question 5.

---

## 12. Proposed wording for `AGENTS.md`

`AGENTS.md` is not modified by this work. Two of its invariants are load-bearing
for §6 and neither mentions what this design adds, so if the operator approves
the design these are the words to add — proposed here rather than applied, so the
edit is a reviewed decision.

**After the grouping bullet in §3**, because the anti-type-switch rule is the
rule a dispatch mode has to obey:

> - **What a send does is a property of stored data, not a label.** A roster's
>   dispatch behaviour — fan out, route to a selection, or task everyone and
>   synthesize — is stored on the roster and read back through one pure function
>   in the shape of `grouping.relation_for_roster`. A call site that branches on
>   a display label instead is the same defect as branching on a `type` column.
>   Adding a dispatch mode is **not** a reason to add a `Grouping` entry: the
>   relation between members has not changed.

**And one observation, not an addition.** The `role@rig` bullet says the resolver
"distinguishes four error conditions"; the module currently exports five codes
(`ERROR_EMPTY`, `ERROR_INVALID`, `ERROR_UNKNOWN_RIG`, `ERROR_UNKNOWN_ROLE`,
`ERROR_AMBIGUOUS_ROLE`). Whether that is a stale count or a deliberate grouping
of two of them under one condition is not something this investigation can
settle from the source — noted for the operator, **not** applied.

---

## 13. Summary for the operator

Plainly, and this is the part that changes the size of what follows:

**Two of the four variants are already built. The other two are a group chat plus
one step each.**

- Chat bound to one seat: done.
- Group chat fanning out to all members: done, and it is the machinery the other
  two reuse unchanged.
- Decision routed: the *delivery* works today when the target is one member, the
  *model resolution* is a well-built ladder that is reusable as-is, and the
  *decision* — a bounded enumeration, a structured verdict, and any binding
  between a group and a decider — does not exist.
- Consensus: the algorithm is implemented and tested, twice, and neither
  implementation is reachable from a group chat. One code path that advertises
  itself as consensus is a placeholder that returns a fixed sentence without
  judging anything, and should not be built on.

So the real work is **configuration plus one routing step**, not a new chat kind.

---

## 14. Operator correction, and what a sequential live probe actually proved

Added after the operator reviewed §4. It corrects the design's framing and records
the evidence that existed when the correction was written. **No routing default in
this repository changes as a result** — §4's ladder stands as written, and the
correction below narrows what tier 2 and §4.3 may assume.

### 14.1 The correction

- **Decision-model integration is optional dedicated categorization.** It is not
  the default path and not a required installation. Its purpose is to be faster
  and cheaper than generative inference, and that purpose has to be *measured*
  before it is claimed (§14.3).
- **With only chat LLMs configured, schema-constrained LLM inference is the
  default.** That is §4.2 tier 4 doing the work on its own, and it is why tier 2
  is a conditional tier rather than the spine of the design.
- **A classifier service and a constrained chat LLM are separate capability and
  transport types.** They are not two spellings of one row. A dedicated decision
  endpoint has no Completions or Responses surface, so §4.3's per-route
  enforcement stays per route.
- **Both are subject to the same server-side candidate-ID validation.** §5's rule
  is one rule with two callers: whatever produced the verdict, the server
  re-derives the eligible member snapshot and validates the selection against it.
  A decision service that returns a member the snapshot did not contain has
  produced an invalid member ID, not a routing decision.
- **Never auto-pick a categorizer as a chat model.** The inverse inversion that
  §4.2 tier 2 performs — routing a decision onto a categorizer — is the one
  allowed exception and stays scoped to that single call. It must not leak into
  the general chat auto-pick, which continues to refuse categorizer-typed
  profiles.
- **Preserve the per-provider capability declarations and the existing catalogs.**
  Whether a route supports an enforced constrained output is a property the
  connection already declares; §4.3's "decide from the connection, not the model
  id" is unchanged and now also covers the dedicated decision transport.

### 14.2 What the sequential probe established

One read-only lane spent inference sequentially — one request at a time, globally
sequential, no restarts, no rebinding, no retries, no actuation — against the
configured decision endpoints. Deployment addresses, ports and model identifiers
stayed in untracked artifacts, as `AGENTS.md` requires.

For the one endpoint that answered, the probe established a **request and response
contract**, which is the only thing this section licenses the implementation to
rely on:

- A single decision request carries evidence text plus a map of candidate id to
  candidate label; a `choice` answer names one candidate id and returns a
  probability per supplied candidate, plus an explicit abstention primitive that
  moved with the evidence.
- **Server-side rejection works and was exercised:** an empty candidate set, a
  `choice` question with no candidate map, and a body missing the question map
  were each refused with a client error. No probe returned a selection from an
  empty member set.
- Output was **deterministic across two independent runs and input-dependent**:
  two requests carrying the same evidence but with the candidate map's key order
  reversed returned materially different probabilities.
- **Order sensitivity is real.** Reversing only the key order moved the reported
  top-1 probability substantially. §5's snapshot rule is therefore load-bearing
  for reproducibility, not only for dispatch safety: the same roster can produce
  a different distribution depending on mapping order, so the snapshot that
  encoded the candidates must be the snapshot the verdict was validated against.
- **The service's own `confidence` field is not the top-1 probability** and moved
  under the same permutation. §5.5's recorded explanation must not surface it as a
  probability, and no threshold may be derived from it without a calibration
  study that has not been run.

The probe also produced two negative findings that constrain the design:

- **The supposed failover twin never answered.** No listener was bound on that
  host, so no agreement test ran. Per the correction, an equivalent service twin
  is **failover, not a second vote**: twins share one contract and one model
  family, so agreement adds no statistical independence. Today there is no
  failover demonstrated at all.
- **The local research arms are not decision providers.** They expose
  pre-sampling token logprobs truncated at the top-k of a large vocabulary, not a
  distribution over the supplied candidates; renormalizing over the candidate set
  inflates whatever number it produces purely by convention, and substring
  aggregation mixes unrelated tokens into a member. One arm did not emit a member
  label at all. They are diagnostics. A disagreement between them and the decision
  service resolves to **abstention or manual selection**, never to the larger
  confidence.

### 14.3 What was not proved, and the gate that stays open

The probe measured one bounded sequential run: valid and rejection calls against
one endpoint, refused attempts against the unreachable twin, and one call each
against the research arms. It did **not** measure, and nothing here may be read as
having measured: calibration, accuracy at scale, high-availability independence,
cost, or speed against a generative baseline. A passing health check, a mock
endpoint, or a diagnostic ranker is not a decision provider.

One methodological correction belongs here too, because it bounds §14.2 further.
Input-dependent probabilities **cannot by themselves** exclude an
input-dependent mock: a template that varies with its input would produce the
same observation. The narrower support for "this endpoint serves a real
single-pass classifier with the documented contract" is the combination of
inspected source, weights and configuration with the bounded live smoke — not the
smoke alone, and not the fact that the service answered.

Consequently these acceptance items remain **open**, and no implementation may
close them by assertion:

1. A second live endpoint answering both a health check and a real decision
   request, before any failover or agreement claim is made.
2. Identical probabilities from both endpoints to a stated precision, before
   "twins agree" is written anywhere.
3. A pre-registered held-out set meeting a stated accuracy floor on
   absent-evidence and negation items, and a permutation test with a stated
   tolerance on `max |Δp|` — before any number is called a confidence.
4. A reliability diagram on held-out data before the service's confidence field or
   any renormalized LM logprob reaches a threshold, a ranking, or the UI.
5. A measured end-to-end selection over a large roster with recorded input bounds.
6. A published failure-mode taxonomy the client actually enforces: malformed
   output, invalid member ID, empty candidate set, timeout, no usable model, and
   cross-arm disagreement resolved by abstention.