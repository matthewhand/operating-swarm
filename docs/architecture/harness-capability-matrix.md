# Harness capability matrix — the kind level

The operator's question: **can we develop through OS against a variety of harness
types, or does only one of them work?**

This is the **kind-level companion** to
[Provider and harness capability evidence](../reference/provider-capabilities.md).
That document is the authority on evidence labels for a *provider or harness*
(fixture verified / source only / not supported / not verified live), and this one
does not restate or replace it. What it adds is the three things that doc
deliberately does not tabulate, because a per-provider table cannot express them:

1. the **four seat kinds × the six declared capability axes**, read out of the
   kind bases with their stated reasons;
2. the **declaration catalogues** themselves — every catalogued CLI's
   list/resume/export capability, and every declared remote implementation's axes
   — which the existing doc refers to as *"adapter-specific; consult the
   native-session evidence"* and *"remote-specific"* rather than tabulating;
3. the **`configured` state**, which sits between the existing doc's *source only*
   and *not verified live* and is the one the operator's dogfood question turns
   on.

It is not a wish list and it is not a second parity contract. The contract is
[interface-parity.md](interface-parity.md); the dated evidence is
internal reference omitted from source export, which
says in its own text that full parity is **not** demonstrated.

---

## 1. Four things that are constantly confused

| | what it is | owner |
| --- | --- | --- |
| **kind** | one of four first-class seat templates. A *category of runtime*, not a product. | `src/swarm/core/kind_bases.py` — `api`, `cli`, `remote`, `team` |
| **provider** | a vendor endpoint an `api` seat points at. A provider is **not** a fifth kind and gets no seat abstraction. | configured LLM profiles; the composer's rows come from `webui/frontend/src/lib/composerSources.ts` |
| **harness** | the concrete native agent behind a seat: a CLI executable, a remote implementation, an API workflow. Several harnesses implement one kind. | CLI registry in `src/swarm/core/cli/`; remote catalogue in `src/swarm/core/remotes.py` |
| **capability** | one axis a seat *declares* it has, with a reason when it does not. | `kind_bases.seat_capability` / `seat_capabilities` |

`AGENTS.md` §3 makes the first separation load-bearing: four first-class kinds,
all subclassing `KindBase`, and **no parallel abstraction outside that
hierarchy**. A table that listed "Codex, OpenCode, Grok, agy" as four *kinds*
would be wrong on the vocabulary even where the capabilities are right.

## 2. Evidence states, reconciled with the existing vocabulary

The existing evidence labels apply unchanged. This document adds **one** state,
because the operator's question needs it and nothing in the tree expresses it.

| state | meaning | maps to the existing doc's labels |
| --- | --- | --- |
| **declared** | the code says this kind or harness has the axis, with a stated reason where it does not. | *source only* |
| **configured** | a deployment has resolved a concrete seat, connection or credential for it. | **new** — sits between *source only* and *not verified live* |
| **live-measured** | a real turn reached the harness and its output came back through canonical OS history, with a receipt. | *fixture verified* covers the adapter; only a real receipt covers a deployment |

**Why `configured` had to be added.** A session-list endpoint returning HTTP 200
with rows is a **configured** fact and nothing more. It says the store was found
and read. It does not say:

- that any of those sessions can be **resumed** — resumability is a separately
  declared argv, and a harness can have a store with no resume path at all;
- that a resumed session **executes** a turn;
- that the output reached **canonical OS history** (`ChatRepository`'s
  `ChatMessage` rows — `AGENTS.md` §3: the database is canonical and the
  `chat_store` JSON is a derived cache);
- that the seat is **configured on this deployment at all**. A discoverable CLI
  executable is not a seat; the deployment's agent list is the authority on that,
  and it is answered there rather than here.

Listing sessions successfully across several harnesses is therefore a
**configured** result with a narrow reading, and it is reported as exactly that —
never as "it works".

## 3. The four kinds × the six declared capability axes

**Declared.** Read from `kind_bases.seat_capabilities(base)`; the axis vocabulary
is `kind_bases._capability_names()`, so a new axis appears here without anyone
editing this table. An axis a kind does not declare resolves to `enabled=False`
with the reason *"Not declared by this seat kind"* — doctrine rule 4: **a
capability nobody declared is never invented.**

| axis | `api` | `cli` | `remote` | `team` |
| --- | --- | --- | --- | --- |
| `attach` | ✅ | ❌ *file attachments aren't supported for CLI seats* | ❌ *…for remote seats* | ✅ |
| `compact` | ✅ | ❌ *a CLI keeps its transcript in the provider* | ❌ *the transcript belongs to the remote provider* | ✅ |
| `plugins` | ✅ | ❌ *available on API and blueprint seats* | ❌ *same* | ✅ |
| `routines` | ✅ | ❌ *routines drive swarm-side scheduling* | ❌ *same* | ✅ |
| `coordination` | ❌ *not declared by this seat kind* | ❌ *same* | ❌ *cross-agent coordination is a team-seat capability (#813)* | ✅ |
| `parallel_fan_out` | ✅ | ❌ *a CLI host is process-at-a-time* | ❌ *the turn belongs to the remote provider* | ✅ |

**What this table already answers.** Running a turn and streaming it back is the
**only** axis every kind declares positively — because `run()` is the kind contract
itself (`KindBase.run`), not a capability. Everything else is a deliberate
per-kind difference with a written reason, which is why this project must never
ship "one uniform behaviour across all providers" as a feature.

`cli` additionally declares two **provider-level** axes a kind table cannot show,
because they are declared per harness rather than per kind: `cli_slash_commands`
(a CLI-native slash command, with `available=False` marking one the CLI cannot run
in a non-interactive print-mode session) and `cli_compact` (a provider-native
compact argv; `None` until a CLI's real compact command is verified). Both are read
through `CliKindBase.slash_command()` / `supports_cli_compact()` — declared
support, never inferred from the executable's name.

## 4. The catalogued CLI harnesses × session operations

**Declared.** These are the rows
[provider-capabilities.md](../reference/provider-capabilities.md) points at with
*"adapter-specific; consult the native-session evidence"*:
`swarm.core.cli.sessions.list_sessions_catalog()`, the machine-readable
list/resume/export table for every catalogued CLI.

`works` means a real list argv **or** a real provider store exists.
`paste-only` means the harness has a resume path but no way for OS to enumerate its
conversations — which A-049 records as **a correct answer, not a missing feature**.

| CLI harness | session list | how | resume | export | declared basis |
| --- | --- | --- | --- | --- | --- |
| `agy` | `works` | provider store | ✅ | `summary` | store default resolved |
| `claude` | `paste-only` | — | ✅ | `summary` | `resume_argv` without a list path |
| `codex` | `works` | provider store | ✅ | `summary` | store default resolved |
| `gemini` | `paste-only` | — | ✅ | `summary` | `resume_argv` without a list path |
| `grok` | `works` | **list argv** | ✅ | `summary` | catalogued list command |
| `kilocode` | `paste-only` | — | ❌ | `summary` | no list path and no resume argv |
| `ocr` | `paste-only` | — | ✅ | `summary` | `resume_argv` without a list path |
| `omp` | `works` | provider store | ✅ | `summary` | store default resolved |
| `opencode` | `works` | **list argv** | ✅ | `summary` | catalogued list command |
| `pi` | `paste-only` | — | ✅ | `summary` | `resume_argv` without a list path |
| `qwen` | `works` | provider store | ✅ | `summary` | store default resolved |

**Three things this table says that a uniform table could not.**

1. **No catalogued CLI declares a transcript export.** Every row is
   `export_capability: summary` with no export argv — so "hop this conversation
   into another seat" carries an honest summary, not the native transcript. That
   is why `export_capability` has three values rather than a boolean.
2. **`works` comes from two different mechanisms** — a catalogued argv (`grok`,
   `opencode`) or a provider store directory (`agy`, `codex`, `omp`, `qwen`). A
   store is *read* by OS; an argv is *executed* by OS. Only the second is evidence
   that the harness can be asked a question at all.
3. **`kilocode` has neither.** An empty picker for it is the correct answer, and
   the UI must say so in words rather than render an empty list — A-049's whole
   point.

**A deployment's discovered executables are a `configured` fact about that
deployment, not a row here.** Which of these eleven has a *seat* is answered by
that deployment's agent list, never by the executable being on the host.

## 5. The declared remote kinds × their remote capability axes

**Declared.** `swarm.core.remotes.remote_kind_catalog()`. These are
*implementations of the one `remote` kind* (ADR-011), not extra kinds — which is
why the capability differences are per-implementation rather than per-kind. The
existing doc's row for these reads *"remote adapter owns the binding"* and
*"remote-specific"*; this is the declaration catalogue behind that.

| remote | transport | agents | sessions | routines | elicit questions | interrogate | server-managed context |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Hermes | http | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| AnythingLLM | http | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Open WebUI | http | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| Flowise | http | ✅ | ✅ | ❌ | ❌ | ❌ | ✅ |
| n8n | http | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| OpenMousBot | http | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| Rakazo | http | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| **Herdr** | **cli** | ✅ | ❌ | ❌ | ❌ | ✅ | ✅ |
| Swarm | http | ✅ | ❌ | ❌ | ❌ | ❌ | ❌ |
| TrueForge | http | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ |
| Tencent Octop | http | ✅ | ✅ | ❌ | ❌ | ❌ | ✅ |
| OpenMuse | http | **❌** | ✅ | ❌ | ✅ | ❌ | ✅ |

All twelve declare `health: true`, `send: true` and `list: true`. Everything else
differs, and two rows are worth reading twice:

- **Herdr is the only `cli`-transport remote and the only one that can
  `interrogate`.** It is the path the operator asked to be compared against
  OpenRig before either is removed; that comparison is
  [openrig-alignment.md](openrig-alignment.md), and no removal decision has been
  made.
- **OpenMuse is the only remote with `agents: false`.** A picker offering agent
  selection for it would be offering a capability its owner declines.

**Nothing here is `configured` or `live-measured`.** It is a declaration
catalogue: what the interfaces use to decide what to *offer*. Whether a remote
answers is a separate question with a separate receipt, and the
[seats/harnesses contract](seats-harnesses-personas.md) requires that the two
never be reported as one.

## 6. Operations that are NOT uniform — and must never be described as if they were

This is the section the question actually turns on. Each row names the owner that
makes the difference, so "it works on one provider" cannot be read as "it works".

| operation | where it exists | where it does not, and why | owner |
| --- | --- | --- | --- |
| **stream interruption at the tool-return seam** | the **streaming API** turn. `run_with_turn_seam(..., stream=True)` holds the SDK producer at a semantic generation/tool boundary until the consumer has saved the applied tool results, so an interrupt can land *between* a tool returning and the next generation starting. | non-streaming API calls use `Runner.run` unchanged, and the module states outright that **"CLI and remote subprocesses do not use this mechanism."** There is no equivalent seam on a subprocess: the only interruption available is cancelling the process. | `src/swarm/core/turn_seam.py`; the fixture-verified transport results are in [provider-capabilities.md](../reference/provider-capabilities.md#api-transports) |
| **interactive approval inside a turn** | API seats with swarm-side tools. | a durable background job **refuses** a seat that requires interactive approval, twice and by name: `ValidationError("This seat requires interactive approval; use an interactive turn.")` and `RuntimeError("Interactive approval is unavailable for a background job.")`. | `src/swarm/core/chat_jobs.py` |
| **durable background job** | API seats only: `spawn_job` / `start_job` / `run_job` / `cancel_job` / `finish_job` / `expire_jobs`, with a lease, an idempotent `request_id`, and the docstring's own limit: *"interrupted tool work is never replayed."* | **CLI seats are refused by name**: `ValidationError("Background chat currently supports API seats only.")`. An API job receipt is therefore **API-only proof** and is never a CLI durable-job proof. | `src/swarm/core/chat_jobs.py` |
| **tools, and the tool-call schema on the wire** | API seats, through the openai-agents graph; `turn_phase` emits the `tool_status` frames the SPA renders. | a CLI seat runs a native process whose own tool protocol OS does not own; a remote seat's turn belongs to the remote provider. The composer's model stage tags rows by axis (`model` / `session` / `blueprint` / `team`) so a session is never offered as a model. | `ApiKindBase`, `core/turn_phase.py`, `webui/frontend/src/lib/composerPicker.ts` |
| **in-app browser / sandbox display** | a sandbox **display** pane opened from the header. Availability is its own signal, distinct from the reason: `ComputerControlStub` renders the sandboxed preview iframe when the server reports a live display, and a stated reason when it does not — with the internal reason codes never reaching the operator, since each maps to friendly copy while the raw code stays in `data-reason`/`title`. | this is **not** one of the six declared kind axes, and that is the point: it is gated by a server-reported reason rather than by a kind's declaration, so it cannot be inferred from `seatKind` and must not be tabulated as if it could. | `webui/frontend/src/components/ComputerControlStub.tsx`, mounted by `features/chat/ChatHeader.tsx` |
| **native session binding** | CLI and remote seats keep their **own** native session; OS records the binding and the thread identity, and `resume_argv` decides whether a stored id may be replayed. | an API seat has no native session to bind. One writer per native session is a hard rule: an **active** native session is observed, never silently launched a second time. Whether a *specific* stored id is resumable is decided by that harness's own native store on that deployment — not by a repository constant — which is why no row above claims a resumable id is resumable. | `core/session_policy.py`, `core/cli_adapter.py`, `core/cli/sessions.py` |

**The row to quote.** A single stop button, or a single "interrupt this turn"
affordance, cannot mean the same thing on all four kinds. On a streaming API turn
it can land at a tool boundary; on a CLI or remote subprocess it cancels a
process. Both are legitimate; presenting them as one uniform capability would be a
claim the code does not support, and the operator has already directed that
**only the API streaming client can be relied on to steer at the tool-return
seam**.

## 7. What is deliberately NOT claimed

Named here so a later reader does not have to infer an omission from silence, and
so no reader mistakes this document for a parity pass.

| workflow | state | why, and who owns it |
| --- | --- | --- |
| **CLI durable background jobs** | **missing** | `chat_jobs` refuses non-API seats by name. Other work is in flight on the CLI/HTTP side; this document does not mark it complete and does not duplicate it. |
| **canonical HTTP send history for a direct (non-durable) send** | **missing** | reported by the operator's own dogfood review: a direct send did not produce a canonical transcript row. Not independently re-measured here, so it is recorded as the operator's finding rather than as a measurement of this lane. |
| **mixed-harness delegation through a roster** | **not proved** | creating a roster is not fan-out. The operator's review found roster creation ≠ fan-out, and no attribution-correct mixed-harness transcript is recorded. Owner: `core/team_roster_executor.py`. |
| **a CLI seat for every discovered executable** | **not asserted** | a discoverable CLI executable is not a seat. Whether a seat of a given kind exists is a question for the deployment's own agent list under review, and it is answered there, not here. |
| **feature parity across WebUI / REST / CLI / TUI** | **partial, by the contract** | [interface-parity.md](interface-parity.md) defines the bar; internal reference omitted from source export is the dated evidence and says in its own text that full parity is not demonstrated. |

## 8. How to promote a row

Moving a cell has to be cheap and honest, or the table rots. Each level earns its
own receipt:

| promotion | the receipt that earns it | where the transcript goes |
| --- | --- | --- |
| declared → configured | the deployment's own listing: its agent list for a seat, the CLI registry's discovered names, a configured remote row | deployment artifacts (ignored) |
| configured → live-measured | an actual turn through the real surface, with its identifiers, its canonical `ChatMessage` readback, and the WebUI route that shows the same persisted result | [interface-parity.md §4](interface-parity.md#4-evidence-documentation-must-contain-actual-transcripts) — pinned revision, unedited stdout/stderr, exit status, and a no-TTY automation consumer |
| any → a capability claim in [provider-capabilities.md](../reference/provider-capabilities.md) | the above **plus** a falsifier: the assertion must go red when the property is broken | alongside the evidence, naming what would make the claim wrong |

And the standing prohibitions, which come from `AGENTS.md` and
[reviewable-delivery.md](reviewable-delivery.md) rather than from this table: no
topology, hostnames, container names, ports, serial numbers, model slugs or private
paths in any tracked file or PR body; no help screen, empty list, mock reply or
successful submission reported as proof of completed execution; and a synthetic
fixture proves the property it exercises and nothing beyond it.
