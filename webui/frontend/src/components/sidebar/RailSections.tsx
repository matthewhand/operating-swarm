/**
 * #856 slice H — the chat bottom dock, moved verbatim from ChatPage.tsx.
 *
 * Renders the pinned-agents grid and the collapsible section list with
 * their drag/drop plumbing. AgentSidebar owns all state and passes it down
 * as one props object.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pass-through props during extraction

import type { RailSectionsState } from '../../lib/railSections'
import { herdrChatHref } from '../../lib/railHotkeys' // #1088: herdr pins chat like every kind
import { useEffect, useId, useState, type DragEvent as ReactDragEvent, type FocusEvent as ReactFocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronsDown, ChevronsUp } from 'lucide-react'
import GroupAvatar, { GROUP_AVATAR_MAX_FACES } from '../GroupAvatar'
import { getTurnSnapshot, isAgentTurnActive, type TurnSnapshot } from '../../lib/agentTurns'
// #1692: one avatar-URL precedence for every seat surface.
import { seatAvatarSrc } from '../../lib/seatAvatar'
// #1876: the kind-scoped remote-health read, imported from the store itself
// rather than threaded through `props` — it is a module-level singleton, so an
// injected copy could only be a second source of truth. See `rowsRender.tsx`.
import { isRemoteKindOffline } from '../../lib/remoteHealth'
// Where the pinned grid is mounted, per tier. Declared in the module that owns
// tiered rail preferences so the breakpoint is the app's canonical one and not a
// width literal invented here; see DEFAULT_RAIL_PINNED_PLACEMENT for why mobile
// puts the pins INSIDE the list's scroller and the other tiers do not.
import {
  DEFAULT_RAIL_PINNED_PLACEMENT,
  useResponsivePref,
} from '../../lib/responsivePrefs'

export interface RailSectionsProps {
  [key: string]: any
}

export const RailSections = function RailSections(props: RailSectionsProps) {
    const { AgentAvatar, Link, NEEDS_APPROVAL_LABEL, RailSectionEmpty, RailSectionHeader, UNASSIGNED_SECTION_ID, activeCliRail, activeRail, agentChatHref, agentLabel, agentRole, agentTurns, agents, allowListUnfavourite, allowRowDrop, allowSectionDrop, approvalWaitIds, beginRowDrag, canScroll, canScrollDown, canScrollUp, cancelSectionRename, cliRunningIds, commitSectionRename, defaultSessionForTeam, draggingId, dropActive, dropOnSection, dropPin, dropPinReorder, dropTargetId, dropUnfavourite, editingSectionId, editingSectionName, finishDrag, isAvatarOnly, isHerdrAgent, isPinnedId, isRemoteOffline, isUnassignedSection, listDropActive, loadFailed, loadingList, markStackWorking, navScrollRef, navigate, openDefinition, openPaneMenuAt, openSectionMenuAt, orderedRows, peekApprovalWait, peekCliRunning, pickOrClose, railPinKeyboardReorder, renderAgentRow, renderRemoteRow, renderTeamRow, resolveMenuKind, resolvedHiddenIds, roleBadgeLabel, roleCssClass, rowMenuHandlers, sectionBlocks, sectionDropId, setDropActive, setEditingSectionName, setListDropActive, setSectionState, setSubagentsCollapsed, setCliCollapsed, setRemoteCollapsed, setApiCollapsed, setOsCollapsed, stackFacesForTeam, teamChatFaceStack, teamHideId, teamSidepaneStack, teams, toggleSectionCollapsed, toggleSectionInternalOnly, unreadIds, updateCanScroll, visibleCount, visiblePins } = props as any
    const hasTeamOrRemoteScope = Boolean(
      activeRail &&
        (activeRail.startsWith('team:') ||
          activeRail.startsWith('remote:') ||
          activeRail.startsWith('herdr:')),
    )
    const effectiveCliRail = hasTeamOrRemoteScope ? '' : activeCliRail || ''
    const pinTooltipId = useId()
    const [pinTooltip, setPinTooltip] = useState<{
      id: string
      label: string
      top: number
      left: number
      placement: 'top' | 'bottom'
      align: 'start' | 'center' | 'end'
    } | null>(null)
    const hidePinTooltip = (id?: string) => {
      setPinTooltip((prev) => {
        if (!prev) return null
        if (id && prev.id !== id) return prev
        return null
      })
    }
    const showPinTooltip = (id: string, label: string, el: HTMLElement) => {
      if (draggingId || !label) return
      const rect = el.getBoundingClientRect()
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
      const hasBox = rect.width > 0 || rect.height > 0
      const centerX = hasBox ? rect.left + rect.width / 2 : 16
      let align: 'start' | 'center' | 'end' = 'center'
      let left = Math.max(12, Math.min(vw - 12, centerX))
      if (!hasBox || centerX < 144) {
        align = 'start'
        left = hasBox ? Math.max(8, rect.left) : 16
      } else if (centerX > vw - 144) {
        align = 'end'
        left = Math.min(vw - 8, rect.right)
      }
      const placeBelow = !hasBox || (rect.top > 0 && rect.top < 40)
      const top = placeBelow
        ? (hasBox ? rect.bottom + 6 : 8)
        : Math.max(8, rect.top - 6)
      setPinTooltip({
        id,
        label,
        top,
        left,
        placement: placeBelow ? 'bottom' : 'top',
        align,
      })
    }
    useEffect(() => {
      if (draggingId) setPinTooltip(null)
    }, [draggingId])
    useEffect(() => {
      if (!pinTooltip) return
      if (!visiblePins.some((p: any) => p.id === pinTooltip.id)) {
        setPinTooltip(null)
        return
      }
      const dismiss = () => setPinTooltip(null)
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') setPinTooltip(null)
      }
      window.addEventListener('keydown', onKeyDown)
      window.addEventListener('scroll', dismiss, true)
      window.addEventListener('resize', dismiss)
      return () => {
        window.removeEventListener('keydown', onKeyDown)
        window.removeEventListener('scroll', dismiss, true)
        window.removeEventListener('resize', dismiss)
      }
    }, [pinTooltip, visiblePins])
    // #1244: same cross-seat live-registry contract as rowsRender — merge the
    // global registry with the parent snapshot so motion survives remounts.
    const workingSnapshot: TurnSnapshot = agentTurns
      ? { ...getTurnSnapshot(), ...agentTurns }
      : getTurnSnapshot()
    const isSeatWorking = (id: string) =>
      Boolean(isAgentTurnActive(id, workingSnapshot) || cliRunningIds.has(id) || peekCliRunning(id))
    // Mobile rail overflow: ONE agent list, one scroller. On the mobile tier
    // the pinned grid is the scroller's first child instead of a sibling above
    // it, so pins and rows travel together and the last unpinned row stays
    // reachable once the pins are taller than the drawer. Every other tier
    // keeps the sibling, because there the rail has the height for a pinned
    // cluster that does not scroll.
    //
    // It is a placement decision, not a second render: the same element is
    // mounted in exactly one of the two positions, so there is no duplicate
    // grid, no duplicated `aria-label="Pinned agents"` landmark, and nothing to
    // keep in step.
    const pinnedPlacement = useResponsivePref(DEFAULT_RAIL_PINNED_PLACEMENT)
    const pinsInScroller = pinnedPlacement === 'scroller'

    /* ONE pinned grid, mounted in exactly one of the two positions below. It is
       a single element rather than two renderings so there is never a second
       copy of the grid in the tree: two copies would mean two
       `aria-label="Pinned agents"` landmarks, two drag payloads with the same
       id, and a pair of grids whose pin count could disagree. */
    const pinnedGrid = (
        <div
          className={`os-fav-grid ${dropActive ? 'os-fav-grid--active' : ''} ${
            visiblePins.length === 0 &&
            !dropActive &&
            !(draggingId && !isPinnedId(draggingId))
              ? 'os-fav-grid--bare'
              : ''
          } ${visiblePins.length === 0 ? 'os-fav-grid--empty' : ''}`}
            aria-label="Pinned agents"
            data-fav-layout="2-up"
            data-testid="agent-fav-grid"
            data-fav-empty={visiblePins.length === 0 ? 'true' : 'false'}
            onDragOver={(event) => {
              event.preventDefault()
              try {
                event.dataTransfer.dropEffect = 'move'
              } catch {
                /* synthetic events may omit dataTransfer */
              }
              setDropActive(true)
            }}
            onDragLeave={() => setDropActive(false)}
            onDrop={dropPin}
          >
            {visiblePins.length === 0 ? (
              <div
                className="os-fav-grid__hint"
                data-testid="fav-empty-hint"
              >
                {dropActive || (draggingId && !isPinnedId(draggingId)) ? 'drop' : '+'}
              </div>
            ) : null}
          {visiblePins.map((pin: any) => {
            const live = agents.find((agent: any) => agent.id === pin.id)
            const pinTeam = pin.id.startsWith('team:')
              ? teams.find((item: any) => teamHideId(item.id) === pin.id || item.id === pin.id.slice(5))
              : undefined
            const pinName = live ? agentLabel(live) : pinTeam?.name || pin.name || pin.id
            const role = live ? agentRole(live) : 'default'
            const badge = live ? roleBadgeLabel(role) : ''
            const pinActive = Boolean(
              (effectiveCliRail && effectiveCliRail === pin.id) ||
                (activeRail &&
                  !effectiveCliRail &&
                  (activeRail === pin.id ||
                    pin.profileIds?.some((id: string) => 'remote:' + id === activeRail))),
            )
            const pinUnread = unreadIds.includes(pin.id)
            const pinTeamPlan = pinTeam
              ? (() => {
                  const rawFaces = stackFacesForTeam(pinTeam)
                  const marked = markStackWorking(
                    rawFaces,
                    (id: string) => isSeatWorking(id),
                  )
                  const busy = Boolean(
                    marked.anyWorking ||
                      isSeatWorking(pin.id),
                  )
                  // The shared group avatar keeps at most three real faces.
                  // Keep the uncapped list so its remainder never under-reports.
                  const memberTotal = marked.faces.length
                  const face = teamChatFaceStack(
                    teamSidepaneStack(marked.faces, busy).faces,
                    defaultSessionForTeam(pinTeam)?.memberId ?? '',
                  ).face
                  return {
                    ...marked,
                    anyWorking: busy,
                    remainder: Math.max(0, memberTotal - GROUP_AVATAR_MAX_FACES),
                    face,
                  }
                })()
              : null
            const pinWorkerBusy = Boolean(
              pinTeamPlan?.anyWorking ||
                isSeatWorking(pin.id),
            )
            const pinNeedsApproval = Boolean(
              approvalWaitIds.has(pin.id) ||
                peekApprovalWait(pin.id) ||
                Boolean(
                  pinTeamPlan?.face &&
                    (approvalWaitIds.has(pinTeamPlan.face.id) ||
                      peekApprovalWait(pinTeamPlan.face.id)),
                ),
            )
            const pinClass = `os-fav-tile group/tile ${
              draggingId === pin.id ? 'os-fav-tile--dragging' : ''
            } ${dropTargetId === pin.id ? 'os-fav-tile--drop' : ''} ${
              pinActive ? 'os-fav-tile--active' : ''
            } ${pinWorkerBusy ? 'os-fav-tile--working-stack' : ''}`
            // #1196: pinned remote seats (and remote-harness agent pins) carry
            // the offline dot their rail row shows — pins cannot hide an outage.
            //
            // #1876: a `remote:<id>` pin knows its INSTANCE, and reads
            // instance-scoped. An agent pin only knows the harness KIND, so it
            // reads the kind aggregate — asking the instance-keyed store with a
            // kind landed on whichever instance shared that string, which is how
            // a down `trueforge-2` was reported through a healthy `trueforge`.
            const pinOffline = Boolean(
              (pin.id.startsWith('remote:') && isRemoteOffline?.(pin.id.slice(7))) ||
                (live?.kind && isRemoteKindOffline(live.kind)),
            )
            const pinFace = (
              <>
                {pinOffline && (
                  <span
                    className="absolute top-1.5 left-1.5 h-1.5 w-1.5 rounded-full bg-error ring-1 ring-base-100 z-10"
                    data-testid="pin-remote-offline-dot"
                    aria-label="Remote offline"
                  />
                )}
                {pinNeedsApproval ? (
                  <span
                    className="os-fav-tile__attention"
                    data-testid="pin-needs-approval"
                  >
                    {NEEDS_APPROVAL_LABEL}
                  </span>
                ) : null}
                {pinUnread && (
                  <span
                    className="os-rail-unread-dot absolute top-1.5 right-1.5 h-2 w-2 rounded-full bg-sky-500 z-10 group-hover/tile:hidden"
                    aria-label="Unread"
                    data-testid="rail-unread-dot"
                  />
                )}
                {/* A pinned channel uses the same capped composite as the
                    channel row; an ordinary pinned bot keeps its single face. */}
                <span
                  className="os-fav-tile__face relative inline-flex shrink-0 items-center justify-center"
                  data-testid="pin-team-face"
                  data-remainder={String(pinTeamPlan?.remainder ?? 0)}
                  data-active-worker-id={pinTeamPlan?.face?.agentId || pinTeamPlan?.face?.id || undefined}
                >
                  {pinTeam ? (
                    <>
                      {pinTeamPlan?.faces.length ? (
                        <GroupAvatar members={pinTeamPlan.faces} size={isAvatarOnly ? 'sm' : 'lg'} className="os-fav-tile__avatar" />
                      ) : (
                        <span className={`os-team-mark os-agent-team-icon flex ${isAvatarOnly ? 'h-8 w-8' : 'h-12 w-12'} items-center justify-center rounded-full bg-base-300 text-base-content/80`} aria-hidden="true">#</span>
                      )}
                      {pinTeamPlan?.faces.length ? <span className="os-team-face__channel-hash" aria-hidden="true">#</span> : null}
                    </>
                  ) : (
                    <AgentAvatar
                      src={seatAvatarSrc(live)}
                      agentId={pin.id}
                      role={role}
                      alt={pinName}
                      size="lg"
                      className="os-fav-tile__avatar"
                      status={pinWorkerBusy ? 'working' : 'idle'}
                      active={pinWorkerBusy}
                    />
                  )}
                </span>
                {/* #1898: the label is cut to one line plus an ellipsis,
                    so the full name has to stay reachable from the text itself
                    — the tile's `title` only fires over the whole tile, and
                    hovering the cut characters is where the operator looks. */}
                <span className="os-fav-tile__name" title={pinName}>
                  {pinName}
                </span>
                {/* The role follows the name, in the tile's own normal flow.
                    #579 anchored the badge in the tile's top-LEFT corner and
                    #691 kept it there, absolutely positioned so it cost the
                    grid no vertical space; the approval band then had to push
                    it down (#579's `top: 1.1rem` offset) and the ⌥N hint and the
                    badge were two occupants of one corner. A role is metadata
                    ABOUT the seat, so it reads under the face and the name, and
                    the tile — whose height is a `min-height` FLOOR (see
                    `.os-fav-tile`) — grows to fit it instead of overlapping
                    them. Width stays on the canonical fixed track, because
                    `FAV_TILE_TRACK_PX` and the rail detents derive from it.
                    `title` keeps the whole label reachable when a long custom
                    role wraps, and the accessible name still names the
                    ACTION ("Open <role> settings"), which is what the operator
                    activates. Role-free pins render nothing at all: no empty
                    row, no focus target. */}
                {badge ? (
                  <span
                    className={`os-fav-tile__badge os-agent-role-badge ${roleCssClass(role)}`}
                    data-role={role}
                    data-definition-id={pin.id}
                    title={badge}
                    role="button"
                    tabIndex={0}
                    aria-label={`Open ${role} settings`}
                    onClick={(event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      openDefinition('role', pin.id, { blueprintId: pin.id })
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        event.stopPropagation()
                        openDefinition('role', pin.id, { blueprintId: pin.id })
                      }
                    }}
                  >
                    {badge}
                  </span>
                ) : null}
              </>
            )
            const pinKind = resolveMenuKind(pin.id)
            const pinEntityId = pin.id.replace(/^(team|remote):/, '')
            const pinMenuHandlers = rowMenuHandlers(
              pin.id,
              pinName,
              resolvedHiddenIds.includes(pin.id),
              pinKind,
              undefined,
              pinEntityId,
            )
            const pinHref=pin.routeProfileId ? '/chat?remote='+encodeURIComponent(pin.routeProfileId)+'&seatView=browse&hermesConnection=1' : agentChatHref(pin.id)
            const pinHandlers = {
              draggable: true as const,
              onDragStart: (event: ReactDragEvent) => {
                hidePinTooltip()
                beginRowDrag(event, pin)
              },
              onDragEnd: finishDrag,
              onDragOver: (event: ReactDragEvent) => allowRowDrop(event, pin.id),
              onDrop: (event: ReactDragEvent) => dropPinReorder(event, pin.id),
              onClick: (event: ReactMouseEvent<HTMLElement>) => {
                hidePinTooltip()
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) {
                  pickOrClose?.()
                  event.currentTarget.blur()
                  return
                }
                event.preventDefault()
                navigate(pinHref)
                pickOrClose?.()
                event.currentTarget.blur()
              },
              onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => {
                showPinTooltip(pin.id, pinName, event.currentTarget)
              },
              onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => {
                hidePinTooltip(pin.id)
                event.currentTarget.blur()
              },
              onFocus: (event: ReactFocusEvent<HTMLElement>) => {
                if (event.target === event.currentTarget) {
                  showPinTooltip(pin.id, pinName, event.currentTarget)
                }
              },
              onBlur: (event: ReactFocusEvent<HTMLElement>) => {
                if (event.target === event.currentTarget || !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                  hidePinTooltip(pin.id)
                }
              },
              ...pinMenuHandlers,
              /* #1740 — the pin grid is a reorder scope of its own, so a
               * focused tile claims Alt+Arrow itself. It sits on the tile's
               * OWN keydown (not the window's) and `preventDefault`s, which is
               * the same handshake the section rows use: the window-level
               * #1088 navigation handler stands down on `defaultPrevented`, so
               * one keypress cannot both reorder and page away.
               *
               * Claimed AFTER the menu handler and composed with it rather than
               * overwriting it, so Shift+F10 / Menu-key still opens the pin's
               * context menu: `railPinKeyboardReorder` returns false for
               * anything that is not Alt + a bare arrow, and every other key
               * falls straight through to the menu opener. */
              onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => {
                if (event.key === 'Escape' && pinTooltip?.id === pin.id) {
                  hidePinTooltip(pin.id)
                }
                if (railPinKeyboardReorder?.(pin.id, event)) {
                  event.preventDefault()
                  event.stopPropagation()
                  return
                }
                pinMenuHandlers.onKeyDown?.(event)
              },
            }
            if (isHerdrAgent(pin)) {
              // #543/#1088: herdr pins chat like every other kind — the
              // session IS the conversation target, not the members page.
              return (
                <a
                  key={pin.id}
                  href={herdrChatHref(pin.id)}
                  className={pinClass}
                  title={pinName}
                  aria-label={pinName}
                  aria-current={pinActive ? 'page' : undefined}
                  aria-describedby={pinTooltip?.id === pin.id ? pinTooltipId : undefined}
                  data-agent-id={pin.id}
                  {...pinHandlers}
                >
                  {pinFace}
                </a>
              )
            }
            return (
              <Link
                key={pin.id}
                to={pinHref}
                className={pinClass}
                title={pinName}
                aria-label={pinName}
                aria-current={pinActive ? 'page' : undefined}
                aria-describedby={pinTooltip?.id === pin.id ? pinTooltipId : undefined}
                data-agent-id={pin.id}
                {...pinHandlers}
              >
                {pinFace}
              </Link>
            )
          })}
    </div>
    )

  return (
    <>
        {pinsInScroller ? null : pinnedGrid}


        <div className="os-rail-body relative min-h-0 flex-1 flex flex-col">
          <nav
            ref={navScrollRef}
            onScroll={updateCanScroll}
            className={`os-rail-scroller min-h-0 flex-1 overflow-y-auto px-2 ${
              /* #729: the 4rem bottom pad exists to clear the drag ghost; it
                 is dead space when idle — active rows get the height back. */
              draggingId ? 'pb-16' : 'pb-4'
            }`}
            data-testid="rail-agent-scroller"
            data-pinned-in-scroller={pinsInScroller ? 'true' : 'false'}
            aria-label="Agent list"
            onContextMenu={(event) => {
              const target = event.target as HTMLElement
              if (target.closest('[data-rail-id], .os-rail-section, .os-pin')) return
              event.preventDefault()
              openPaneMenuAt(event.clientX, event.clientY)
            }}
          >
            {/* Mobile rail overflow: on the tier whose declared placement is
                `scroller`, the pinned grid is this container's FIRST child — the
                same "pinned section first" order the desktop pane already reads
                in, but inside the one scroll container instead of above it.
                Nothing above the grid here is a sibling of it any more, so the
                drawer cannot hand the whole list's height to the pins. */}
            {pinsInScroller ? pinnedGrid : null}
            {/* #685: a disabled provider kind is COMPLETELY absent — no notice,
                no badge, no "enable in Settings" copy anywhere outside Settings.
                The old #594 rail notice advertised the withheld surfaces and was
                exactly the informative noise this ticket bans. Product modes are
                still discoverable where they belong: Settings → Rail. */}
            <div
              className={`os-agent-list ${listDropActive ? 'os-agent-list--unfav' : ''} ${
                /* #729: the 3rem floor is a drop affordance, not an idle
                   requirement — reserve it only while a drag can use it. */
                draggingId ? 'os-agent-list--dragging' : ''
              }`}
              data-testid="agent-list-drop"
              data-unfavourite-target="true"
              onDragOver={allowListUnfavourite}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                  setListDropActive(false)
                }
              }}
              onDrop={dropUnfavourite}
            >
              {loadingList ? (
                <p className="px-2 py-3 text-sm text-base-content/45">Loading agents…</p>
              ) : loadFailed ? (
                <p className="px-2 py-3 text-sm text-base-content/45">Could not load agents.</p>
              ) : visibleCount === 0 ? (
                <p className="px-2 py-3 text-sm text-base-content/45">
                  {isPinnedId(draggingId) ? 'drop here to unfavourite' : 'No agents yet.'}
                </p>
              ) : (
                <ul className="os-rail-sections space-y-1">
                  {sectionBlocks.map((block: any) => {
                    // #688: an emptied Unassigned section is not a permanent
                    // empty block. It hides until it has rows again — or until
                    // a drag starts, when it reappears as a drop target (its
                    // drop handler below is live the whole time). "Move to →
                    // Unassigned" in the context menu works either way.
                    if (
                      isUnassignedSection(block.id) &&
                      block.rows.length === 0 &&
                      !draggingId
                    ) {
                      return null
                    }
                    // Avatar-only width has no header to stand in for a
                    // collapsed block, so the whole <li> is omitted: header,
                    // members, divider and the list's spacing are one node.
                    // `sectionBlocks` itself is unchanged — Move-to, membership,
                    // Alt+Arrow and reveal still read the full collection.
                    if (isAvatarOnly && block.collapsed) {
                      return null
                    }
                    const showMembers = isAvatarOnly || !block.collapsed
                    return (
                      <li
                        key={block.id}
                        className={`os-rail-section ${
                          isAvatarOnly && block.rows.length > 0 ? 'os-rail-section--grouped' : ''
                        } ${
                          sectionDropId === block.id ? 'os-rail-section--drop' : ''
                        }`}
                        data-testid="rail-section"
                        data-section-id={block.id}
                        data-section-custom={block.custom ? 'true' : 'false'}
                        data-collapsed={block.collapsed ? 'true' : 'false'}
                        data-internal-only={block.internalOnly ? 'true' : 'false'}
                        /* #1250: in avatar-only mode the header (and its name)
                           is gone, so the container carries the section's name
                           as a hover tooltip / accessible label. */
                        title={isAvatarOnly ? block.name : undefined}
                        aria-label={isAvatarOnly ? block.name : undefined}
                        /* #564: the whole section block accepts a drop, not just
                           its header and its empty hint. Without this, a drop
                           on the padding or the gap between rows bubbled to the
                           list container's `dropUnfavourite`, which unpins but
                           never assigns — so a dragged pin landed in
                           Unassigned however carefully you aimed. */
                        onDragOver={(event) => allowSectionDrop(event, block.id)}
                        onDrop={(event) => dropOnSection(event, block.id)}
                      >
                        {isAvatarOnly ? null : (
                          <RailSectionHeader
                            sectionId={block.id}
                            name={block.name}
                            count={block.rows.length}
                            collapsed={block.collapsed}
                            custom={block.custom}
                            internalOnly={Boolean(block.internalOnly)}
                            folder={block.folder}
                            editing={editingSectionId === block.id}
                            editValue={editingSectionId === block.id ? editingSectionName : block.name}
                            dropActive={sectionDropId === block.id}
                            onToggle={() => {
                              if (block.id === 'subagents') {
                                setSubagentsCollapsed((current: RailSectionsState) => !current)
                              } else if (block.id === 'os') {
                                setOsCollapsed((current: RailSectionsState) => !current)
                              } else if (block.id === 'remote') {
                                setRemoteCollapsed((current: RailSectionsState) => !current)
                              } else if (block.id === 'cli') {
                                setCliCollapsed((current: RailSectionsState) => !current)
                              } else if (block.id === 'api') {
                                setApiCollapsed((current: RailSectionsState) => !current)
                              } else {
                                setSectionState((current: RailSectionsState) => toggleSectionCollapsed(current, block.id))
                              }
                            }}
                            onToggleTalkLock={
                              block.custom
                                ? () =>
                                    setSectionState((current: RailSectionsState) =>
                                      toggleSectionInternalOnly(current, block.id),
                                    )
                                : undefined
                            }
                            onContextMenu={
                              block.custom
                                ? ({ clientX, clientY }: ReactMouseEvent<HTMLElement>) =>
                                    openSectionMenuAt(block.id, block.name, clientX, clientY)
                                : undefined
                            }
                            onEditChange={setEditingSectionName}
                            onEditCommit={commitSectionRename}
                            onEditCancel={cancelSectionRename}
                            onDragOver={(event: ReactDragEvent) => allowSectionDrop(event, block.id)}
                            onDrop={(event: ReactDragEvent) => dropOnSection(event, block.id)}
                          />
                        )}
                        {showMembers ? (
                          <ul className="space-y-0.5">
                            {block.rows.length === 0 && !isAvatarOnly ? (
                              <li>
                                <RailSectionEmpty
                                  dropActive={sectionDropId === block.id}
                                  onDragOver={(event: ReactDragEvent) => allowSectionDrop(event, block.id)}
                                  onDrop={(event: ReactDragEvent) => dropOnSection(event, block.id)}
                                  unassigned={block.id === UNASSIGNED_SECTION_ID}
                                />
                              </li>
                            ) : (
                              block.rows.map((row: any) => {
                                // #1088: Alt+1..9 slot badges are gone —
                                // sequential Alt+↑/↓ needs no per-row slot.
                                const index = orderedRows.findIndex((item: any) => item.id === row.id)
                                if (row.kind === 'team') {
                                  return renderTeamRow(row.team, false, [], index)
                                }
                                return (
                                  <li key={row.id} data-rail-id={row.id} data-rail-index={index}>
                                    {row.kind === 'remote'
                                      ? renderRemoteRow(row.remote, false)
                                      : renderAgentRow(row.agent, false)}
                                  </li>
                                )
                              })
                            )}
                          </ul>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </nav>
          <div
            className={`os-rail-scroll-fade pointer-events-none transition-opacity duration-150 ${
              canScroll ? 'opacity-100' : 'opacity-0'
            }`}
            data-testid="rail-scroll-fade"
            data-can-scroll={canScroll ? 'true' : 'false'}
            aria-hidden="true"
          />
          {/* #1247: the avatar-only column hides its scrollbar, so a faint
              directional chevron bookends the list — visible only when there
              is more to scroll that way — and clicking scrolls one tile. */}
          {isAvatarOnly && canScrollUp ? (
            <button
              type="button"
              className="os-rail-scroll-chevron os-rail-scroll-chevron--up"
              data-testid="rail-scroll-chevron-up"
              aria-label="Scroll up agents"
              title="Scroll up agents"
              onClick={() => {
                const el = navScrollRef.current
                if (el && typeof el.scrollBy === 'function') {
                  el.scrollBy({ top: -48, behavior: 'smooth' })
                }
              }}
            >
              <ChevronsUp className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
          {isAvatarOnly && canScrollDown ? (
            <button
              type="button"
              className="os-rail-scroll-chevron os-rail-scroll-chevron--down"
              data-testid="rail-scroll-chevron-down"
              aria-label="Scroll down agents"
              title="Scroll down agents"
              onClick={() => {
                const el = navScrollRef.current
                if (el && typeof el.scrollBy === 'function') {
                  el.scrollBy({ top: 48, behavior: 'smooth' })
                }
              }}
            >
              <ChevronsDown className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        {pinTooltip && typeof document !== 'undefined'
          ? createPortal(
              <div
                id={pinTooltipId}
                role="tooltip"
                data-testid="pin-tile-tooltip"
                data-pin-id={pinTooltip.id}
                data-placement={pinTooltip.placement}
                data-align={pinTooltip.align}
                className={`os-fav-tile-tooltip os-fav-tile-tooltip--${pinTooltip.placement} os-fav-tile-tooltip--align-${pinTooltip.align}`}
                style={{ top: `${pinTooltip.top}px`, left: `${pinTooltip.left}px` }}
              >
                {pinTooltip.label}
              </div>,
              document.body,
            )
          : null}

    </>
  )
}
