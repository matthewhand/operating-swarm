# Room metadata API — issue #2370, authenticated foundation

This is the **first API slice**, not live multi-agent execution. The Django-backed
`ChatRoom` points to exactly one canonical `ChatConversation`. All message content
remains in `ChatMessage`; rooms do not create or import a second transcript.

## Routes

| Method | Route | Behavior |
| --- | --- | --- |
| GET | `/v1/rooms/` | List up to 100 visible rooms for the signed-in owner |
| POST | `/v1/rooms/` | Create a room with `agent_id` and optional `title`, `conversation_id` |
| GET | `/v1/rooms/{uuid}/` | Inspect a room and membership history |
| PATCH | `/v1/rooms/{uuid}/` | Rename room with `title` only |
| GET | `/v1/rooms/{uuid}/members/` | Inspect members, including departed entries |
| POST | `/v1/rooms/{uuid}/members/` | Add an agent with `agent_id`; repeat active add is a no-op |
| DELETE | `/v1/rooms/{uuid}/members/{uuid}/` | Leave an agent membership, preserving departure history |

Example creation body: `{"agent_id":"builder","title":"Feature review"}`.
The anchor `agent_id` must fit `ChatConversation.agent_id`. A longer value is
rejected and writes nothing. Adding a later member may use the wider membership
column.
An existing conversation may be bound with `conversation_id` only if owned by the
same signed-in user, active, agent id matches, and it is not bound to another room.
Omitting `conversation_id` mints a new canonical conversation. Each new room starts
with the owner as an operator member and its anchor agent as an agent member.

## Authorization and invariants

* `IsAuthenticated` is mandatory even if global API auth is disabled. Service-only
  tokens that yield `AnonymousUser` do not constitute a named tenant here. The
  shared `swarm-anon-preview` auto-login (available in LAN debug/preview mode)
  is explicitly denied even though Django considers it authenticated. The
  denial body is `A named user is required for rooms.` Missing credentials are
  also HTTP 403, because no authenticator advertises a challenge, so status
  alone does not prove this gate. Existing browser sessions retain the
  application CSRF behavior.
* Every room lookup requires **both** `ChatRoom.owner` and
  `ChatRoom.conversation.student` to equal the caller. Unknown/foreign/trashed/
  purged conversations and rooms produce 404, with no cross-tenant discovery.
* Writes use `transaction.atomic`; room-scoped mutations lock the room row.
  Existing-conversation attachments lock its conversation row first. The model
  constraints prevent concurrent duplicate active agent memberships.
* An agent may be a member of multiple rooms; a room can contain multiple agents.
  An explicit rejoin creates another membership record, retaining history.
* An anchor agent cannot leave without the separately specified handoff path.
  Agent removal is refused while the room conversation has queued/running
  `ChatJob`s. Operator membership editing is not implemented.
* Unsupported request keys (owner, permissions, capability, operator identity,
  anchor mutation, etc.) are rejected. Agent identifiers in this slice are
  **metadata**, not authorization to invoke a model, tools, device or robot.

## Deliberate limitations / next slices

No floor control, event allocation/replay, responsibility transfer, approvals,
member-specific capabilities, cross-owner invitations, agent catalog resolution,
room deletion, automatic title generation, idempotency token on fresh room POSTs,
chat turn API rerouting or sidebar UI. Existing legacy conversation APIs keep their
ownership checks and behavior. No new migration or startup service is required.

### Validation

Run only with `SWARM_SKIP_DOTENV=1 DJANGO_DEBUG=true`, and with `PYTHONPATH`
pointing at this isolated checkout's `src`; unset host `DATABASE_URL` and
`POSTGRES_*`. Targeted fictional Django `pytest` cases cover ownership, anonymous
denial, canonical transcript reuse, retired rows, membership isolation,
invalid fields, active jobs, and transactional rollback.
