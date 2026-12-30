# Paperclip as a Remote harness: task delegation without a chat-shaped fiction

| Layer | This document answers |
| --- | --- |
| Concept | What an operator gets, in one example. |
| High-level design | Which owner each step belongs to, and what happens when a step fails. |
| Detailed design | The contract, the capability declaration, and the states OS can honestly report. |
| Operations | The variables and commands an operator needs, and how to undo the connection. |
| Evidence | What was actually run, against what, and what was not. |

Status: implemented and locally verified on the branch that adds the
`paperclip` remote implementation. Evidence below is
**demonstrated for the local fixture and for one live, disposable, unassigned
task**; the durable-job and WebUI review routes named in
[interface parity](interface-parity.md) are **not yet** part of this delivery and
are named in §6 rather than implied.

## 1. Concept

An operator configures a Paperclip instance as one more **Remote** seat, picks a
Paperclip worker, and sends a message from an OS conversation. What arrives
back is not a reply. It is a *task reference*:

```
$ os-cli remotes operate paperclip --op send -p "Review the task bridge"
{
  "op": "send",
  "ok": true,
  "detail": "Paperclip accepted task 37f9... (status=backlog, no assignee). This is an
             acceptance receipt, not a completed task: Paperclip executes its own work.
             Read status/result with --op task paperclip:issue:37f9.... Paperclip exposes
             no chat transcript for this seat.",
  "data": {
    "task_ref": "paperclip:issue:37f9...",
    "task_status": "backlog",
    "receipt_only": true,
    "idempotency_key": "swarm:6f1c…",     # the correlation this submission carried
    "task_created": true,                  # false + "replayed": true on a resubmission
    "replayed": false,
    "next_op": "task paperclip:issue:37f9..."
  }
}

$ os-cli remotes operate paperclip --op task --target paperclip:issue:37f9...
{
  "ok": true,
  "data": {
    "task_ref": "paperclip:issue:37f9...",
    "identifier": "OSI-4",
    "status": "backlog",
    "state": "submitted",
    "runs": [],
    "result": "",
    "result_available": false
  }
}
```

The vocabulary is the point. OS says *task*, because Paperclip's unit is a task
with its own id and lifecycle. OS does not say *session*, *thread*, or *reply*,
because Paperclip has none of those, and calling a task a session would put an
identifier in a control that promises a resumable conversation.

## 2. High-level design

### Ownership

Nothing new owns anything. The bridge reuses the four existing owners:

| Concern | Existing owner | What Paperclip adds |
| --- | --- | --- |
| Connection + credential | `RemoteSpec` (`core/remotes.py`), resolved through the env-name secret store | One catalog entry (`_DEFAULTS["paperclip"]`) |
| Capability declaration | `RemoteCapabilities` (`core/remote_harness.py`) | One new published axis, `tasks` |
| Verb dispatch | `remotes.operate()` → adapter registry → `BoundRemoteHarness` | One impl module, one adapter, one registration each |
| Conversation history | `ChatRepository` / `ChatMessage` | Nothing yet — see §6 |

Paperclip is a peer control plane reached through the existing `remote` seam. It
is **not** a fifth seat kind (`kind_bases.py` is unchanged) and **not** an
inference provider. There is no second orchestration registry: the adapter
registry and the harness registry are the only two, and both already existed.

### The workflow

```
operator            OS                                          Paperclip
   |                 |                                              |
   | send           |                                              |
   |--------------->| POST /api/companies/{id}/issues               |
   |                 |   {title, description, idempotencyKey,        |
   |                 |    allowDuplicate}              ------------>|
   |                 |   200 {deduplicated: true, deduplicationReason} = replayed
   |                 |                              <------------ 201 {id, status}
   |  receipt        |  task_ref = paperclip:issue:<id>              |
   |<----------------|  receipt_only = true, no text, no session_id  |
   |                 |                                              |
   | read status    |                                              |
   |--------------->| GET /api/issues/{id} + /runs ---------------->|
   |  state + result |                              <------------ 200 |
   |<----------------|  state: submitted | running | result | terminal_no_result
   |                 |                                              |
   | cancel         |                                              |
   |--------------->| GET /api/issues/{id}/active-run ------------>|
   |                 | POST /api/heartbeat-runs/{runId}/cancel ---->|
   |  what was      |  local_observation_stopped: true               |
   |<----------------|  external_cancellation_confirmed: false       |
```

### What OS deliberately does not do

These are not omissions; each is a decision with a reason, and each is enforced
by a test.

* **No wakeup, heartbeat, or adapter call.** Those start paid execution. The
  demonstration company has no workers, so OS has nothing to wake, and a bridge
  that woke one by default would launch a model from a message submission.
* **No `checkout` / `release`.** Those are Paperclip's execution lock. Calling
  them from OS would be stealing or releasing another executor's lock. OS
  observes and reports.
* **No backlog import.** `list` returns the company's tasks so the operator can
  see them; nothing enqueues, reassigns, or bulk-submits them.
* **No synthetic assistant reply.** `send` returns an acceptance receipt with an
  empty `text` and no `session_id`. A rendered acknowledgement in the
  transcript would be a fabricated conversation.

### Failure behaviour

Each failure class is reported with its own machine-readable `gap`, because the
operator's next action differs and a single "remote error" would hide that:

| `gap` | Meaning | Next action |
| --- | --- | --- |
| `paperclip_company_required` | No `company_id` on the remote | Set it; nothing was sent |
| `paperclip_auth_required` | No key, or the instance refused it | Fix `api_key_env` (401 carried through) |
| `paperclip_company_forbidden` | 403 on a company route | The credential is valid but not a member |
| `paperclip_forbidden` | 403 on a bare issue route | Some authorization refusal; OS does not guess which |
| `paperclip_not_found` | 404 | The task reference is wrong |
| `paperclip_task_invalid` | Malformed reference | Rejected **before** any request |
| `paperclip_worker_invalid` | Malformed assignment target | Rejected **before** any request |
| `paperclip_task_mismatch` | Answer was for a different id | Refused rather than misattributed |
| `paperclip_task_unconfirmed` | 2xx naming no task | **Do not retry blindly** — it may have created one |
| `paperclip_no_active_run` | Nothing is executing | Local observation stopped; not a confirmed cancel |
| `paperclip_malformed_response` | Body is not the shape promised | Reported as a failure, never as an empty answer |
| `paperclip_unreachable` / `paperclip_error` | Transport / upstream | Upstream's problem |

A partial `list` is also partial in the report: if worker discovery succeeds and
the task list fails, `ok` is `False` and the task list is empty *with a stated
reason*, because an empty task list is otherwise indistinguishable from an empty
company.

## 3. Detailed design

### Capability declaration

```python
capabilities=RemoteCapabilities(tasks=True, sessions=False, agents=True)
```

`tasks` is a **new published axis** on `RemoteCapabilities`. It is the axis a
surface reads to know the delegated unit is a task rather than a chat turn, and
it is separate from `sessions` because the two answer different questions: *what
does the operator submit* versus *is there a transcript to return to*. Only
`paperclip` declares it; a test asserts every other implementation still
declares `false`.

`sessions=False` is the load-bearing half. With it false:

* the navbar's Sessions control is not mounted
  (`navbarSeatCapabilities`), and
* `sessions_from_operate` has no rows to promote, because `list` publishes tasks
  under a `tasks` key that nothing reads as sessions.

The reason the control now shows was also corrected. It used to read
*"…is stateless and does not support persistent sessions"*, which is a different
claim about a different property — a task harness is not stateless, its tasks
have ids and statuses. It now reads *"…delegates tasks, not chats"*, gated on the
new declared axis so a genuinely stateless remote keeps its own wording.

### Identity

One namespaced reference, minted in one place:

```python
PAPERCLIP_TASK_PREFIX = "paperclip:issue:"
```

A task id never becomes a `session_id`, a model name, or a chat-job id. The
reference is validated on the way back in (`^[A-Za-z0-9-]{8,64}$`), so a
traversal-shaped or over-long reference is rejected locally instead of becoming
a 404 that reads like a missing task.

### The bound routes

Every route below was read from the **installed** instance's live
`GET /api/openapi.json` (696 paths, HTTP 200), not from published prose:

| Route | Use | Declared responses |
| --- | --- | --- |
| `GET /api/health` | Liveness | 200 |
| `GET /api/companies/{companyId}/agents` | Worker discovery | 200 / 401 / 403 |
| `GET /api/companies/{companyId}/issues` | Task discovery | 200 / 401 / 403 |
| `POST /api/companies/{companyId}/issues` | Create one task | 201 / 400 / 401 / 403 / 422 |
| `GET /api/issues/{id}` | Task status | 200 / 401 / 403 / 404 |
| `GET /api/issues/{id}/runs` | External runs | 200 / 401 / 403 |
| `GET /api/issues/{issueId}/active-run` | The run executing now | 200 / 401 / 403 |
| `POST /api/heartbeat-runs/{runId}/cancel` | Cancel that run | 200 / 400 / 401 |

**Two live-schema findings that differ from the published reference, kept as
findings rather than edits to the vendor's docs:**

1. `POST /api/heartbeat-runs/{runId}/cancel` **exists**. The published
   reference documents no run-cancel route; the live instance has one, and it
   takes **no request body**. The bridge binds it. (This corrects the
   earlier read-only gap review's conclusion that cancellation was unavailable.)
2. `POST /api/companies/{companyId}/issues` declares `requestBody.required: true`
   with an **empty body schema** in the published OpenAPI document, so no create
   field is contractually guaranteed. The *server's own validator*
   (`@paperclipai/shared` → `validators/issue.js`, `createIssueSchema`) is where
   the accepted fields actually live, and it accepts `title`, `description`,
   `idempotencyKey` (≤255 chars) and `allowDuplicate`. The bridge sends the first
   three plus `allowDuplicate: true`, because identity has to be the submission
   and not the 200-character title — see §6 gap 8, which this closes. It still
   treats a 2xx that names no task as *unconfirmed* rather than as success.
   An empty body schema in the docs is a documentation gap, not a licence to
   guess: the accepted set was read out of the installed package and then
   measured against the live instance, not inferred from the reference.

### Cancellation: two facts, never merged

```json
{"local_observation_stopped": true, "external_cancellation_confirmed": false}
```

Stopping OS's own polling is local and immediate. Confirming that an upstream run
stopped is a fact only Paperclip can establish, and only when a run exists. When
`active-run` answers 404 the bridge reports
`paperclip_no_active_run` and `ok: false` — the operator asked to cancel
something that is not running, and a success there would be a false promise
about a task that was never executing.

## 4. Operations

### Variables

| Variable | Meaning |
| --- | --- |
| `PAPERCLIP_BASE_URL` | Instance origin (forces `base_url`) |
| `PAPERCLIP_API_KEY` | Board API key, read by **name** from the secret store |
| `remotes.paperclip.company_id` | Company scope; required |

The token is never written to `swarm_config.json`, a tracked file, or an argv.
`api_key_env` holds a variable name; `persist_remote` refuses a plaintext key.

### Commands

```bash
# configure (writes swarm_config.json; never a token)
uv run os-cli remotes set paperclip --base-url "$PAPERCLIP_BASE_URL" \
  --api-key-env PAPERCLIP_API_KEY

# health, discovery, submission, read, cancel
uv run os-cli remotes health paperclip
uv run os-cli remotes operate paperclip --op list
uv run os-cli remotes operate paperclip --op send -p "<task text>"
uv run os-cli remotes operate paperclip --op task --target paperclip:issue:<id>
uv run os-cli remotes operate paperclip --op cancel-task --target paperclip:issue:<id>
```

`operate` always writes one JSON object to stdout and exits `0` on `ok: true`,
`1` otherwise. `task` and `cancel-task` are refused on any harness that does not
declare `tasks`, so the verbs cannot be typed against a harness that has no such
implementation.

### What a task read reports, and where each word comes from

`--op task --target <ref>` answers one `state`, and every state is a claim OS can
support from Paperclip's own records:

| `state` | what it takes |
| --- | --- |
| `result` | the issue row's own result field, or — only for a terminal task — the assignee agent's own recorded comment (A-102) |
| `terminal_no_result` | the issue row reached a terminal status and no result was recorded |
| `running` | a run row is active (`running`, `in_progress`, `queued`, `pending`) |
| `cancelled` | no active run, and the newest run row reads `cancelled`/`canceled`/`cancel_requested` |
| `failed` | no active run, and the newest run row reads `failed`/`error`/`timeout` |
| `submitted` | accepted, and nothing has executed yet — the issue row's status word and the run table both say so |

The first two are Paperclip's verdict about the *task* and outrank anything read
off a run row.

**The execution lifecycle is on the run row, not the issue row.** Measured live
on 2026-10-04 (A-027): after `--op cancel-task` was accepted, the run row read
`status: "cancelled"` with `errorCode: "cancelled"`, while the issue row still
read `status: "in_progress"` with `cancelledAt: null`. Deriving the state from
the issue row alone therefore reported a six-minute run as a task that "is
accepted and not executing yet". OS reports the execution it can prove, leaves
the issue row's own word untouched in `status`, and the receipt card shows both.

`external_cancellation_confirmed` stays `false` after a cancel: OS can prove the
request was accepted and can name the run, but that the external execution
stopped is established by the next read, not by the cancel route.

### The instance itself

The board this bridge talks to is an **independent, persistent, authenticated**
Paperclip installation, not a fixture and not a container that disappears with a
session. Its service ownership, pinned version, credential enforcement (measured
anonymous / wrong-credential / correct-credential, before and after a real
restart), backup schedule, and **measured** restart and recovery instructions are
in internal reference omitted from source export.
Two facts an operator needs before trusting that page: the restore-from-backup
load has **not** been drilled, and the listener answers on the LAN address as
well as loopback. The API is protected by a credential *and* an allowed-hostname
check, and the dashboard's login shell is still public. Both are residuals in
that proof's §6, not oversights.

### Undo

Remove the `remotes.paperclip` block and unset the two variables. The remote is
opt-in, so nothing is placed in the rail until the operator adds it. Revoking the
instance-side key and deleting the demonstration company are the operator's
calls, not the bridge's — this bridge creates no external state beyond the task
an operator explicitly submits.

## 5. Evidence

See the dated operator report for the run artifacts. What was demonstrated, and
against what:

* **Hermetic local fixture** — a loopback router replaying only the routes above.
  45 Python tests plus 9 frontend tests, including malformed bodies, rejected
  credentials, 404s, a stale reference that resolves to a different task, a 2xx
  naming no task, no-active-run cancellation, and traversal-shaped references.
* **Mutation falsification** — five deliberate breaks (publish `sessions=true`,
  synthesise a result from a title, let the unconfirmed 2xx pass, report
  cancellation as confirmed, leak the task id into `session_id`); each turned
  exactly its named test red, and each was reverted.
* **CLI** — every verb above against the fixture, with machine-readable stdout,
  real exit statuses, and an automation consumer that parses the fields,
  decides from them, and exits `0` on the accepted case and on the negative case.
* **Live instance** — one disposable, unassigned, no-wakeup task, created both
  directly and through the bridge's own `send`. The reference the submission
  returned is the same one the read and the cancel resolved, and it appeared in
  the company's task list. Both tasks were then deleted, and the company was
  re-read to confirm it holds zero tasks and zero workers again.
* **#2165, same live instance** — the create-identity fix, measured both ways.
  *Original failure*: the pre-fix body `{"title": prompt[:200]}` posted twice with
  two **different** prompts sharing a 200-character title returned
  `201` then `200 {deduplicated: true, deduplicationReason: "recent_open_title"}`
  with the **same task id** — the alias, with the receipt claiming otherwise.
  *After the fix*: the same shared title produced **two** tasks (`201`,
  distinct ids, distinct keys) and an identical resubmission produced
  `200 {deduplicated: true, deduplicationReason: "idempotency_key"}`, the same
  task, `task_created: false`, and a detail reading `EXISTING task … No new task
  was created.` The lifecycle was then walked end to end: submit → read
  (`state: submitted`, `runs: 0`, `result_available: false`) → an upstream
  transition through Paperclip's own `PATCH /api/issues/{id}` made by the board
  identity → read (`state: terminal_no_result`, `terminal: true`) → a cancel on
  a task with no active run (`local_observation_stopped: true`,
  `external_cancellation_confirmed: false`). A live `send` receipt was also put
  through the canonical `ChatMessage.extra` projection and read back unchanged.

Not demonstrated, and not claimed: no worker was ever assigned or run, so no
*result* path, no *running* path, and no *confirmed upstream cancellation* path
has been exercised against a live instance. Those three paths are covered only by
the local fixture. No model completion is claimed anywhere in this document.

**The free-worker question, answered by measurement rather than policy.** The
earlier revision of this section said a bounded free worker was configurable but
unrun because running it would spawn a second coding process, which the resource
policy forbade. That was a guess about the blocker and it was wrong about the
cause: the instance's own adapter registry has 16 built-in types, and the one
that matters is **`opencode_local`** — *not* `opencode`, which the registry
rejects with `422 Unknown adapter type`. `GET /api/adapters` reports it
`loaded: true`, and `GET /api/companies/{id}/adapters/opencode_local/models`
lists this host's **free Space Bunny model**, so a free Space Bunny worker is a
real configuration, not a hope. (The provider/model slug is deployment topology
and lives in the operator artifacts, not in this document.)

So one was configured and assigned, and it failed — three times, ~4 seconds each,
with `errorCode: configuration_incomplete`, `agent.errorReason: "Missing API
key."`, `usageJson: {inputTokens: 0, costUsd: 0}`. **No model was reached and
none was paid for**; the run failed on this side of the call.

**That diagnosis was wrong about the cause, and is corrected here by
measurement rather than by argument.** It was never true that "`opencode_local`
requires an API key". The adapter's free models need no credential at all: on the
disposable worker, with `adapterConfig.model` set to this deployment's **free
Space Bunny model** (the provider/model pair this host already runs; the slug
itself is deployment topology and is recorded in the operator artifacts, not
here), a run finished `succeeded` with `stopReason: "completed"` and the worker's
own reply recorded in `GET /api/heartbeat-runs/<runId>` → `resultJson.summary`,
at `cost: 0`. The difference is the **provider spelling**: the failed attempt used
a *different* provider for the same free model — one that does want a key — and
the instance answered `Missing API key.` for that reason alone. Binding a paid
provider's credential to a new agent stays outside this delivery's authority, and
no claim made here needs it.

Consequences that follow, and are stated rather than smoothed over:

* the *running*, *result* and *terminal-by-worker* paths are now all covered
  against a live instance. OS submitted the task itself through
  `os-cli remotes operate paperclip --op send`, and `--op task` read
  `state: "result"` carrying the worker's own text after three polls — a genuine
  free-worker execution, not a projection control;
* the `PATCH /api/issues/{id}` transition above remains the **operator-level**
  route to a terminal state, and is labelled as exactly that. It is a projection
  control and is never offered as a worker completion;
* **assigning a task dispatches it.** No explicit wake was needed: every run in
  these receipts was started by the create-with-assignee alone. The bridge still
  has no wakeup verb of its own, and this delivery does not add one;
* **where the answer lives decides the verdict.** A completed run records it in
  `resultJson.summary`; the issue row never receives it (`result: null`, no
  `resultSummary` anywhere on the live board), and the comments route carries a
  projection Paperclip derives from that same run. Reading only the projections
  is what let a succeeded run read back as `terminal_no_result`, so
  `_paperclip_task` now falls back to the run's own record.

## 5a. The receipt is visible in the browser

The receipt reached the browser and was parsed there, but nothing rendered it:
the only place an operator could read it was the transcript line the seat wrote,
which names the task and cannot show its state, its replay flag, or the identity
that correlates it. `ExternalTaskReceiptCard` is that missing half, rendered as a
sibling **above** the bubble — beside the seat's own line rather than instead of
it — and from `ChatMessageList`, so the bubble's renderer contract is not widened
by a payload only some turns carry. `scripts/measure-external-receipt-2165.mjs`
measures it in a real browser against the built bundle, at three widths × two
themes × four states, pinning the property that actually matters for a card whose
whole job is showing opaque upstream identifiers: the 128-character reference
and the 48-character correlation key are **truncated, not overflowing**, the
document never scrolls sideways, and the copy control stays usable at 375px.


## 6. Remaining gaps

Named rather than implied. None of these is closed by this delivery.

1. **RESOLVED — the transcript now carries the correlated reference.** A roster leg
   that delegates to a task harness no longer fails and no longer answers in
   words: `_run_remote_member` returns a `RemoteLegOutcome` holding the
   transcript line **and** the canonical `external_task` receipt, and
   `respond_with_roster_run` writes that receipt onto the aggregate assistant
   turn through the existing `_record_turn(**extra)` seam. It therefore lands in
   `ChatMessage.extra` on the same write that stores the text — one row, one
   fact — and the browser, the REST hydrate and a reload all read that one
   record. Recorded, then re-read through all four hops: store rebuild →
   `extra_from_turn` → `turn_from_row` → `thread_load.public_message`.
   *Limit:* the durable job owner (`core/chat_jobs.py` + `/v1/chat/jobs/`) is
   still not involved, so a submission is not a background job with its own
   liveness; that is gap 2 below and it is untouched here.
2. **No durable job receipt.** Submission is a synchronous request that returns
   a receipt. A browser disconnect during submission leaves the operator unsure
   whether the task was created — which is exactly why the unconfirmed case
   refuses to claim success. Wiring submission through the durable job owner is
   the fix, and it is not in this delivery. `ChatJob.request_id` is the natural
   anchor, and `chat_jobs.py` belongs to another lane's candidate, so this
   delivery does not widen that seam.
3. **PARTIALLY RESOLVED — the card renders; the operator walk-through is still
   not recorded.** The first version of this item said *no card renders it*, and
   §5a had already made that false: `ExternalTaskReceiptCard` is rendered as a
   sibling above the bubble from `ChatMessageList`, and
   `scripts/measure-external-receipt-2165.mjs` measures it in Chromium against
   the built stylesheet at three widths × two themes × four states. Correcting the
   claim rather than deleting it, because a reader who trusted the old sentence
   would under-credit the card and over-credit the coverage. What remains
   genuinely unproven is the **workflow**, not the component: no recorded browser
   interaction performs configure → select → submit → review against a running
   Paperclip seat, including what the composer does when the only possible
   outcome is a receipt. #2119's acceptance names that walk-through, so this stays
   open until it is captured.
4. **RESOLVED — the allow-list projection is built, on every hop.** `external_task`
   is registered in all four whitelists a turn's restore metadata has to clear:
   `chat_store._normalize_messages` (cache rebuild), `chat_db.extra_from_turn`
   (write), `chat_db._TURN_EXTRA_KEYS` (read), and `thread_load.public_message`
   (HTTP/WS). The fourth was the one that was missing, and the round-trip test
   that should have caught it compared two projections with each other — which
   holds just as well when both drop the key. It now asserts the key's presence.
5. **Result attribution.** `_result_text` reads `resultSummary` /
   `result.summary` / `result.text` / `result.output`. Only `resultSummary` has
   been observed on a live payload (and only on a task whose status carried it);
   the others are defensive readers for a shape this instance has not been shown
   to produce. A real completed run should confirm which one carries the answer.
6. **`PATCH /api/issues/{id}` is unused.** It declares `assigneeAgentId`,
   `status`, `interrupt`, `comment`, `resume` and is fully specified in the live
   schema — so reassignment and status transitions are *available* and are
   deliberately **not** bound. Binding them is a separate, reversible decision.
7. **Budget and policy semantics are not integrated.** Paperclip warns at 80 %
   and pauses at 100 %; OS's operator plane refuses a charge instead. The two do
   not agree, and this bridge asserts no parity between them.
8. **RESOLVED (#2165) — create identity was the truncated title, so two
   different submissions could alias one task.** The original measurement was
   right and the conclusion drawn from it was wrong: the pre-fix bridge sent
   `{"title": prompt[:200]}`, and the server dedupes a create against any
   non-hidden issue in the same company/parent, not `done|cancelled`, created in
   the last 48 h, whose lower-cased whitespace-collapsed **title** matches. Two
   prompts sharing their first 200 characters therefore addressed one task while
   each receipt read like a new one. Measured again on the same instance with
   the pre-fix body: the second submission came back **200,
   `deduplicated: true`, `deduplicationReason: recent_open_title`, same task id**.
   The fix reads the accepted fields out of the server's own validator and sends
   `idempotencyKey` (a digest of remote id, company and the **whole** prompt),
   `allowDuplicate: true` and the full prompt as `description`. Measured after the
   fix, same shared 200-character title: two submissions → **two** tasks (201
   each, distinct ids), and an identical resubmission → **200**,
   `deduplicated: true`, `deduplicationReason: idempotency_key`, the same task,
   `task_created: false`, and a detail that says `EXISTING task … No new task was
   created.` The retry protection is not lost by switching the title guard off —
   an idempotency key still replays its original issue.
   **Remaining gap:** the key is content-addressed, so two *byte-identical*
   submissions resolve to one task (reported honestly as a replay). There is no
   per-delegation key channel: `--target` is the worker and `session_id` is the
   resume key, so adding one means widening the shared `operate()` /
   `adapter.send()` signature across all thirteen adapters. That is a separate,
   reversible decision and is not taken here.
9. **RESOLVED — a receipt was being read as an answer.** A `send` receipt is a
   dict of strings with no reply in it, and `_remote_reply_text` walked the
   payload for the first string it could find. On Paperclip's real `send` payload
   it returned the bare **task id**: measured on the pre-fix source,
   `_remote_reply_text(...)` → `'37f9a1c2-0000-4000-8000-000000000001'`. The
   transcript would have shown an identifier under the worker's name as though the
   board had answered — the exact fabricated-reply failure this bridge documents.
   The refusal now sits at the owner: a payload that declares itself a receipt
   (`receipt_only`, or any payload carrying a `task_ref`) yields **no** reply
   text, whatever strings it holds, so no caller can opt back into the scan. A
   remote that returns words *and* a receipt keeps its words.
10. **One receipt per recorded turn; ambiguity is reported as absence.** The
    aggregate row names one correlated task, so a fan-out that submitted two or
    more records **none**, and a cancelled or failed leg's receipt is discarded
    with its answer (the same rule `_leg_block` applies to its text). Each leg's
    transcript line already names its own reference. Recorded as A-090, with the
    rejected array-of-receipts alternative named there.
11. **A stored receipt is the state at submission, not a live status board.**
    Terminal, failed and cancelled states are read live from upstream through the
    same correlated reference (`--op task <ref>`); OS does not poll and does not
    cache them. Rendering a receipt row as though it were current status would be
    a lie with a timestamp on it.

## 7. Review procedure

Provisional until executed as part of integration:

```bash
# 1. the declaration is the contract
uv run --no-sync pytest tests/core/test_paperclip_remote.py tests/core/test_req203_remote_harness.py
# 1b. the create-identity fix and its canonical receipt projection
uv run --no-sync pytest tests/unit/chat/test_external_task_receipt.py
# 1c. a receipt is not an answer: the leg, the recorded turn, every projection
uv run --no-sync pytest tests/core/test_task_harness_leg_records_a_receipt.py
# 1d. the client parser and the hydrate row
cd webui/frontend && npx vitest run src/lib/__tests__/externalTaskReceipt.test.ts
# 2. the SPA reads the declaration
cd webui/frontend && npx vitest run src/lib/__tests__/seatCapabilities.taskHarness.test.ts \
  src/lib/__tests__/remotesCatalog.taskCapability.test.ts
# 3. the verbs, end to end, against the fixture harness
#    (see the operator report for the recorded transcript and consumer verdict)
# 4. falsifier for the aliasing fix — put `allowDuplicate` back to False (or drop
#    `idempotencyKey`) and the shared-200-char-prefix test goes red; make the
#    digest read prompt[:200] and it goes red again; make `replayed` constant
#    False and the replay-reporting test goes red. All three measured.
```

## 8. Related

* [seats, harnesses and personas](seats-harnesses-personas.md) — why a task is
  not a session, and who owns conversation storage.
* [interface parity](interface-parity.md) — the contract this delivery is
  measured against, including what remains `partial`.
* [turn routing and consensus](turn-routing-and-consensus.md) — how a turn
  reaches a remote seat at all.
* `docs/research/paperclip-agent-management.md` — the earlier research note. Its
  gap claims about budgets and atomic checkout were already superseded by
  `core/operator_plane.py`; its "Paperclip endpoints were not verified" sentence
  is now stale in the other direction — verified and, as of this delivery,
  partly integrated.
## Personal native Inbox (Paperclip 2026.1001.0)

The Paperclip task board continues to show a Swarm owner's verified submissions.
The separate Inbox is a projection of the native **human board account**, not a
filter on those task receipts. It does not use the shared task bridge key.

To enable it, the operator creates a personal Paperclip board key under their
own account, then the instance administrator binds that key to the exact Swarm
user, provider, endpoint, company, native user and key ID. Store only references
in the private binding file, not credentials. Example (illustrative IDs):

```json
[
  {
    "swarm_user_id": 17,
    "remote_id": "paperclip",
    "base_url": "http://127.0.0.1:3100",
    "company_id": "native-company-id",
    "native_user_id": "native-user-id",
    "native_key_id": "native-board-key-id",
    "api_key_env": "PAPERCLIP_PERSONAL_17"
  }
]
```

Set `SWARM_PAPERCLIP_INBOX_BINDINGS_FILE` to this server-owned regular file
(mode 0600). Supply its individually issued key through the named environment
secret (not the browser, JSON, or public source). The origin must be HTTPS or
loopback HTTP. On every operation Swarm checks native `/api/cli-auth/me` for the
same board user, key, company, and authority. Duplicate identities, shared keys,
wrong scopes, unverified or absent identities and shared preview fail closed.
Unbound users are offered native sign-in and administrator connection guidance;
existing Tasks remain available.

- Mine, Recent, Unread, Blocked and All use native issue and attention query
  contracts, with bounded signed pagination. They are account-authorized
  views, not an unscoped company dump. Native attention displays approval,
  join request, failed heartbeat, review/decision/question and related categories.
- Issue read/unread/archive/unarchive, inline approval/reject/request revision,
  permitted join decisions, and native attention dismiss/restore are exact
  native actions. An explicit review and confirmation are required. Swarm
  rechecks current native state, verifies receipt identity and (where native
  readback permits) observes the result. It never automatically retries an
  uncertain mutation.
- More complex native interactions, retry/reassign, budget changes and other
  unverified controls remain actionable in the native Paperclip page. No
  Swarm button is presented as a substitute for unsupported behavior.
- A native Inbox item is not model context, nor a duplicate local task. The
  personal connection is separate from the bridge's task authority.

Verification: behavior tests exercise the installed contract through a
loopback HTTP fixture and mounted UI. A real, personally bound production
account is still required for live populated Inbox acceptance. The previously
verified empty owner task board is not proof of this new personal Inbox.
