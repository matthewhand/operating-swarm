/**
 * #856 slice G — the rail's three row renderers, moved verbatim from
 * AgentSidebar.tsx behind a createRowRenderers(deps) factory.
 *
 * The factory receives every closure dependency the span referenced
 * (avatars, slot, helpers, drag/menu handlers, activity state) as one deps
 * object and returns exactly the three renderers. Behavior is unchanged —
 * this is a pure move; the pins live in components/__tests__/rowsRender.test.tsx.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pass-through deps during extraction
import { facesFromDeclaredRoster, type DeclaredTeamRoster } from '../../lib/declaredRoster'
import { getScopedRowLastMessage } from '../../lib/chatTime'
import { GROUP_AVATAR_MAX_FACES } from '../GroupAvatar'
// #1705: the selected-state glyph. Imported here (not injected) because it is a
// static decoration, not one of the injectable seat renderers.
import { Check, MessageSquare } from 'lucide-react'
// #1726: a chat row's destination and id shape.
import { chatRowForSelection, railChatRowHref, type RailChatRow } from '../../lib/railChatRows'
import type { DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent } from 'react'
import type { RemoteEntry } from '../../lib/remotesCatalog'
// The scale-out row opens the picker straight from already-loaded rail rows, so
// there is no fetch to report — but the list state still goes through the one
// owner, so this path and the fetched one cannot paint different sentences.
import { osSessionListState } from '../../lib/agentSessions'
import { isAgyProjectSeatId } from '../../lib/cliAgentContext'
import type { SidebarAgent } from '../../features/sidebar/rows'
import type { StackFace } from '../../lib/avatarStack'
import type { TeamRoster } from '../../lib/teamRosters'
import { getTurnSnapshot, isAgentTurnActive, type TurnSnapshot } from '../../lib/agentTurns'
import { peekAgentProfile } from '../../lib/agentProfile'
import { remoteRailDetail, remoteQuietSubtitle } from '../../lib/remoteKinds'
import { SeatSignal } from './SeatSignal'
import { seatRefForAgent } from '../../lib/supportAgent'
import { seatDisplayName } from '../../lib/seatHealth' // #1658
// #1876: the kind-scoped remote-health read, imported from the store itself
// rather than threaded through `deps`. It is a module-level singleton — the
// same instance every other surface reads — so an injected copy could only
// ever be a second source of truth, and the row that needs it is the one surface
// whose deps object is assembled elsewhere.
import { isRemoteKindOffline } from '../../lib/remoteHealth'
// The relation between a group row's members, and the name that states it.
// Imported rather than injected for the same reason as the line above: the
// coercion lives in exactly one place (`normalizeSequential`, the mirror of
// `normalize_sequential`), so an injected `relationForRoster` could only be a
// second one, and a second one that disagreed with the executor is precisely the
// bug `grouping.py` exists to make impossible.
import { RELATION_DISPLAY, relationForRoster } from '../../lib/groupingTaxonomy'
// #1692: one avatar-URL precedence for every seat surface.
import { SEAT_AVATAR_GL, SEAT_AVATAR_SIZE, seatAvatarSrc } from '../../lib/seatAvatar'
// #2047: which of a seat's discussions this row is. The DECISION (index,
// secondary-or-not, team refusal, creation-order tie-break) lives in
// `lib/seatInstances` for both surfaces that state it, and the MARKER lives in
// `components/SeatInstanceBadge` for the same reason. Neither is re-derived
// here — a rail-local numbering scheme is the disagreement this import exists
// to prevent.
import { seatInstancePlan } from '../../lib/seatInstances'
import SeatInstanceBadge from '../SeatInstanceBadge'
import { RoleBadgeIcon } from '../RoleBadgeIcon'
export interface RowRendererDeps {
  decisionAgentIds?: string[]
  sessionSubtitle?: string
  [key: string]: any
}

export function createRowRenderers(props: RowRendererDeps) {
    const { AgentAvatar, Link, NEEDS_APPROVAL_LABEL, GroupAvatar, RailRowSlot, StackedAvatars, Users, activeCliRail, activeHerdrRow, activeRail, activeSessionId, activeTaskSessionCount, agentLabel, agentRole, agentTurns, allowRowDrop, approvalWaitIds, beginRowDrag, catalog, chatRows, cliRunningIds, declaredRosterForTeam, defaultSessionForRemote, defaultSessionForTeam, draggingId, dropOnSelf, dropReorder, dropTargetId, finishDrag, formatRailTimestamp, isAvatarOnly, isCliRailAgent, isHerdrAgent, isMac, isPinnedId, isRailRowSelectable, isRailRowSelected, isRemoteOffline, loadLocalNewChatPerTask, markStackWorking, navigate, onClose, openDefinition, openGroupPicker, orderedFacesByRecency, parseAgentDragPayload, peekApprovalWait, peekCliRunning, peekRailDrag, pickOrClose, railKeyboardReorder, railTeamStackLayout, remoteHideId, resolvedHiddenIds, roleBadgeLabel, roleCssClass, rosterById, showRoster, rowMenuHandlers, selectRailRowRange, sessionsByAgent, sessionsForRemote, sessionsForTeam, setSessionPicker, settingsTick, shouldOpenSessionPicker, sidebarHref, stackFacesForRemote, stackFacesForTeam, teamChatFaceStack, teamHideId, teamSidepaneStack, toggleRailRowSelection, unreadIds } = props as any
    // #1244: the working motion is a cross-seat contract. Renderers must read
    // the live global registry, not just the snapshot the (possibly stale or
    // unmounted) parent passed down. When the parent prop is present it is
    // still OR'd in so a parent can surface turns the registry has not seen.
    const workingSnapshot: TurnSnapshot = agentTurns
      ? { ...getTurnSnapshot(), ...agentTurns }
      : getTurnSnapshot()
    const isSeatWorking = (id: string) =>
      Boolean(isAgentTurnActive(id, workingSnapshot) || cliRunningIds.has(id) || peekCliRunning(id))

    /* #1740 — Alt+Arrow reordering, on the SAME handler #1705 owns.
     *
     * `railReorderIntent` is the single gate (Alt alone, one of four arrows),
     * and it mirrors the guard of the window-level `onAltArrow` navigation
     * handler in AgentSidebar byte for byte — so the two can never both claim
     * one event. This one runs first (React's root listener is inside the
     * window), and when it claims the key it calls `preventDefault`, which the
     * window handler honours via its `defaultPrevented` bail. The existing
     * #1705 Space branch above is unchanged and still wins on Space, and
     * `inner.onKeyDown` (the row's ContextMenu / Shift+F10 opener) is still
     * forwarded for every key this does not claim. */
    const railRowSelection = (
      id: string,
      inner: {
        onClick?: (event: ReactMouseEvent<HTMLElement>) => void
        onKeyDown?: (event: any) => void
      } = {},
    ) => {
      const selected = Boolean(isRailRowSelected?.(id))
      return {
        'data-selected': selected ? 'true' : 'false',
        onClick: (event: ReactMouseEvent<HTMLElement>) => {
          if (isRailRowSelectable?.(id) !== false && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            toggleRailRowSelection?.(id)
            return
          }
          if (isRailRowSelectable?.(id) !== false && event.shiftKey) {
            event.preventDefault()
            selectRailRowRange?.(id)
            return
          }
          inner.onClick?.(event)
        },
        onKeyDown: (event: any) => {
          if (
            event.key === ' ' &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            isRailRowSelectable?.(id) !== false
          ) {
            // Space on a <button> would also fire a synthetic click and open
            // the seat, so it is consumed here rather than appended to.
            event.preventDefault()
            toggleRailRowSelection?.(id)
            return
          }
          // #1740: reorder within the section, or change section. `handled`
          // is false when the row is not re-orderable (a collapsed block, a
          // row the caller excluded) so the key falls through untouched.
          if (isRailRowSelectable?.(id) !== false && railKeyboardReorder?.(id, event)) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          inner.onKeyDown?.(event)
        },
      }
    }

    /* Selection is not a colour: a glyph rides the row's avatar slot (already a
       `position: relative` box) so the state reads without colour AND without
       reflowing the name. `aria-hidden` — the bulk bar's live count is the
       announced part. */
    const railRowSelectedCheck = (id: string) =>
      isRailRowSelected?.(id) ? (
        <span
          className="os-rail-selected-check absolute -left-0.5 -top-0.5"
          data-testid="rail-selected-check"
          aria-hidden="true"
        >
          <Check className="h-3 w-3" />
        </span>
      ) : null

  const renderAgentRow = (agent: SidebarAgent, hidden: boolean) => {
    const profile = peekAgentProfile(agent.id)
    const name = agentLabel(agent)
    const herdr = isHerdrAgent(agent)
    /* #1726: this row may be a CHAT with the seat, not the seat itself.
     *
     * The chat rides on the row's own agent object (`railChat`, set by the
     * rail when it builds the row) rather than in a seat-keyed lookup, which
     * is the difference between "a second row" and "the seat row wearing the
     * chat's hat": a lookup keyed by `agent.id` would hand the chat to the
     * SEAT row too, and one of the two would win. Tagged per row, both render
     * and each keeps its own rail id. `agent.id` stays the SEAT id, so the
     * avatar, role, profile and kind buckets still resolve to the agent. */
    const chat = (agent as { railChat?: RailChatRow | null }).railChat ?? null
    const railId = chat ? chat.id : agent.id
    const chatTitle = chat ? chat.title : ''
    const sessions = chat ? [] : sessionsByAgent[agent.id] ?? []
    // A chat row is already ONE session: it must not also become the seat's
    // scale-out picker, or clicking the twin would open the seat's list again
    // instead of the session the row names.
    const scaleOut = !herdr && !chat && !isAgyProjectSeatId(agent.id) && shouldOpenSessionPicker(sessions)
    // #543: herdr seats are URL-addressable now (`herdrRowIdFromParams`), so
    // the targeted agent's row goes active exactly like a remote row.
    // A derived CLI row is targeted by `?blueprint=cli_agent&cli=<cli>`
    // (`activeCliRail`), which `activeRail` alone cannot resolve — and when it
    // is set it is the only CLI row that should light, so the generic
    // `cli_agent` seat does not stay active beside it.
    //
    // #1726: when the URL names a session, the CHAT row is the row the pane
    // is showing. `?blueprint=<seat>&session=<session>` matches the seat row's
    // id AND the chat row's own, so a plain comparison lit up both and left the
    // operator with two highlighted rows and no way to tell which had focus.
    //
    // Selection is MUTUALLY EXCLUSIVE, by operator decision: a chat row is a
    // PEER of its seat for selection, not a subordinate of it, so selecting one
    // must not also select the other. Do not restore the second highlight, and
    // do not "soften" it into a weaker seat emphasis — a rail row with any
    // emphasis is a rail row an operator has to decode, and decoding two of
    // them is the bug. (This is about the SELECTED state only: the chat row
    // stays derived — no config of its own, not a fifth seat kind, and
    // `roles/registry.py` still refuses a role write onto a `chat:` id.)
    //
    // The seat therefore keeps its row, its slot in the order, its face and its
    // name; what it gives up is "this is the page you are on", which is the
    // part that was genuinely ambiguous. A seat row asks about the WHOLE row
    // set (`chatRowForSelection`) rather than about itself, which is the only
    // way a seat can see a chat standing on it. The seat's identity is not lost
    // with its highlight — the chat row NAMES its seat on its second line, and
    // "which seat has chats" is already answered three other ways (chats filed
    // directly beneath the seat, the seat's stacked session faces, the per-seat
    // discussion index).
    const seatSupersededByChat =
      !chat && Boolean(chatRowForSelection(chatRows, activeRail, activeSessionId))
    const chatOwnsUrl = Boolean(chat && activeRail === chat.agentId && activeSessionId === chat.sessionId)
    const active = !seatSupersededByChat && (chatOwnsUrl || Boolean(!chat && (
      (activeHerdrRow && herdr && activeHerdrRow === agent.id) ||
      Boolean(activeCliRail && activeCliRail === agent.id) ||
      Boolean(activeRail && !activeCliRail && !herdr && activeRail === agent.id)
    )))
    const nativeSelection = active && activeSessionId && !chat &&
      (herdr || isCliRailAgent(agent) || ['acp', 'acpx', 'remote'].includes(agent.kind ?? ''))
    const role = agentRole(agent)
    const dragging = draggingId === railId
    const dropping = dropTargetId === railId
    const badge = roleBadgeLabel(role)
    const taskCount = !chat && settingsTick >= 0 && loadLocalNewChatPerTask(agent.id)
      ? activeTaskSessionCount(agent.id)
      : 0
    const dataRole = role !== 'default' ? role : undefined
    const className = `os-agent-row group/row ${active ? 'os-agent-row--active' : ''} ${
      dragging ? 'os-agent-row--dragging' : ''
    } ${dropping ? 'os-agent-row--drop' : ''}`
    // A child conversation cannot borrow the parent seat's latest event.
    const { snippet, timestamp, previewClass } = getScopedRowLastMessage(railId, chat ? undefined : agent)
    const timestampLabel = formatRailTimestamp(timestamp)
    const unread = unreadIds.includes(railId)
    const needsApproval = approvalWaitIds.has(agent.id) || peekApprovalWait(agent.id)
    const needsInput = props.decisionAgentIds?.includes(agent.id) === true
    const agentWorking = isSeatWorking(agent.id)
    // #1196: a seat whose execution kind is a remote harness (herdr, trueforge,
    // …) shows the offline dot when that harness is unreachable. Unknown kinds
    // read 'pending' → false, so CLI/API rows are untouched.
    //
    // #1876: read by KIND, not by id. A `Blueprint` carries the harness kind and
    // nothing that names the instance, and asking the instance-keyed store with
    // a kind used to land on whichever instance shared that string — so a
    // `trueforge-2` (the second instance) refusing TCP was reported through its healthy
    // the first instance sibling. `isRemoteKindOffline` aggregates over the kind instead,
    // which is the most a kind-only surface can honestly claim.
    const agentRemoteOffline = Boolean(isRemoteKindOffline(agent.kind ?? ''))
    const mark = (
      scaleOut ? (
        // Teams/remotes (#398) must not be stacked here — import AvatarStack there.
        <StackedAvatars sessions={sessions} />
      ) : (
        <AgentAvatar
          src={seatAvatarSrc(agent)}
          agentId={agent.id}
          role={role}
          // #1692: the rail row and the chat-header pill are the two seat
          // identity surfaces; both take their size tier and their WebGL
          // decision from `lib/seatAvatar` so one agent cannot wear two.
          size={SEAT_AVATAR_SIZE}
          gl={SEAT_AVATAR_GL}
          active={agentWorking}
          status={agentWorking ? 'working' : 'idle'}
        />
      )
    )
    /* The role is drawn as a glyph, not a word: a row that resized itself to
     * the length of a role name was the widest thing on the rail after the
     * face, and the name was the first thing clipped when the rail narrowed.
     * `RoleBadgeIcon` keeps the role's own name on the badge — as its
     * accessible name and as the text node `font-size: 0` hides — so the row
     * still announces which role it is and `textContent` still reads
     * "Support". It stays a plain span: the row is the link, and a focusable
     * badge would put every role in the Tab order a second time. */
    const roleBadgeNode = badge ? (
      <RoleBadgeIcon
        role={role}
        label={badge}
        roleAttr={role}
        definitionId={agent.id}
        size={12}
        className={`shrink-0 ${roleCssClass(role)}`}
      />
    ) : null
    /* #1726: a chat row is labelled by its SESSION, and says whose chat it
     * is on the second line. Two rows with the same name would leave the
     * operator unable to tell the seat from its own twin, so the session
     * title is the primary label and the seat name becomes the subtitle. */
    const rowTitle = chat ? chatTitle || 'New chat' : name
    const rowSubtitle = chat ? `Chat with ${name}` : null
    /* #2047: which of this seat's discussions the row is.
     *
     * `AgentSidebar` already holds the rail's chat rows and already re-reads
     * them on the store's own event, so `chatRows` arrives in `deps` — the
     * plan needs no new plumbing and no second subscription. A SEAT row has no
     * conversation, so the plan refuses it and the seat's own row stays
     * unmarked no matter how many chats hang off it.
     *
     * `kind` is passed so the plan's own team refusal still applies here: a
     * chat row's seat is an agent row by construction today, and if a team's
     * members ever became addressable as chat seats the number must not appear
     * on them without this. */
    const seatInstance = seatInstancePlan({
      seatId: chat ? chat.agentId : '',
      conversationId: chat ? chat.sessionId : '',
      chatRows,
      kind: agent.kind ?? null,
    })
    /* The row states an explicit `aria-label`, which REPLACES its content as the
     * accessible name — so `SeatInstanceBadge`'s own clipped sentence would be
     * silent here, and the fact has to go into the name instead. The words are
     * `plan.label`, straight from the shared plan, so the two surfaces state
     * the same sentence and only one of them is ever announced. */
    const accessibleLabel = chat
      ? `Chat with ${name}: ${rowTitle}${seatInstance.label ? `, ${seatInstance.label}` : ''}`
      : null
    const body = (
      <>
        <span className="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center">
          {railRowSelectedCheck(railId)}
          {chat ? (
            /* #2047: ONE corner, two tenants, and the number outranks the
             * glyph — for the same reason `RailRowSlot`'s tenants have an
             * order: the scarce corner cannot hold both.
             *
             * The glyph answers "is this a chat?"; the index answers "which
             * chat?". A numbered row is a chat row by construction (only a row
             * with a conversation gets an index), so the number already
             * contains the glyph's answer and the two would be stacked on the
             * same 32px face. That also makes the overlay WIDTH-NEUTRAL: the
             * numeral replaces a 10px glyph in the same box, so the row's
             * width, its name's run and its hit target are unchanged — measured
             * at every reachable tier and both text scales by
             * `measure-rail-label-lines-1921.mjs`.
             *
             * The other two corners are already taken (selection at top-left,
             * remote-offline at top-right), and beside-the-name is not
             * available at all: the ultra-compact tier drops the label column
             * outright, which is exactly the width where telling three chats of
             * one seat apart matters most. See the module note on
             * `lib/seatInstances` for the renumbering ceiling this inherits. */
            seatInstance.secondary ? (
              <SeatInstanceBadge
                plan={seatInstance}
                seatName={name}
                className="z-10"
              />
            ) : (
              // #1726: the affordance the issue asks for — a chat is marked as a
              // chat ON the avatar, so the twin is distinguishable from the
              // seat row without reading the label. `aria-hidden` because the
              // row's own accessible name already says "Chat with <seat>"; the
              // glyph is the visual half of that same statement.
              //
              // #2047: `pointer-events-none` added. It is decoration sitting on
              // top of the row's own hit target, and it measured as
              // `pointer-events: auto` in Chromium — so the ~12px of the row a
              // user aims at when clicking a chat's face was answering to the
              // glyph rather than to the row. `SeatInstanceBadge`'s wrapper has
              // always carried it, so this also makes the two tenants of the
              // corner agree. No visual or geometric effect: the gate measures
              // the same box either way.
              <span
                className="os-rail-chat-badge pointer-events-none absolute -bottom-0.5 -right-0.5 z-10 inline-flex items-center justify-center rounded-full bg-base-100 text-base-content ring-1 ring-base-300"
                data-testid="rail-chat-badge"
                aria-hidden="true"
              >
                <MessageSquare className="h-2.5 w-2.5" strokeWidth={2.5} />
              </span>
            )
          ) : null}
          <SeatSignal seat={seatRefForAgent(agent)} failed={agentRemoteOffline} />
          {mark}
        </span>
        <span className="os-agent-row__label-col min-w-0 flex-1">
          <span className="flex min-w-0 flex-col gap-0.5">
            {/* #500/#501: name and slot share one line, so the tip layers over
                the time instead of occupying a line of its own. */}
            <span className="os-rail-name-line text-sm font-semibold leading-5">
              <span className="os-rail-row-name" title={rowTitle} data-testid="rail-agent-name">{rowTitle}</span>
              <RailRowSlot
                isMac={isMac}
                unread={unread}
                badge={roleBadgeNode}
                timestampLabel={timestampLabel}
              />
            </span>
          </span>
          <span className="mt-0.5 flex min-w-0 items-center justify-between gap-1.5 text-xs text-base-content/45">
            <span
              className={`block truncate min-w-0 flex-1${needsApproval ? ' os-rail-attention' : ''}${
                !nativeSelection && !needsApproval && !needsInput && previewClass === 'error' ? ' os-rail-error-preview' : ''
              }`}
              data-preview={!nativeSelection && !needsApproval && !needsInput && previewClass === 'error' ? 'error' : undefined}
              data-testid={needsApproval ? 'rail-needs-approval' : undefined}
            >
              {needsApproval
                ? NEEDS_APPROVAL_LABEL
                : needsInput
                  ? <span className="badge badge-xs badge-warning badge-outline" data-testid="rail-needs-input">Needs input</span>
                  : nativeSelection ? props.sessionSubtitle
                : rowSubtitle
                  ? `${rowSubtitle}${snippet ? ` — ${snippet}` : ''}`
                  : snippet || profile?.description || agent.description}
            </span>
            {taskCount > 1 ? (
              <span
                className="badge badge-sm badge-outline shrink-0"
                data-task-sessions={taskCount}
                title={`${taskCount} running chats`}
              >
                {taskCount} chats
              </span>
            ) : null}
          </span>
        </span>
      </>
    )
    /* #1726: a chat row links to its OWN session; a seat row keeps
     * `sidebarHref`. One destination each, no conditional inside JSX. */
    const rowHref = chat ? railChatRowHref(chat) : sidebarHref(agent)
    if (herdr) {
      const herdrMenu = rowMenuHandlers(
        agent.id,
        name,
        hidden,
        isHerdrAgent(agent) ? 'herdr' : 'api',
      )
      return (
        <a
          href={rowHref}
          className={className}
          title={rowTitle}
          data-agent-id={railId}
          data-role={dataRole}
          data-chat-row={chat ? 'true' : undefined}
          aria-label={accessibleLabel ?? undefined}
          draggable={!hidden}
          onDragStart={(event) => beginRowDrag(event, { id: railId, name })}
          onDragEnd={finishDrag}
          onDragOver={(event) => allowRowDrop(event, railId)}
          onDrop={(event) => dropReorder(event, railId)}
          onMouseLeave={(event) => event.currentTarget.blur()}
          {...herdrMenu}
          {...railRowSelection(railId, {
            onClick: (event) => {
              pickOrClose?.()
              event.currentTarget.blur()
            },
            onKeyDown: herdrMenu.onKeyDown,
          })}
        >
          {body}
        </a>
      )
    }
    /* #1726: the row's menu identity. A chat row is a session, so the menu
     * gets the `'chat'` kind (which the capability matrix reads to grey Edit /
     * Duplicate) while `entityId` stays the SEAT, so every seat-shaped action
     * still addresses the agent. `resolveMenuKind` unwraps the id as a
     * fallback for the paths that only have the rail id. */
    const rowMenuKind = chat
      ? 'chat'
      : isCliRailAgent(agent)
        ? 'cli'
        : isHerdrAgent(agent)
          ? 'remote'
          : 'api'
    const rowMenu = rowMenuHandlers(railId, rowTitle, hidden, rowMenuKind)
    const dragHandlers = {
      draggable: !hidden,
      onDragStart: (event: ReactDragEvent) => beginRowDrag(event, { id: railId, name }),
      onDragEnd: finishDrag,
      onDragOver: (event: ReactDragEvent) => allowRowDrop(event, railId),
      onDrop: (event: ReactDragEvent) => dropReorder(event, railId),
      onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => {
        event.currentTarget.blur()
      },
      ...rowMenu,
    }

    if (scaleOut) {
      return (
        <div
          className="os-agent-row-wrap"
          data-role={role}
          data-scale-out="true"
        >
          <button
            type="button"
            className={`${className} w-full`}
            title={rowTitle}
            data-agent-id={railId}
            data-role={dataRole}
            data-scale-out="true"
            aria-haspopup="dialog"
            aria-current={active ? 'page' : undefined}
            aria-label={`${name}, ${sessions.length} sessions`}
            {...dragHandlers}
            {...railRowSelection(railId, {
              onClick: (event) => {
                setSessionPicker({
                  agentId: agent.id,
                  agentName: name,
                  sessions,
                  listState: osSessionListState({ rows: sessions }),
                })
                event.currentTarget.blur()
              },
              onKeyDown: rowMenu.onKeyDown,
            })}
          >
            {body}
          </button>
        </div>
      )
    }

    return (
      <div
        className="os-agent-row-wrap"
        data-role={role}
      >
        <Link
          to={rowHref}
          className={className}
          title={rowTitle}
          data-agent-id={railId}
          data-role={dataRole}
          data-chat-row={chat ? 'true' : undefined}
          // #1726: the row's TEXT runs the session title into the seat name
          // ("Fresh threadChat with Alpha"), so a chat row states its own
          // accessible name instead of leaving a screen reader to guess where
          // one ends. A seat row keeps its text-derived name untouched.
          aria-label={accessibleLabel ?? undefined}
          aria-current={active ? 'page' : undefined}
          {...dragHandlers}
          {...railRowSelection(railId, {
            onClick: (event) => {
              pickOrClose?.()
              event.currentTarget.blur()
            },
            onKeyDown: rowMenu.onKeyDown,
          })}
        >
          {body}
        </Link>
      </div>
    )
  }

  /**
   * A team's rail avatar is its membership — up to {@link GROUP_AVATAR_MAX_FACES}
   * member faces arranged in a circle (the shared `GroupAvatar`), with a `+N`
   * remainder. Remotes keep the single chat-face rule, and a team whose roster
   * has not resolved keeps the generic team mark rather than inventing a member.
   */
  const renderTeamAvatar = ({
    name,
    face,
    remainder,
    declared,
    teamId,
    recencyFaces,
    collapsed,
    remoteSeat,
    busy,
    groupChat,
    declaredFaces,
  }: {
    name: string
    face?: StackFace | null
    remainder: number
    declared?: DeclaredTeamRoster | null
    teamId?: string
    /** Recency-ordered team faces (also the group-avatar membership). */
    recencyFaces?: StackFace[]
    /** Collapsed (avatar-width) rail — one face only. */
    collapsed?: boolean
    /**
     * This row IS a remote seat, so it gets its own face rather than the
     * generic team mark. The face is the seat's normal themed avatar — seats
     * never wear a remote platform's brand art, whatever the remote is called.
     */
    remoteSeat?: boolean
    /** A turn is in flight on this seat, so the face signals it. */
    busy?: boolean
    /** A real team (not a remote) renders the circular group avatar. */
    groupChat?: boolean
    /** Declared persona faces with the runtime's working state already applied. */
    declaredFaces?: StackFace[]
  }) => {
    if (groupChat) {
      // A declared roster must be drawn from the faces the caller already
      // resolved against the live working registry — rebuilding them here would
      // throw that state away and leave a single-active team with nothing lit.
      const members = declared ? (declaredFaces ?? []) : (recencyFaces ?? [])
      if (members.length > 0) {
        const faceCount = Math.min(GROUP_AVATAR_MAX_FACES, members.length)
        return (
          <span
            className="os-team-face os-team-face--group relative inline-flex shrink-0 items-center justify-center"
            data-testid="team-chat-face"
            data-remainder={String(Math.max(0, members.length - faceCount))}
            data-stack-count={String(faceCount)}
            data-member-count={String(members.length)}
            data-rail-collapsed={collapsed ? 'true' : 'false'}
            data-active-worker-id={members.find((m) => m.working)?.agentId || members.find((m) => m.working)?.id || undefined}
          >
            <GroupAvatar members={members} size="sm" />
            <span className="os-team-face__channel-hash" aria-hidden="true">#</span>
          </span>
        )
      }
    }
    if (!face) {
      if (remoteSeat) {
        return (
          <AgentAvatar
            agentId={teamId || name}
            alt={name}
            size="sm"
            active={Boolean(busy)}
            status={busy ? 'working' : 'idle'}
          />
        )
      }
      return (
        <span
          className="os-team-mark os-agent-team-icon flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-base-300 text-base-content/80"
          aria-hidden="true"
        >
          {groupChat ? <span aria-hidden="true">#</span> : <Users className="h-3.5 w-3.5" />}
        </span>
      )
    }
    // face — collapsed shows the most recently active member, wide shows the
    // chat target — and the `+N` remainder sticker (roster minus the face)
    // rides along in both. The graduated mini row is retired.
    const layout = railTeamStackLayout(recencyFaces ?? [], Boolean(collapsed))
    if (collapsed) {
      const solo = layout.faces[0] ?? face
      return (
        <span
          className="os-team-face relative inline-flex shrink-0 items-center justify-center"
          data-testid="team-chat-face"
          data-remainder={String(remainder)}
          data-stack-count="1"
          data-rail-collapsed="true"
          data-active-worker-id={solo?.agentId || solo?.id || undefined}
        >
          <AgentAvatar
            src={seatAvatarSrc(solo)}
            agentId={solo.agentId || solo.id}
            alt={solo.name || name}
            size="sm"
            status={solo.working ? 'working' : 'idle'}
            active={Boolean(solo.working)}
          />
          {remainder > 0 ? (
            <span className="os-team-face__remainder" data-testid="team-remainder" aria-hidden="true">
              +{remainder}
            </span>
          ) : null}
        </span>
      )
    }
    return (
      <span
        className="os-team-face relative inline-flex shrink-0 items-center justify-center"
        data-testid="team-chat-face"
        data-remainder={String(remainder)}
        data-stack-count="1"
        data-rail-collapsed="false"
        data-active-worker-id={face?.agentId || face?.id || undefined}
      >
        <span className="inline-flex items-end justify-center">
          <span
            className="relative inline-flex shrink-0"
            // The face inside is sized in `rem` (`index.css`:
            // `.os-agent-avatar--sm { width: 1.75rem }`), so a `px` wrapper is a
            // fixed box drawn around a box that grows with the reader's text
            // size. At a 1.5x root `sm` is 42px inside a 32px wrapper, the
            // wrapper does not clip, and nothing between it and the label column
            // does either — so the face painted over the first characters of the
            // row's own name. That was measured, not deduced:
            // `scripts/measure-remote-rail-row-1752.mjs` found
            // `elementFromPoint` at the name's first pixel column resolving to
            // `.os-team-face__large` rather than to the name, at the laptop rail
            // width, at 1.5x, in both themes.
            //
            // `2rem` is 32px at a 16px root, so the 1.0x layout is exactly the
            // width it was, and the ratio this wrapper was choosing — a little
            // more room than the face, for the working ring — is preserved at
            // every root size instead of only at one of them.
            style={{ width: '2rem', height: '2rem' }}
          >
            <AgentAvatar
              src={seatAvatarSrc(face)}
              agentId={face.agentId || face.id}
              alt={face.name || name}
              size="sm"
              className="os-team-face__large"
              status={face.working ? 'working' : 'idle'}
              active={Boolean(face.working)}
            />
          </span>
        </span>
        {remainder > 0 ? (
          <span
            className="os-team-face__remainder"
            data-testid="team-remainder"
            aria-hidden="true"
          >
            +{remainder}
          </span>
        ) : null}
      </span>
    )
  }

  const renderTeamLink = (team: TeamRoster, hidden: boolean, nested = false) => {
    const name = team.name || team.id
    const hideId = teamHideId(team.id)
    const active = Boolean(activeRail) && activeRail === hideId
    const sessions = sessionsForTeam(team)
    const declared = declaredRosterForTeam(team, catalog)
    const rawFaces = stackFacesForTeam(team)
    // #438: the face is the team's chat target — `chief_of_staff_id`, else the
    // CoS-roled member, else the first. `defaultSessionForTeam` already owns
    // that rule, so the rail reads it rather than inventing a second one.
    const chatTargetId = defaultSessionForTeam(team)?.memberId ?? ''
    const marked = markStackWorking(
      rawFaces,
      (id: string) =>
        isSeatWorking(id) ||
        (isSeatWorking(hideId) && rawFaces.length <= 1),
    )
    const teamWorkerBusy = Boolean(
      marked.anyWorking ||
      isSeatWorking(hideId),
    )
    // NOTE: `teamSidepaneStack` caps the list at STACK_FACE_LIMIT, so it cannot
    // be the source of the remainder — a 5-member team would report +2. The
    // remainder is the *roster* minus the one face, which is what #438 specifies.
    const chatFace = declared
      ? null
      : teamChatFaceStack(teamSidepaneStack(marked.faces, teamWorkerBusy).faces, chatTargetId)
        .face
    const totalMembers = declared
      ? declared.parsed
        ? declared.count
        : 1
      : team.members
        ? team.members.length
        : rawFaces.length
    const teamRemainder = declared || totalMembers <= 1 ? 0 : totalMembers - 1
    // **Is a send from this row answered by every member, or one at a time?**
    //
    // That is the relation, and it is the stored `sequential` flag read through
    // `relationForRoster` — the same derivation `TeamComposer` and
    // `RigTopologyView` use, off the same field `execute_roster` reads. The row
    // previously said nothing about it, so a relay and a fan-out were the same
    // picture of N faces and a `+N`: the group avatar says how MANY members a
    // row stands for and never how a send reaches them.
    //
    // A roster of one has nothing to disambiguate — it answers the same way
    // either way — so the caption is withheld there and `data-relation` still
    // carries the answer for anything reading the row structurally.
    const relation = relationForRoster(team)
    const relationName = RELATION_DISPLAY[relation].name
    const relationCaption =
      totalMembers > 1 ? (
        <span className="os-rail-relation" data-testid="rail-group-relation" data-relation={relation}>
          <span className="os-rail-relation__name">{relationName}</span>
        </span>
      ) : null
    const dragging = draggingId === hideId
    const dropping = dropTargetId === hideId
    // #438: the roster is no longer fanned into faces, so "needs approval" is the
    // chat face's state (the member the row represents) rather than any member.
    const teamNeedsApproval =
      approvalWaitIds.has(teamHideId(team.id)) ||
      peekApprovalWait(teamHideId(team.id)) ||
      Boolean(
        chatFace &&
          (approvalWaitIds.has(chatFace.id) || peekApprovalWait(chatFace.id)),
      )
    const { snippet: teamSnippet, timestamp: teamTime, previewClass: teamPreviewClass } = getScopedRowLastMessage(teamHideId(team.id), team)
    const teamTimestampLabel = formatRailTimestamp(teamTime)
    const unread = unreadIds.includes(hideId)
    // #639 (REQ-909) as revised by #817: recency-ordered faces — every state
    // renders one face (most recently active when collapsed, chat target when
    // wide) plus the roster `+N` sticker. No mini row in either state.
    const teamRecencyFaces = orderedFacesByRecency(marked.faces)
    // The declared roster is drawn from the same working registry as the live
    // one, so the group avatar shows the members the runtime is actually
    // running — every one of them under a fan-out, the single answering seat
    // under a single-active team.
    const declaredFaces = declared
      ? facesFromDeclaredRoster(declared, team.id, isSeatWorking)
      : undefined
    // #525: no `Team` badge. Team membership is not a role, so the pill was
    // claiming role status — same reason #496 removed `Remote`. The right slot
    // now falls through to the row's timestamp.
    const teamMenu = rowMenuHandlers(hideId, name, hidden, 'team', sessions, team.id)
    return (        <Link
          to={`/chat?team=${encodeURIComponent(team.id)}`}
          title={name}
          className={`os-team-item os-agent-row group/row os-agent-row--team ${
          active ? 'os-agent-row--active' : ''
        } ${nested ? 'os-agent-row--nested' : ''} ${dragging ? 'os-agent-row--dragging' : ''} ${
          dropping ? 'os-agent-row--drop' : ''
        } ${teamWorkerBusy ? 'os-agent-row--working-stack' : ''}`}
        aria-current={active ? 'page' : undefined}
        aria-label={`${name} (team) — ${relationName}, ${totalMembers} ${totalMembers === 1 ? 'member' : 'members'}`}
        data-agent-id={hideId}
        data-kind="team"
        data-relation={relation}
        data-stack-count={String(Math.min(GROUP_AVATAR_MAX_FACES, totalMembers))}
        data-remainder={String(Math.max(0, totalMembers - GROUP_AVATAR_MAX_FACES))}
        data-persona-count={declared ? String(declared.parsed ? declared.count : 1) : undefined}
        data-roster={declared ? 'declared' : undefined}
        data-active-worker-id={chatFace?.agentId || chatFace?.id || undefined}
        draggable={!hidden}
        onDragStart={(event: ReactDragEvent) => beginRowDrag(event, { id: hideId, name })}
        onDragEnd={finishDrag}
        onDragOver={(event: ReactDragEvent) => allowRowDrop(event, hideId)}
        onDrop={(event: ReactDragEvent) => dropReorder(event, hideId)}
        {...teamMenu}
        {...railRowSelection(hideId, {
          onClick: (event: ReactMouseEvent<HTMLElement>) => {
          event.preventDefault()
          const def = defaultSessionForTeam(team)
          if (def) {
            navigate(def.href)
            onClose?.()
          } else {
            openGroupPicker(name, sessions)
          }
        },
          onKeyDown: teamMenu.onKeyDown,
        })}
      >
        <span className="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center">
          {railRowSelectedCheck(hideId)}
          {renderTeamAvatar({
            name,
            face: chatFace,
            remainder: teamRemainder,
            declared,
            teamId: team.id,
            recencyFaces: teamRecencyFaces,
            declaredFaces,
            collapsed: isAvatarOnly,
            groupChat: true,
          })}
        </span>
        <span className="os-agent-row__label-col min-w-0 flex-1">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="os-rail-name-line text-sm font-semibold leading-5">
              <span className="os-rail-row-name" title={name} data-testid="rail-agent-name">{name}</span>
              <RailRowSlot
                isMac={isMac}
                unread={unread}
                timestampLabel={teamTimestampLabel}
              />
            </span>
          </span>
          {/* The relation sits on the row's SECOND line, and that is a measured
              decision rather than a tidier one. `measure-rail-group-relation.mjs`
              puts the words in the name line's slot -- the rail's designated
              badge slot -- and the name collapses to 45px at the 204px tier,
              because the slot is `shrink-0` and the name is `flex: 1 1 0%`. The
              name is the row's primary label and #1309 fought for its floor once
              already; the last-message preview is what should yield. Both lines
              truncate, so a caption too wide for the tier degrades exactly the way
              the name beside it does, and the row keeps `data-relation` at every
              width either way. */}
          <span className="mt-0.5 flex min-w-0 items-center justify-between gap-1.5 text-xs text-base-content/45">
            {relationCaption}
            <span
              className={`block truncate min-w-0 flex-1${teamNeedsApproval ? ' os-rail-attention' : ''}${
                !teamNeedsApproval && teamPreviewClass === 'error' ? ' os-rail-error-preview' : ''
              }`}
              data-preview={!teamNeedsApproval && teamPreviewClass === 'error' ? 'error' : undefined}
              data-testid={teamNeedsApproval ? 'rail-needs-approval' : undefined}
            >
              {teamNeedsApproval ? NEEDS_APPROVAL_LABEL : teamSnippet || team.description}
            </span>
          </span>
        </span>
      </Link>
    )
  }

  const renderRemoteRow = (remote: RemoteEntry, hidden: boolean) => {
    // A remote seat's name does not flow through agentLabel, so it is decorated
    // here — the same `⚠ broken` marker, from the same health store, and it
    // clears itself when the seat recovers.
    const name = seatDisplayName(remote.title, { kind: 'remote', seatId: remote.id })
    const hideId = remoteHideId(remote.id)
    const active = Boolean(activeRail) && (activeRail === hideId || remote.profileIds?.some(id=>remoteHideId(id)===activeRail))
    const dragging = draggingId === hideId
    const sessions = sessionsForRemote(remote)
    const rawFaces = stackFacesForRemote(remote)
    const remoteTargetId = defaultSessionForRemote(remote)?.memberId ?? ''
    const marked = markStackWorking(
      rawFaces,
      (id: string) =>
        isSeatWorking(id) ||
        (isSeatWorking(hideId) && rawFaces.length <= 1),
    )
    const remoteWorkerBusy = Boolean(
      marked.anyWorking ||
      isSeatWorking(hideId),
    )
    // A remote has no CoS concept, so its chat face is the default talk-to
    // member — first, in the ordering the working-aware stack already produced.
    // The remainder comes from the member total, never from the capped list.
    const chatFace = teamChatFaceStack(
      teamSidepaneStack(marked.faces, remoteWorkerBusy).faces,
      remoteTargetId,
    ).face
    // sessionsForRemote fabricates a member for empty remotes, so the face is
    // rarely null — the row's own face decision is the same one every seat
    // makes, and an uploaded face always wins.
    const totalMembers = remote.agents ? remote.agents.length : rawFaces.length
    const singleMember = totalMembers === 1
    const remoteRemainder = totalMembers <= 1 ? 0 : totalMembers - 1
    const remoteNeedsApproval =
      approvalWaitIds.has(hideId) ||
      peekApprovalWait(hideId) ||
      Boolean(
        chatFace &&
          (approvalWaitIds.has(chatFace.id) || peekApprovalWait(chatFace.id)),
      )
    const { snippet: remoteSnippet, timestamp: remoteTime, previewClass: remotePreviewClass } = getScopedRowLastMessage(hideId, remote)
    const remoteTimestampLabel = formatRailTimestamp(remoteTime)
    const unread = unreadIds.includes(hideId)
    // The row's own remote is the health subject here, and it knows its instance
    // id — so this stays instance-scoped and a healthy seat never inherits a
    // sibling's outage.
    const remoteRowOffline = Boolean(isRemoteOffline?.(remote.id))
    // No `Remote` badge. Remote is a seat kind (transport), not a role, so the
    // pill was claiming role status. The kind stays on the row itself —
    // `data-kind="remote"`, `os-agent-row--remote`, and the `(remote)` aria
    // label all remain. The right slot now falls through to the timestamp.
    const routeProfile=remote.routeProfileId || remote.id
    const connectionHref=`/chat?remote=${encodeURIComponent(routeProfile)}${remote.profileIds ? "&seatView=browse&hermesConnection=1" : ""}`
    const remoteMenu = rowMenuHandlers(hideId, name, hidden, 'remote', sessions, remote.id)
    return (
      <Link
        to={connectionHref}
        title={name}
        className={`os-remote-item os-agent-row group/row os-agent-row--remote ${
          active ? 'os-agent-row--active' : ''
        } ${dragging ? 'os-agent-row--dragging' : ''} ${
          remoteWorkerBusy ? 'os-agent-row--working-stack' : ''
        }`}
        aria-current={active ? 'page' : undefined}
        aria-label={`${name} (remote)`}
        data-agent-id={hideId}
        data-kind="remote"
        data-remote-id={remote.id}
        data-stack-count={String(singleMember ? 1 : chatFace ? 1 : 0)}
        data-remainder={String(remoteRemainder)}
        draggable={!hidden}
        onDragStart={(event: ReactDragEvent) => beginRowDrag(event, { id: hideId, name })}
        onDragEnd={finishDrag}
        onDragOver={(event: ReactDragEvent) => {
          const fromId = peekRailDrag() || parseAgentDragPayload(event.dataTransfer)?.id
          if (isPinnedId(fromId)) {
            allowRowDrop(event, hideId)
            return
          }
          try {
            event.dataTransfer.dropEffect = 'none'
          } catch {
            /* synthetic events may omit dataTransfer */
          }
        }}
        onDrop={dropOnSelf}
        {...remoteMenu}
        {...railRowSelection(hideId, {
          onClick: (event: ReactMouseEvent<HTMLElement>) => {
          event.preventDefault()
          // #748: rail rows are launch surfaces — every row navigates
          // immediately, session-capable remotes included. The default is the
          // most recent session when one exists; otherwise the remote chat.
          // Session *switching* stays in the chat header, not the rail.
          const def = defaultSessionForRemote(remote)
          navigate(remote.profileIds ? connectionHref : def?.href || connectionHref)
          onClose?.()
        },
          onKeyDown: remoteMenu.onKeyDown,
        })}
      >
        <span className="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center">
          {railRowSelectedCheck(hideId)}
          <SeatSignal seat={{ kind: 'remote', seatId: remote.id }} failed={remoteRowOffline} />
          {renderTeamAvatar({
            name,
            face: chatFace,
            remainder: remoteRemainder,
            teamId: remote.id,
            remoteSeat: true,
            busy: remoteWorkerBusy,
          })}
        </span>
        <span className="os-agent-row__label-col min-w-0 flex-1">
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="os-rail-name-line text-sm font-semibold leading-5">
              <span className="os-rail-row-name" title={name} data-testid="rail-agent-name">{name}</span>
              <RailRowSlot
                isMac={isMac}
                unread={unread}
                timestampLabel={remoteTimestampLabel}
              />
            </span>
          </span>
          <span className="mt-0.5 flex min-w-0 items-center justify-between gap-1.5 text-xs text-base-content/45">
            <span
              className={`block truncate min-w-0 flex-1${remoteNeedsApproval ? ' os-rail-attention' : ''}${
                !(active && activeSessionId) && !remoteNeedsApproval && remotePreviewClass === 'error' ? ' os-rail-error-preview' : ''
              }`}
              data-preview={!(active && activeSessionId) && !remoteNeedsApproval && remotePreviewClass === 'error' ? 'error' : undefined}
              data-testid={remoteNeedsApproval ? 'rail-needs-approval' : undefined}
            >
              {remoteNeedsApproval
                ? NEEDS_APPROVAL_LABEL
                : active && activeSessionId ? props.sessionSubtitle
                : remoteRailDetail(remote, remoteSnippet) || remoteQuietSubtitle(remote)}
            </span>
          </span>
        </span>
      </Link>
    )
  }

  const renderTeamRow = (
    team: TeamRoster,
    nested = false,
    seen: string[] = [],
    railIndex?: number,
  ) => {
    const hidden = resolvedHiddenIds.includes(teamHideId(team.id))
    if (hidden && !nested) return null
    const childSlots = team.members.filter((member) => {
      if (member.kind !== 'team') return false
      const child = rosterById.get(member.team_id || member.id)
      return !child || !showRoster || showRoster(child)
    })
    return (
      <li
        key={`team-${team.id}`}
        data-rail-id={nested ? undefined : teamHideId(team.id)}
        data-rail-index={nested ? undefined : railIndex}
      >
        {hidden ? null : renderTeamLink(team, false, nested)}
        {childSlots.length > 0 && !seen.includes(team.id) ? (
          <ul className="os-agent-team-nest">
            {childSlots.map((m) => {
              const child = rosterById.get(m.team_id || m.id)
              if (child) return renderTeamRow(child, true, seen.concat(team.id))
              return (
                <li key={`team-slot-${m.id}`}>
                  <span className="os-agent-row os-agent-row--team os-agent-row--nested">
                    <span className="os-agent-row__avatar-slot relative inline-flex shrink-0 items-center justify-center">
                      <Users className="os-agent-team-icon h-4 w-4 shrink-0" aria-hidden="true" />
                    </span>
                    <span className="os-agent-row__label-col min-w-0 flex-1">
                      <span className="flex min-w-0 items-center justify-between gap-1.5">
                        <span className="block truncate text-sm font-semibold leading-5">
                          {m.team_id || m.id}
                        </span>
                        <span className="flex items-center gap-1 shrink-0">
                          <span
                            className="os-agent-role-badge shrink-0"
                            data-kind="team"
                            data-definition-id={m.team_id || m.id}
                            role="button"
                            tabIndex={0}
                            aria-label={`Open ${m.team_id || m.id} team settings`}
                            style={{
                              fontSize: '0.55rem',
                              padding: '0 0.25rem',
                              lineHeight: '1.2',
                              height: '0.9rem',
                              boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
                              whiteSpace: 'nowrap',
                            }}
                            onClick={(event) => {
                              event.preventDefault()
                              event.stopPropagation()
                              const teamId = m.team_id || m.id
                              openDefinition('team', teamId, { teamId })
                            }}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                event.stopPropagation()
                                const teamId = m.team_id || m.id
                                openDefinition('team', teamId, { teamId })
                              }
                            }}
                          >
                            Team
                          </span>
                        </span>
                      </span>
                    </span>
                  </span>
                </li>
              )
            })}
          </ul>
        ) : null}
      </li>
    )
  }

  return { renderAgentRow, renderRemoteRow, renderTeamRow }
}
