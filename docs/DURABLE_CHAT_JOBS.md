# Background chat jobs

An explicitly submitted background chat job is owned by the server, so locking
the phone, losing a socket, navigating away or closing a tab does not cancel it.
Ordinary interactive socket turns retain their existing cancellation behavior.

The authenticated session-user API is `POST /v1/chat/jobs/`. Send `request_id`
(a client UUID), `conversation_id`, `agent_id`, `model` (the blueprint), `input`
(latest user text), and optional routing `params`. The canonical conversation
must already exist and belong to that user and seat. The request UUID is unique
per user: retrying the same request returns its receipt; changing its contents
returns a conflict. Only one background job runs per conversation.

`GET /v1/chat/jobs/?conversation_id=...&request_id=...` recovers a lost receipt;
omit `request_id` to list recent jobs. `GET /v1/chat/jobs/<id>/` reattaches to a
receipt. `POST /v1/chat/jobs/<id>/cancel/` requests cooperative cancellation.
All operations enforce the authenticated owner, including on open-mode installs.
A static token alone does not identify a canonical Django conversation owner.

The input and completed answer are written through ChatRepository to canonical
ChatMessage rows, once per receipt. Reload the canonical thread after completion.
Job status and result also live in the Django database, not browser storage.

## Individual background tools and conversation role plans

A whole-turn background chat job is distinct from the
[direct API background tool receipt and completion wake](background-tool-completion-wake.md).
Tool-level work preserves the operation's own result and exit code. The
optional direct local idle wake has explicit configuration and admission
constraints, including active conversation role plans.

For owned direct API user turns with a configured conversation role plan,
see [input and output role bots](AGENT_ROLES.md#conversation-input-and-output-role-bots).
That pipeline works around the main turn and keeps its own stage receipts;
it is not a separate native provider session.

## Practical boundaries

This implementation supports both API and CLI seats without interactive approvals
(wired via `DurableChatJobs` inside `.os-composer__jobs` -> `POST /v1/chat/jobs/`).
Remote and team seats retain interactive execution; their provider-specific
session and cancellation contracts are not promised by this endpoint. Attachments,
reply/slash workflows and socket-owned tool-approval dialogs are outside this
background entry point. Headless approval requests fail closed.

Cancellation is a request until the worker acknowledges it. A tool already in
flight may finish its external side effect; cancellation cannot undo it. Execution
has a bounded ceiling, but an external blocking call may outlive coroutine
cancellation. Terminal results cannot overwrite cancellation or interruption.

Worker leases expire if the server process disappears. Reattachment then reports
`interrupted`, without executing the task again. This is deliberately not
exactly-once execution or automatic tool replay: a crash after an external effect
can leave that effect without a recorded result. Inspect external state before
submitting a new request. Queued work is also interrupted if its worker never
starts. The database preserves receipts across restarts; daemon threads do not
continue through a restart. Run database migrations before enabling the UI.
