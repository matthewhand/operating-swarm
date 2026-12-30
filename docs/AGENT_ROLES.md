# Agent roles: support, gate, skeptic, engineer

Users assign a first-class **role** on each agent so the AGENTS sidepane can
highlight them and so a team can relate one agent's output to another's input
via openai-agents **`as_tool` / handoff** — not extra concurrent Grok / OMB /
Rakazo seats.

| Role | Sidepane classes | What it does |
|---|---|---|
| `default` / `none` | (no badge) | Ordinary worker. No special wiring. |
| `support` | `os-agent-role-support` `data-role="support"` | Support seat (REQ-7 / REQ-137 / REQ-154). First-run journey onboarder **and** the only global role that can `create_agent` / `archive_agent` (with API CoS). |
| `gate` (`tool_gate`) | `os-agent-role-gate` `data-role="gate"` | Classifies a **pending tool call** as dangerous or not via `submit_gate_verdict` (yes/no). |
| `skeptic` | `os-agent-role-skeptic` `data-role="skeptic"` | Reviews whether the original prompt was accomplished via `submit_skeptic_verdict` (pass/fail). |
| `chief_of_staff` (`cos`) | `os-agent-role-chief_of_staff` `data-role="chief_of_staff"` | Talks to any team. API CoS also gets create/archive tools (REQ-154). CLI CoS does not (v1). |
| `engineer` | `os-agent-role-engineer` `data-role="engineer"` | Implementer seat (software-dev / Chatty). Badge only. |
| `suggestions` | `os-agent-role-suggestions` `data-role="suggestions"` | Prepares 3–4 quick-select chips after a turn (REQ-85). Chips come from the `{"suggestions": [...]}` JSON contract; free-form text is dropped. |
| `filter_in` (`filter-in`) | `os-agent-role-filter_in` `data-role="filter_in"` | #1743. Boolean gate on the **user's prompt**, before the main model runs. `submit_filter_in_verdict(verdict="allow"\|"block")`. |
| `filter_out` (`filter-out`) | `os-agent-role-filter_out` `data-role="filter_out"` | #1743. Boolean gate on the **assistant's reply**, before it is shown or stored. `submit_filter_out_verdict(verdict="allow"\|"block")`. |

Chrome stays **badge-only** (REQ-67 / #396): no row fill or left-border accent.

## The two filter seats (#1743)

A filter seat is addressed `filter_in@<rig>` / `filter_out@<rig>` and resolves
the same way `gate@<rig>` does: exactly one seat of that role in the caller's own
rig, or an error rather than a guess (`swarm.core.filter_dispatch`).

* **Canonical ids are underscored.** `normalize_agent_role` folds `-` to `_`
  *before* the registry lookup, so a hyphenated canonical id would be unreachable
  and would silently degrade to `default`. The hyphen spellings are published as
  aliases instead.
* **The allowlist is two values.** `allow` and `block`. A bare boolean,
  `{"allow": bool}` or the token are the three accepted shapes; anything else —
  a missing `allow`, a string `"allow": "no"`, `1`/`0`, prose, an empty body — is a
  **no answer**, and a no answer means **no action**. There is no confidence
  floor and no abstention threshold: the repository holds no measurement for one.
  See `swarm.core.filter_verdict`.
* **A filter that takes no action is not silent.** The turn continues and a
  status line says which filter, about what, and why (`not_configured`,
  `malformed_answer`, `filter_not_consultable: ambiguous_role`, …).
* **Backends.** `signal: service` posts to a decision endpoint
  (`SYSTEM1_BASE_URL` by default — the System1 categorizer is the default
  backend), `signal: llm` asks the resolved chat model for a strict structured
  boolean. Configured per seat in the operator environment
  (`SWARM_FILTER_IN_DECISION`, `SWARM_FILTER_OUT_DECISION`); unset is `off`, which
  is the pre-1743 behaviour exactly. A configured backend that fails takes no
  action and is **never** replaced by the other one.
* **Streaming limit.** `filter_out` redacts before persistence. Partials a
  genuinely streaming seat already put on the wire cannot be retracted;
  non-streaming suppression is the hard property.

## Two invocation modes (REQ-191)

A seat with a role runs in two modes. Full contract: [ADR-010](./adr/010-role-agent-invocation-modes.md).

| Mode | Who | Context |
|------|-----|---------|
| **A — Human chat** | Operator on `/chat` | Role-aware configure/discuss prompt + **this thread** (wide context). |
| **B — as-tool / handoff** | Other agents / graph | Execution prompt + **caller context** and the **latest message**. Not the role agent’s private configure thread. |

SPA Chat shows a dismissable tip on the pane when the selected agent has a role. Role-less seats (`default` / `none`) skip it. Mode B payload wiring is a follow-up; mailbox `send_message` (ADR-009) is Mode A on the target chat.

## Conversation input and output role bots

A separate conversation-scoped plan assigns eligible API bots to ordered
input and output transformations around the main direct API turn. Unlike
global role badges and Boolean filter seats, these assignments are local to
the conversation; an eligible bot can contribute a plain-text transform
without changing its global role.

An active signed-in owner assigns up to four input and four output stages
from the conversation header. The input plan is applied to the admitted
plain-text message; the output plan acts on the approved main answer.
Each assigned bot uses its exact configured API model, with no tools or
inherited conversation history. Configured Boolean gates are consulted for
changed intermediate text before it is passed onwards. Structured action
payloads are preserved. Stable stage receipts and producer links bind the
approved final reply to the main bot and producing role. Cancellation and
interruption retain their receipt; assigned role stages are not replayed
automatically. The background completion wake does not bypass an assigned role plan.

See [workspace instructions](guides/workspace.md#assign-input-and-output-role-bots)
and internal reference omitted from source export.
The conversation role plan is distinct from team roster edges, the
`filter_in` / `filter_out` Boolean roles, and automatic background work.

## Blueprint default role (REQ-75)

Python blueprints remain the source. A recipe may declare:

```python
metadata = {
    "role": "gate",          # gate / skeptic / cos / engineer / support / none
    "workflow": "as_tool",   # optional: handoff | as_tool (hint only)
}
```

Creating an agent from that blueprint (or re-picking it in the agent editor)
assigns that default role. Catalog / picker show the role as a badge.

**Override rule:** changing Role in the agent editor is agent-scoped and wins
over the blueprint default. Re-picking a blueprint re-applies that recipe's
default role **unless** the operator has explicitly overridden Role. `none`
and a missing `role` mean no badge.

v1 `workflow` is metadata + apply-on-create — not a new orchestration engine.
There is no `webui` blueprint kind; pickers hide leftover `django_chat` /
`kind=webui` rows (#419 already retired that recipe).

Also: `.os-agent-role-badge` for the optional label chip; `.os-agent-dot[data-role=…]`
for the accent. Support should **reuse these class names**, not invent a parallel set.

## How Support should talk about it

* **Roles are seats, not models.** Assigning `gate` or `skeptic` does not add
  another Grok / LiteLLM / OMB seat. It wires an openai-agents specialist.
* **Gate is default-open.** If no gate is wired to the team, every tool call is
  approved and the user is never asked. The gate only applies when a `gate`
  (or `tool_gate`) role is actually on the roster.
* **Dangerous ≠ denied.** A wired gate that says yes (dangerous) via
  `submit_gate_verdict` **elicits** the user. Safe calls go through without a
  prompt. The runtime never parses YES/NO from chat prose. If the model stops
  without the tool, it is nudged (default 3 times) then **fail closed**
  (needs-human / block).
* **Skeptic is a bounded retry, not a nag.** It finishes with
  `submit_skeptic_verdict`. On fail, findings are handed back to the original
  agent (max 2 retries). On pass, stop. Missing tool → nudges, then FAIL.
  Do not surface extra critique to the user. Do not parse PASS/FAIL from prose.

## Wiring

```
User prompt
    │
    ▼
Original agent  ──pending tool──►  gate.as_tool  ──submit_gate_verdict──►  elicit if dangerous
    │
    ▼
output
    │
    ▼
skeptic.as_tool(original prompt + output)
    ├── submit_skeptic_verdict(pass) → stop (do not nag)
    └── submit_skeptic_verdict(fail) → findings → original agent (retry ≤ 2)
```

Code:

Lifecycle (REQ-154 / #562): Support and API CoS share `create_agent` /
`archive_agent` / `restore_agent`. Ordinary roles do not. See
[AGENT_LIFECYCLE.md](./AGENT_LIFECYCLE.md).

* `swarm.core.agent_roles` — normalize, roster, CSS class names, API payload
* `swarm.core.agent_lifecycle` — Support/CoS create + archive + purge
* `swarm.core.classifier_verdict` — verdict tools + continue nudges (REQ-108)
* `swarm.core.tool_gate` — `approve_pending_tool_call` (fail-open when unwired)
* `swarm.core.skeptic` — `run_with_skeptic` (bounded as-tool loop)
* `swarm.core.gate_dispatch` — routes a pending call to the rig's `gate` seat
* `swarm.core.persona_dispatch` — dispatches work to `engineer@rig` and gates it
  on `skeptic@rig`
* `swarm.core.persona_tools` — deny-all-then-re-allow tool grants, narrowed at
  construction
* Team Creator select **Agent role** → generated `AGENT_SPECS[].role` + metadata
  `gate_agent` / `skeptic_agent` / `agents[{name,role}]`
* `GET /v1/blueprints/` includes `role`, `agents`, `gate_agent`, `skeptic_agent`, `suggestions_agent`, `workflow`, `webui`
* Consumer **Use suggestions** toggle (`use_suggestions` on `/v1/agents/<id>/settings/`) wires the role as-tool. Chips are chrome, not LLM context.

Unwired gate proof: `tests/core/test_tool_gate.py` asserts `elicit_fn` is never
called when no gate is on the team.

## Where the skeptic's verdict is consumed

`swarm.core.skeptic` is the bounded as-tool loop; `swarm.core.persona_dispatch`
is the dispatch that *gates* on it, and the gate is one predicate —
`PairRecord.releasable`. The order is fixed and stated:

1. the **engineer** runs, and its output is **staged** on the pair record
   (`pdis_…`), never returned to the caller;
2. the **skeptic** reviews, seeing the prompt plus the staged output
   (ADR-010 mode B);
3. **`pass`** releases the staged output — the only path out;
4. **`fail`** discards the staged output, hands the findings back to the
   engineer, and advances the retry counter;
5. retries exhausted, the skeptic unresolved, or the skeptic resolved
   *ambiguously* → escalate to the operator and release nothing.

There is no code path that returns the engineer's work without a
`submit_skeptic_verdict(pass)` behind it. `tests/unit/test_persona_dispatch_1955.py`
asserts this by constructing a dispatcher that releases anyway and requiring the
predicate to catch it.

Two policy numbers are named configuration rather than constants:
`persona_review_retries` (default **2**, the bound this document already states
above) and `persona_max_inflight_pairs` (default **2**, equal to the delegation
registry's per-parent leg cap). Both resolve environment → `swarm_config.json` →
default. The cap bounds concurrency, not admission: a pair over it is a durable
`queued` record, never a refusal.

A rig with **two** skeptic seats escalates rather than picking one, matching
`gate_dispatch`'s fail-closed rule. A rig with **no** skeptic escalades too — a
review that cannot happen is not the same as no review being needed — whereas a
rig with no engineer does not dispatch at all and withholds nothing.
