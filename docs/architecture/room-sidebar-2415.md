# Agent-first room sidebar — issue #2415

**Scope:** browser UI for the existing owner-scoped rooms, membership and durable
turn API in #2370, not a backend schema or permission change. One canonical
`ChatConversation` and `ChatMessage` transcript per room.

## Interaction

- Existing single-agent rail entries remain as before. Named authenticated
  operators also see an **Agent rooms** segment in the same rail, not a
  separate channel namespace. Each room row reuses `AgentAvatar` from its
  anchor agent, with a small visible `#` overlay and an accessible `Room:`
  name. Two rooms with the same anchor remain distinct destinations.
- **Create room** uses the existing agent catalog and optionally a title;
  POST creates a backend room and navigates to `/rooms/{uuid}`. It never
  repurposes the underlying single-agent session.
- The dedicated room page reads exactly the shared canonical turns; user
  messages display the target seat, assistant messages the recorded speaker.
  `POST /v1/rooms/{uuid}/turns/` submits a member and prompt, generating a
  request UUID, returning the existing durable ChatJob receipt. Its status is
  polled only while pending. No client chooses model, owner, role or speaker.
- **Room settings** allow title changes, adding agents by validated backend
  identifier and removing non-anchor agents; the backend blocks removal during
  active jobs. A departed membership remains in history. Room deletion and
  anchor handoff do not exist and are not mocked as available controls.
- All ownership-scoped reads and writes explicitly use `credential:'session'`.
  A bearer token or shared anonymous-preview principal never masquerades as a
  named room owner. Unauthorized requests hide the room rail; accessing an
  unknown or foreign room shows a refusal instead of chat data.
- Accessible labels and >=44 px touch-target utility classes apply to the
  create, select, member and send controls. Old chat navigation stays intact.

## Known boundaries

- Room turn lists are currently paged to the latest 100 messages; no event
  replay, realtime room websocket or cross-device presence is claimed.
- Sending a turn invokes the existing durable-job backend and hence can invoke
  a model **if a named user explicitly sends it**. Build, tests and deployment
  never submit production model prompts.
- Agent adds use an exact ID because the backend metadata API has no
  authoritative account-scoped agent catalog endpoint for membership; the
  server validates identifier shape and ownership before any action.
- Pre-existing rail footer test `AgentSidebar.test.tsx` (#182) has a known
  baseline failure: its footer allowlist omits the existing Fleet link.
  Verified reproduced against deployed `90dcf6ba5` prior to changes. The
  other focused sidebar regressions and new room tests pass.

## Validation and lifecycle

Existing clean feature branch at `~/dev/oswarm-2370-agent-first-ui`, linked to
issue #2415. Reuse existing `node_modules` via symlink, no installs. Verify
TypeScript, targeted ESLint, React Vitest + old rail regressions, Vite build
and bundle-budget check offline. Squash merge, then atomically install just the
built frontend assets on Ubuntu Max with a preserved rollback copy. No hosted
CI or production DB migration. After verified deployment, remove the clean
feature checkout and leave its source in `main`/GitHub and its safe local
branch reference intact. Preserve all unrelated dirty worktrees and external
checkouts.
