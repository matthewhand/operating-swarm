# The background-run entry in chat

Progressive documentation for the durable-chat job entry point in the chat page.
Read the layers in order; each stands alone and links to the next.

- **Concept** — §1. What the operator gets, and what they do not.
- **High-level design** — §2. Which owner decides what.
- **Detailed design** — §3. Contracts, state, and the two hook defects fixed here.
- **Operations** — §4. What to try, and what it will and will not do.
- **Evidence and limits** — §5. What is measured, and what is still unproved.

The backend contract is documented in [DURABLE_CHAT_JOBS](../DURABLE_CHAT_JOBS.md).
Seat-kind capability and per-kind cancellation are owned by the durable-kinds
lane (`docs/architecture/durable-seat-kind-continuity.md`); this document does
not restate them and must be read with whatever that lane lands.

## 1. Concept

A chat turn normally travels over the WebSocket: the browser sends a frame and
receives streamed chunks back on the same connection. Close the tab, lock the
phone, or lose the connection and that turn is over — the socket consumer
cancels it, which is correct for a socket-owned turn.

Sometimes the work is not worth stopping for. "Run in background" asks the
server to own one turn instead: the request is recorded as a job receipt, a
worker runs it, and the answer is written into the conversation through the same
canonical history the live path uses. The browser may go away entirely; on the
way back it re-reads the receipt and shows where things stand.

Two things an operator should not have to guess:

- **This is opt-in, per message.** The normal Send button is unchanged and still
  streams live. The disclosure names the action rather than promising that a
  conversation "keeps working when you leave".
- **A requested stop is not a confirmed one.** Requesting a stop records the
  request. A tool already in flight may finish what it was doing; the panel says
  it is waiting for the worker, and the receipt's own `detail.side_effect` is
  what says whether anything outside the chat was involved.

## 2. High-level design

Ownership is unchanged. Nothing here adds a queue, a run state, a worker or a
transcript store.

| Concern | Owner | What the entry point does |
| --- | --- | --- |
| Payload preparation and routing | `features/chat/useChatSend.ts` | Calls `prepare()`, which runs the socket's own frame builder in capture mode. Same seat, same routing params, same reply-quoted text; nothing sent. |
| Receipt, worker, canonical writes | `swarm/core/chat_jobs.py` via `POST /v1/chat/jobs/` | Submits one receipt and reads it back. |
| Capability and refusal | the server | Sends it anyway when this view holds a canonical conversation, and shows the server's own message when it declines. There is no client-side provider table. |
| Completion | `fetchAgentThread` → the transcript | Nudges the existing owner to re-read canonical history. The panel never appends a synthetic assistant row. |
| Draft release | `usePerAgentDraft` | Releases only the accepted text, for the seat that accepted it. |

Two guards decide locally whether this view can offer the action at all, and both
are about the *view*, not about seat capability:

- **No canonical conversation here** — a team thread (`?team=`), a remote
  session (`?remote=`) or no resolved conversation. The panel is disabled and the
  reason is shown. Nothing is sent, because there is no conversation for a job
  to attach to.
- **Attachments present** — the background API takes text and routing, not
  attachment ids, so it refuses with the supported path named (the normal Send
  button). Attachments are never dropped silently.

A third condition only *blocks* the button while leaving the panel visible: a
live socket turn is streaming. Two turns in one conversation would interleave
their rows, and the server serializes jobs against jobs only.

## 3. Detailed design

### 3.1 The payload is the socket's payload

`useChatSend` exposes `prepare(text)`, which runs `sendText` with a capture
function instead of the real socket. The result is the exact frame Send would
have sent, parsed:

```
frame.message   → job.input
frame.blueprint → job.agent_id and job.model
frame.params    → job.params
```

The test asserts this against the live path rather than against a hand-written
expectation: it submits background work, then sends the same text over the mock
socket, and compares the two payloads field by field.

`agent_id` and `model` are the same value because the server resolves `model`
through its blueprint catalog and separately checks that the conversation belongs
to that seat (`chat_jobs.start_job` → `owned_conversation(..., agent_id)`). A
mismatch is refused server-side rather than quietly run against another seat.

`acknowledgePrepared()` is called only on acceptance. It advances the per-seat
inference index exactly as a real send does, and a rejected submission must not
consume an index slot.

### 3.2 Retry identity is the whole serialized request

The receipt is keyed by `request_id` and the body is immutable. The server
decides "same request?" by hashing conversation, seat, model, input and params
with sorted keys, and returns `409 Conflict` when a `request_id` is reused for a
different request.

The hook's retry comparison used to read `input`, `agent_id` and
`conversation_id` only. Changing the model or a routing parameter after a lost
receipt therefore reused the *previous* immutable body under the previous id —
the operator asked for a different run and got a `409` for a request that was
never made. `requestIntent` now canonicalizes the whole payload the same way the
server does: keys sorted, `undefined` dropped as `JSON.stringify` drops it, and
absent `params` treated as `{}` because the server reads `data.get("params", {})`.

This is a stricter identity, not a looser retry. A lost receipt is still
reconciled under the same id by discovery before any retry is offered, so an
unchanged request still produces one receipt and one execution.

### 3.3 A cancel answer is scoped like a start receipt

`start()` already guarded its late receipt with an epoch captured at submit time;
the epoch increments whenever the conversation or `enabled` changes. `stop()`
guarded only `mounted`, so a slow cancel *error* for conversation A wrote its
message into conversation B's panel, and a slow cancel *success* cleared B's
in-flight `stopping` flag. `stop()` now captures the same epoch and refuses a
receipt belonging to another conversation outright.

### 3.4 What the panel shows

Status comes from the receipt, including `kind` and `detail.side_effect` when the
server reports them. Both fields are optional in the type: a server that does not
report them still drives the panel, and a receipt that guessed its own kind would
be guessing the thing it reports.

The completed answer appears in the transcript because the server wrote it to
canonical history. The panel's copy of `output_text` is the receipt's own record
of the same run and says so.

## 4. Operations

In the chat page for a seat you own a conversation for: open the disclosure above
the transcript, type a message, press **Run in background**.

- The draft is released only after the server accepts. A refusal keeps the draft
  and shows the server's message verbatim.
- **Check status now** re-reads the receipts without restarting anything.
- **Request stop** records the request; the status line reads "Stop requested —
  waiting for the worker" until the receipt confirms it.
- Accepted work reappears by discovery, not by re-sending: polling pauses while
  the page is hidden or offline, and resumes on wake. Closing the page does not
  cancel accepted work — that is the server's decision, not the browser's.

Route and endpoints (relative; deployment values stay in ignored operator
artifacts):

| Surface | Path |
| --- | --- |
| Chat page | `/chat?blueprint=<seat>` |
| Job collection | `POST`/`GET /v1/chat/jobs/` |
| One receipt | `GET /v1/chat/jobs/<id>/` |
| Request a stop | `POST /v1/chat/jobs/<id>/cancel/` |

## 5. Evidence and limits

Executed by this lane, in an isolated worktree branched from `origin/main`:

| Check | Command | Result |
| --- | --- | --- |
| Targeted suites | `npx vitest run src/features/chat/__tests__/useDurableChatJobs.test.tsx src/pages/__tests__/ChatPage.durableJobs.test.tsx` | **25 passed (13 hook + 12 ChatPage)**, 2 files, 3.96 s |
| Types | `npx tsc --noEmit` | clean (no output) |
| Types ratchet | `node scripts/tsc-ratchet.mjs` | `PASS — 0 error(s), at baseline` |
| Whole vitest suite | `node scripts/test-count-ratchet.mjs` | **914 files, 7246 tests passed**, ratchet raised 7185 → 7246 with `--update` in the same change |
| Bundle | `npm run build` | `✓ built in 588ms`, `bundle-budget: PASS` |
| Gate-fixture hygiene | `md5sum scripts/measure-pinned-grid.mjs` | `9b3fa9667b0a64011cda5d610554a758` before and after every run in this tree — unchanged |

Not run here, and therefore not claimed: `uv run --no-sync pytest` (no `.venv` in
this lane's tree — a shared one would make `test_gate_measures_this_tree.py`
meaningless), `npm run measure:ci`, any browser, any deployment, any real model
call. `measure:ci` was started twice, did not finish inside the time this lane
had, and was stopped; its probe directory
(`webui/frontend/.role-badge-gold-probe/`) was removed afterwards, so it
measured nothing and is not reported as a verdict. The integration lead owns
those gates and the actual-browser proof.

Honest limits of this slice:

1. **The live Send still dies with the socket.** Background runs are the opt-in
   path. Do not read this entry point as proof that ordinary Send survives phone
   lock; it does not.
2. **Every test here is hermetic.** A mocked provider is not product runtime
   proof. Nothing in this lane shows a real harness completing work.
3. **Capability is the server's answer, not the client's.** Until durable-kinds
   lands, the shipped backend accepts API seats without interactive approval and
   returns a `400` for anything else. The panel shows that refusal rather than
   hiding the button, so the limit is visible where the operator acts.
4. **Cancellation latency is lease-derived** and was not measured against a live
   server here.
5. **Two ChatPage guards started as duplicates and were reduced to two.** The
   first draft guarded conversation, seat, draft text and reply target in the
   page as well as in the panel. Falsifying each one showed the panel already
   covered conversation and draft text, so those were removed rather than left as
   a second answer to the same question. The seat and reply-target guards are the
   two the panel cannot make, and each goes red when removed.
6. **A first version of the reply test passed either way** — it asserted the
   strip cleared, which an unguarded release also does. It now retargets the
   reply mid-flight and asserts nothing is released, which is the property that
   actually needs the guard.

Every guard and every identity field below was checked by mutation, one at a
time, with the source restored after each. Fourteen mutations, each expected to
go red:

| Mutation | Went red |
| --- | --- |
| panel unmounted (current `main`'s state) | all 12 ChatPage tests |
| prepared `params` replaced with `{}` | payload-parity test |
| panel's draft-text guard removed | draft-release test |
| page's seat guard removed | shared-conversation seat test |
| page's reply-target guard removed | mid-flight retarget test |
| live-turn gate removed | live-ownership test |
| terminal nudge replaced with a no-op | hide/wake transcript test |
| retry identity reduced to input-only | 2 hook tests |
| `model` dropped from the intent | retry-identity test |
| `params` dropped from the intent | 2 hook tests |
| canonical key sort removed | retry-identity test |
| hook epoch removed from the late start receipt | late-start test |
| hook epoch removed from the cancel path | both cancel tests |
| cancel's conversation check removed | foreign-receipt test |