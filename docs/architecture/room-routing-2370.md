# Room chat routing — isolated follow-up to Operating Swarm issue #2370

The route is an explicit **durable job**, not a model call from the HTTP handler.
There is still exactly one `ChatConversation` and one canonical `ChatMessage`
transcript per room. The backend does **not** create a second room message store.

## Endpoints

Authenticated, named (non-preview) room owner only:

- `GET /v1/rooms/{room_uuid}/turns/?limit=50` — newest 1–100 canonical
  messages in chronological order, with stored speaker attribution and the
  requested target agent for user turns.
- `POST /v1/rooms/{room_uuid}/turns/` — enqueue a single-agent durable turn:
  `{"agent_id":"builder","request_id":"<uuid>","input":"...","params":{}}`.
  Returns `202` with the **existing** `ChatJob` receipt, retrievable through
  `/v1/chat/jobs/{job_uuid}/`. The receipt's `agent_id` is the selected
  member, not the room anchor stored on the conversation row. No shell or
  inference occurs in this handler.
  The `model` is **server-derived from the selected agent**; client model,
  role, speaker, conversation ID and capability/ownership fields are rejected.

## Security and compatibility

- Room lookup demands `room.owner == caller` and
  `room.conversation.student == caller`, active room conversation, named
  non-preview principal and active membership of the exact selected agent.
  Foreigner/absent identities are indistinguishable 404s.
- Selected model/agent must pass existing model access and durable seat kind
  validation. Team and remote harness backgrounds, and interactive approval
  tasks, are refused by the **existing job engine**. No new tool capabilities.
- Both admission and final answer commit revalidate ownership, membership and
  retirement. The executor also checks before loading a model. Room locking
  serializes with membership removal; queued/running jobs block removal.
- `request_id` retries reuse the same stored receipt without re-executing.
  Different payloads and reuse across rooms conflict. Existing non-room
  idempotency fingerprints retain their original format.
- A room `ChatJob` inserts exactly one user row and at most one assistant row
  using `ChatMessage`. The assistant's `speaker_agent_id` is the selected room
  seat. `produced_by` is left blank unless provenance is actually known; a
  blueprint or delegated subagent must not be invented as producer. User rows
  carry only a server-stamped target in `extra`. The job prompt is a copy:
  another member's assistant text is prefixed with that speaker, and a user
  turn aimed at someone else is prefixed with that target. The canonical
  rows stay unlabeled.
- For CLI-kind jobs, the selected room member (not the room's anchor) owns the
  user/seat/conversation triple for subprocess cancellation and run identity.
- The old `ChatRepository` append, update, replacement, clear, and JSON cache
  hydration paths refuse linked rooms, including the `chat/thread/` legacy
  endpoint (409). Old job and conversation-directory handoff write paths
  refuse room IDs. Normal single-agent sessions retain the old behavior.
  Legacy archive/empty-trash/retention bypasses also exclude rooms until a
  dedicated room deletion policy is implemented.
- Conversation directory projects actual room identity and active members,
  rather than guessing from a roster-backed single-seat conversation.
  It fetches room and participant data with bounded prefetching; the number
  of SQL queries is independent of the number of rooms on one directory page.
- Completion acquires locks in `room -> conversation -> job` order, matching
  acceptance and membership changes to avoid crossed finish/send deadlocks.
  Malformed persisted room/selected-agent receipts fail closed: no assistant
  message is stored and the receipt records failure rather than hanging.

## Deliberately not claimed

No multi-agent parallel floor, spoken realtime stream, event sequence allocation,
room journal replay, target catalog management, robot/device authority,
member-initiated joins, automatic titles, room deletion, or rich agent-first
sidebar. Only one durable job is active per room at a time. The traditional
WebSocket chat transport is **not** remapped to multi-agent rooms; room input
must use this explicit API. An ordinary REST or socket handler must not infer
room membership from a conversation's legacy `agent_id`.

## Verification

All tests are fictional, run with dotenv disabled and an isolated SQLite test
DB (`SWARM_SKIP_DOTENV=1`, `DJANGO_DEBUG=true`, `PYTHONPATH=src`, unset live
`DATABASE_URL` and `POSTGRES_*`). No hosted CI, migrations, models, deployment
or service restarts are required for verification. Additional runtime tests
should be performed only after the approved source is merged and the hosting
instance has been updated.
