import DecisionControls from '../../components/DecisionControls'
import { parseDecisionStatus } from '../../lib/decisionQuestion'
import { replyOrigin } from '../../lib/replyLinks'
/**
 * #856 slice F — the chat message list, moved verbatim from ChatPage.tsx.
 *
 * Renders the scrollable message surface: restore/hydrate states, empty
 * states (demo + support journeys), the summary/message/fan-out row loop
 * with per-row actions, the CLI recovery banner, the inline working
 * indicator, #1374 stacked Running cards for a fan-out's live legs,
 * and the scroll-anchor. ChatPage owns all state and passes it
 * down as one props object.
 *
 * It also mounts at most `renderWindowStart`'s complement: the newest
 * `RENDER_WINDOW_ROWS` rows of whatever the page holds, and no more. That is a
 * bound on the DOM and on nothing else — rows above the window are still in the
 * page's transcript, every mounted row keeps its index in the whole of it, and
 * the "Load earlier messages" control brings the rest back one page at a time
 * with the scroll anchor held.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pass-through props during extraction
import { FollowupSuggestions } from '../../components/SuggestionChips'
import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { groupChatHref } from '../../lib/interBot'
import type { TeamRoster } from '../../lib/teamRosters'
import { rowAttribution, type ChatMessage } from './chatMessages'
import { answerQuestion } from './responseSlots'
// The transcript's face is a seat surface like any other, so it
// reads the four-spelling precedence rather than selectedAgent.avatar_path.
import { relationForRoster } from '../../lib/groupingTaxonomy'
import { seatAvatarSrc } from '../../lib/seatAvatar'
// One seat-name resolver for every kind — api, cli, remote, team.
import { seatNameFromIndex, seatNameIndex } from '../../lib/seatNames'
// #1902: which of this seat's discussions this is, and the marker for it.
import { seatInstancePlan } from '../../lib/seatInstances'
import SeatInstanceBadge from '../../components/SeatInstanceBadge'
import { useSeatChatRows } from './useSeatChatRows'
import SubagentLifecycleLine from '../../components/SubagentLifecycleLine'
import type { TimelineMarker } from '../../lib/chatTimeline'
import {
  interleaveTranscriptRows,
  type TranscriptBoundaryPause,
  type TranscriptMarkerRow,
  type TranscriptSeparatorRow,
  type TranscriptTimeSeparator,
} from '../../lib/chatTimeSeparators'
import { useTranscriptSeparatorPref } from '../../lib/responsivePrefs'
import { parseMessageArtifacts } from '../../lib/messageArtifactsMemo'
import { AvatarQuestionBeacon } from '../../lib/animatedAvatar/attention'
import { AgentQuestionCard, type AgentQuestion } from '../../components/chat/AgentQuestionCard'
import { ExternalTaskReceiptCard } from '../../components/chat/ExternalTaskReceiptCard'
import { BlueprintTip } from '../../components/BlueprintTip'
import DefaultDelegatedActionCard from '../../components/DelegatedActionCard'
import {
  blueprintTipKindFor,
  hydrateBlueprintTipsDismissed,
  isBlueprintTipDismissed,
  persistBlueprintTipDismissed,
  type BlueprintTipKind,
} from '../../lib/blueprintTips'
import { isExperimentalFeatureEnabled } from '../../lib/experimentalFeatures'
import {
  useNotificationMode,
  useStatusNoticeToasts,
  type StatusNotice,
} from './useStatusNoticeToasts'
import MessageReactionPills from '../../components/MessageReactionPills'
import { useUserReactionEmojis } from '../../lib/userReactionEmojis'
import { RunningStopBadge } from '../../components/RunningStopBadge'
import RunningCard from '../../components/RunningCard'
import { cardsForFanOutLegs } from '../../lib/runningCards'
import { useActiveToolForAgent, useForegroundToolsForConversation } from '../../lib/agentTurns'
import {
  interruptControlTitle,
  type InterruptCapability,
} from '../../lib/seatCapabilities'
import {
  THREAD_LOADING_LABEL,
  THREAD_STALE_LABEL,
  threadLoadPhase,
} from './threadLoadState'

export interface ChatMessageListProps {
  [key: string]: any
}

/**
 * #1684: reveal-state key for the standalone "awaiting first token" row.
 * It has no message key of its own, so it gets a sentinel that can never
 * collide with a transcript row key.
 */
const AWAITING_ROW_KEY = '__os-awaiting-row__'

/* #1371: the per-agent Stop (abort/cancel-turn) control is not standing chrome.
   `RunningStopBadge` (components/RunningStopBadge.tsx) owns the reveal: it is
   concealed at rest and only becomes visible while the Running badge — the
   working avatar + spinner that marks the generating agent — is hovered or
   holds keyboard focus. The button stays mounted at all times, so revealing it
   never reflows the row, and it stays reachable by Tab. #1630: the previous
   Tailwind-class duplicate of that contract was dead code once the badge took
   over; the reveal now lives in one place (the badge) plus its `index.css`
   rules, so this module no longer carries a class string of its own. */

export const ChatMessageList = forwardRef<HTMLDivElement, ChatMessageListProps>(
  function ChatMessageList(props, _ref) {
    const {
    AgentAvatar,
    ChatMessageActions,
    ChatMessageBubble,
    ChatNewRule,
    CliSessionRecoveryBanner,
    DemoTourBanner,
    IrcNoticeLine,
    MessageRowActions,
    PrOpenedCard,
    QuestionCard,
    RateLimitStatusLine,
    ReadAloudButton,
    SHOW_MESSAGE_ACTIONS,
    START_CONTEXT_FROM_HERE_LABEL,
    SuggestionChips,
    SummaryBlock,
    SystemPreloadPill,
    TeammateTaskCard,
    teams = [],
    ToolCallPopup,
    activeChatAgentId,
    activeSelectionRef,
    agentIdFromBlueprint,
    agentKind,
    attachToolToThread,
    awaitingAssistant,
    blueprints,
    bubbleTheme,
    cacheRowSelection,
    // #1694: injected like its sibling SummaryBlock (the #856 extraction
    // slice keeps every card component a prop, so ChatPage owns the wiring).
    CarriedSummaryBlock,
    chipsDisabled,
    chooseSuggestion,
    chooseGeneratedSuggestion,
    followupSuggestionReplyKey,
    clearCliSessionHistory,
    cliAgents,
    cliRecoveryConfigTarget,
    composerRef,
    configuredRemotes,
    contextMeta,
    contextStrategy,
    conversationId,
    demoMode,
    displayItems,
    editedAgentLabel,
    editingKey,
    expandedThinkingKeys,
    formatGapLabel,
    formatRateLimitNotice,
    getBubbleTheme,
    handleBubbleContextMenu,
    handleContextToHere,
    handleSaveSummary,
    handleToggleSummaryContext,    hiddenMessageKeys,
    onResendSend,
    hiddenSummaryIds,
    hydrateError,
    hydrateRequiresSignIn,
    isApiAgent,
    isHerdrSeat,
    isStatusRole,
    jumpToPrOpener,
    lastUserTextRef,
    listEndRef,
    messages,
    messagesEditable,
    newBeforeKey,
    nowMs,
    openSettingsSheet,
    parseCreatedAtMs,
    personaForAgentMessage,
    rememberAlwaysAllow,
    remotesListQuery,
    resolveReplyQuote,
    restoreNotice,
    restoreMissingSession,
    retryCliSession,
    saveEditedMessage,
    toggleMessageReaction,
    selectedAgent,

    selectedAgentName,
    selectedBlueprint,
    selectedTeam,
    sendQuestionAnswer,
    sendText,
    decisionStatuses,
    sendDecision,
    dismissDecision,
    reviewTeamSetup,
    sendToolDecision,
    sendDetachTool,
    setEditingKey,
    setHiddenMessageKeys,
    setHiddenSummaryIds,
    setOpenSkillName,
    setRawResponseModalText,
    setReplyTarget,
    replyThreads,
    setThreads,
    settingsTargetForProvider,
    showCliSessionRecovery,
    showSupportJourneyChips,
    showApiStarterPrompts = false,
    apiStarterPrompts = [],
    onInsertStarterPrompt,
    starterPromptNotice = null,
    showGettingStartedFlow,
    gettingStartedFlow,
    gettingStartedChips,
    skillCatalog,
    startFreshCliSession,
    streamingMessage,
    summaryMap,
    supportJourneyChips,
    teamFromUrl,
    teamChatMemberId,
    themeUsesIrcGutter,
    threadKey,
    threadReady,
    toggleThinking,
    voiceBind,
    workingTip,
    interruptCapability,
    interruptRunningTurn,
    fanOutLegs,
    stopFanOutLeg,
    DelegatedActionCard: InjectedDelegatedActionCard,
    onOpenSubagentRun,
  } = props as Record<string, any>

  const DelegatedActionCard = InjectedDelegatedActionCard ?? DefaultDelegatedActionCard
  const { activeEmojis: userReactionEmojis } = useUserReactionEmojis()

  /* #2169 — what the Stop control claims, per seat. The control itself is
     still mounted for every streaming row; only its description is now the
     declared, kind-specific effect (`lib/seatCapabilities.interruptControlTitle`)
     instead of one universal sentence. A seat that *declares* no stop
     (`enabled: false`) is the one case that removes the control — that is a
     backend declaration, not an inference from a kind string. */
  const interruptOffered = (interruptCapability as InterruptCapability | undefined)?.enabled !== false
  const interruptTitle = interruptControlTitle(interruptCapability as InterruptCapability | undefined)

    // newest-first hydration paging. The parent owns the transcript and
    // the fetch; this list only renders the "Load earlier messages" affordance
    // and anchors the scroll position so prepending an older page does not
    // jump the viewport. `scrollBoxRef` is the ChatTranscriptShell scroll
    // container passed down through the shared props bag.
    //
    // The same control is also how a render window is undone. `renderWindowStart`
    // is the absolute index of the oldest row this list may mount; rows before
    // it stay in the parent's transcript and come back a page at a time. Zero
    // means no window, which is every transcript at or under the cap — the
    // overwhelmingly common case, and the one that must render byte-for-byte as
    // it did before the window existed.
    const hasEarlierMessages = props.hasEarlierMessages === true
    const loadingEarlierMessages = props.loadingEarlierMessages === true
    const onLoadEarlierMessages = props.onLoadEarlierMessages as (() => void) | undefined
    const scrollBoxRef = props.scrollBoxRef as { current: HTMLElement | null } | undefined
    const renderWindowStart = Math.max(0, Number(props.renderWindowStart) || 0)

    // Virtual timeline markers — derived from row ts at render time. Day
    // boundaries and same-day session resumes interleave into the display list
    // as virtual marker rows; they never enter the message list, so
    // edit/reaction turn indexing and compact/cull math are untouched.
    //
    // The render window. Only the rows ABOVE it stop being mounted; every row
    // that does render keeps its absolute index in `messages`, because the index
    // maps below are still built from the whole array. That is what makes the
    // window a rendering concern rather than a correctness one: the offset a row
    // reports for "compress to here" and for the "context starts here" marker
    // stays its position in the FULL transcript, so culling decisions — and the
    // messages sent along with them — cover the same turns they covered before
    // the window engaged.
    //
    // Summary spans move with the window. A summary block is anchored on an
    // absolute span while the marker interleave indexes into a window-relative
    // slice, so an unshifted span would look up a day boundary belonging to some
    // other row. A summary that ends above the window is not rendered here at
    // all, because none of the rows it covers are either.
    const windowedItems = useMemo(() => {
      const items = displayItems as any[]
      if (renderWindowStart <= 0) return items
      const out: any[] = []
      let raw = -1
      for (const item of items) {
        if (item.kind === 'summary') {
          const start = Number(item.summary?.span?.start ?? 0)
          const end = Number(item.summary?.span?.end ?? start)
          raw = Math.max(raw, end)
          if (end < renderWindowStart) continue
          out.push({
            ...item,
            summary: {
              ...item.summary,
              span: {
                ...item.summary?.span,
                start: Math.max(start, renderWindowStart) - renderWindowStart,
                end: end - renderWindowStart,
              },
            },
          })
          continue
        }
        raw += 1
        if (raw < renderWindowStart) continue
        out.push(item)
      }
      return out
    }, [displayItems, renderWindowStart])
    const renderedRowCount = windowedItems.length
    /* Day/resume markers AND long-break separators come out of ONE walk over the
       display list, so the two kinds can never both claim the same gap. The walk
       is fed the WINDOW's slice of `messages`, never the whole array: a
       separator above the window would point at a row the reader cannot see,
       and dating the boundary row from something off-screen is the marker bug
       the window already fixed for day labels.

       Index arithmetic is unchanged by either kind of virtual row. The walk
       advances `raw` only on real message items, so every row keeps the index
       it holds in `messages`, and the offset maps below — which is what
       "compress to here", edit and reactions count turns by — are built from
       `messages` and never see a virtual row at all. A separator is chrome:
       not a turn, not selectable, not in `messages`. */
    const separatorPref = useTranscriptSeparatorPref()
    const displayItemsWithMarkers = useMemo(
      () =>
        interleaveTranscriptRows(
          windowedItems,
          (
            renderWindowStart > 0
              ? (messages as any[]).slice(renderWindowStart)
              : (messages as any[])
          ) as Array<{ role: string; ts?: string | null }>,
          separatorPref,
          // Fourth is the walk's `now`, deliberately defaulted: this list has
          // never read a clock of its own, and a day label relative to the wall
          // clock is the existing contract.
          undefined,
          // Fifth is `rowsAbove`. The walk is handed the WINDOW's slice, so its
          // first row is not the conversation's first row when a window is
          // engaged. That count is what tells the day-marker derivation there is
          // real conversation above this block to date it against: with nothing
          // above it, the block opens on a message and a divider above it
          // divides nothing.
          renderWindowStart,
        ),
      [windowedItems, messages, renderWindowStart, separatorPref],
    )
    const earlierAnchorRef = useRef<{ height: number; top: number; rows: number } | null>(null)

    /* #1874 — presentation mode for the mechanical progress chatter, and the
       toast that replaces it.

       `isPlainNotice` is the one predicate shared by the renderer and the toast
       source, so a row cannot be dropped from the transcript without also
       becoming toastable (or the reverse). It answers exactly the third branch
       of the status split: a carried summary or a rate-limit row is transcript
       content and never follows the mode.

       Two lists, deliberately. `mountedNotices` is what is on screen and is the
       only thing a toast may be raised for; `transcriptNoticeKeys` is the whole
       transcript and is what the toast hook SEEDS from, so widening the render
       window backwards stays silent. Seeding from the mounted list instead
       would make "Load earlier messages" fire a toast per historical notice. */
    const noticeMode = useNotificationMode()
    const isPlainNotice = useCallback(
      (row: any): boolean =>
        !!row &&
        typeof row.key === 'string' &&
        row.key !== '' &&
        typeof isStatusRole === 'function' &&
        isStatusRole(row.role) === true &&
        row.kind !== 'provider_switch' && row.kind !== 'transport_error' && row.kind !== 'native_history_readonly' &&
        !row.carriedSummary &&
        !row.handoffTeamId &&
        !row.rateLimit,
      [isStatusRole],
    )
    const mountedNotices = useMemo<StatusNotice[]>(() => {
      const out: StatusNotice[] = []
      for (const item of windowedItems as any[]) {
        if (!item || item.kind === 'summary' || item.kind === 'marker') continue
        const row = item.message ?? item
        if (!isPlainNotice(row)) continue
        out.push({ key: row.key, text: typeof row.text === 'string' ? row.text : '' })
      }
      return out
    }, [windowedItems, isPlainNotice])
    const transcriptNoticeKeys = useMemo<string[]>(
      () => (((messages as any[]) ?? []) as any[]).filter(isPlainNotice).map((row) => row.key),
      [messages, isPlainNotice],
    )
    useStatusNoticeToasts({
      notices: mountedNotices,
      historyKeys: transcriptNoticeKeys,
      // Both halves, because neither identifies a timeline on its own: a seat
      // can have several conversations, and a brand-new conversation can have
      // no id yet while still being a fresh timeline.
      conversationId: `${conversationId ?? ''}::${threadKey ?? ''}`,
      enabled: noticeMode === 'popups',
    })

    const stopLeg = typeof stopFanOutLeg === 'function' ? stopFanOutLeg : undefined

    // #1684 / #1764: tool-in-flight signal for THIS row's agent. Prefer the
    // team member being talked to over the team id — otherwise a direct
    // Codey chat on a team looks up tools under the rig id and never badges.
    const rowAgentId: string | null =
      (typeof teamChatMemberId === 'string' && teamChatMemberId.trim()
        ? teamChatMemberId.trim()
        : null) ||
      (teamFromUrl as string | null) ||
      (typeof agentIdFromBlueprint === 'function'
        ? (agentIdFromBlueprint(selectedBlueprint) as string | null)
        : null) ||
      (activeChatAgentId as string | null) ||
      null
    const seatActiveTool = useActiveToolForAgent(rowAgentId)
    const foregroundTools = useForegroundToolsForConversation(rowAgentId, conversationId)
    const activeTool = conversationId ? foregroundTools[foregroundTools.length - 1] ?? null : seatActiveTool
    const activeToolName = activeTool?.name ?? null
    const detachable = foregroundTools.length === 1 && foregroundTools[0].backgroundable === true
      ? foregroundTools[0] : null

    // Ctrl-B hotkey: move in-flight tool call to background (Issue #2361)
    useEffect(() => {
      const handleKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) {
          if (detachable && typeof sendDetachTool === 'function') {
            e.preventDefault()
            sendDetachTool(detachable.toolId)
          }
        }
      }
      window.addEventListener('keydown', handleKeyDown)
      return () => window.removeEventListener('keydown', handleKeyDown)
    }, [detachable, sendDetachTool])

    // #1764: bottom Running cards are for SIBLINGS only. The seat under chat
    // already has avatar + (when needed) the under-message pill.
    const fanOutCards = useMemo(
      () =>
        cardsForFanOutLegs(Array.isArray(fanOutLegs) ? fanOutLegs : [], {
          excludeSeatIds: [teamChatMemberId, activeChatAgentId, rowAgentId],
        }),
      [fanOutLegs, teamChatMemberId, activeChatAgentId, rowAgentId],
    )

    /* What to call a seat id, for a row's producer/presenter line.
     *
     * #2037: every seat kind resolves, or none of them does. This used to read
     * `blueprints` and `cliAgents` only, which are the `api` and `cli` kinds —
     * so a team member's or a remote seat's producer reached the reader as
     * `a3f1c9e2`. The resolver owns the four rosters and their precedence, and
     * owns the answer for an id no roster knows: itself.
     *
     * Built once, in the same order the PR-opened card resolves an opener
     * against, so two surfaces cannot name one seat two ways. An id no roster
     * knows renders AS ITSELF rather than as anything else: a raw id is ugly and
     * honest, and borrowing the page's seat's name for it would be the
     * substitution this whole feature exists to refuse. */
    /* The remote roster, through the same call the teammate-task card makes.
     *
     * Guarded because this component takes every card as a prop and the bag is
     * only as good as its caller: a `configuredRemotes` that is not callable
     * used to cost nothing at render time (it was only reached inside the
     * teammate branch) and would now crash the whole transcript. Absent remote
     * roster means no remote seat resolves, which is the honest answer rather
     * than a thrown TypeError. */
    const remoteSeatRows = useMemo(
      () =>
        typeof configuredRemotes === 'function'
          ? ((configuredRemotes(remotesListQuery?.data) ?? []) as unknown[])
          : [],
      [configuredRemotes, remotesListQuery?.data],
    )
    const seatNameById = useMemo(
      () =>
        seatNameIndex({
          blueprints,
          cliAgents,
          teamMembers: selectedTeam?.members,
          remotes: remoteSeatRows,
        }),
      [blueprints, cliAgents, selectedTeam?.members, remoteSeatRows],
    )
    const seatName = useMemo(() => seatNameFromIndex(seatNameById), [seatNameById])

    /* The seat a row is ADDRESSED BY — the frame the row is drawn in.
     *
     * #2037 decision, recorded here because it is the one the two speaker fields
     * force and the transcript had never answered: when the producer and the
     * presenter disagree, the face is the PRESENTER's.
     *
     * The producer is frequently a relay rather than a conversation of its own —
     * a seat graph answering as a node nobody addressed, an aggregator writing an
     * aggregate it did not run, a handoff's callee continuing the run. Painting
     * the relay's face would put on the row a seat the operator demonstrably did
     * not address, and it would be an unlabelled claim, because a face has no
     * room for "written by". Both faces is clutter at 24px across a hundred rows,
     * and #1902 owns this slot for the discussion index.
     *
     * The alternative to clutter is the per-turn line, which already exists and
     * says both halves with each labelled. So: the face is the conversation's,
     * the line is the row's, and the slot now says which of the two it is
     * wearing so the next reader does not infer it. */
    const showTranscriptAvatars = Boolean(teamFromUrl && selectedTeam && relationForRoster(selectedTeam) === 'concurrent')
    const groupRoster = (teamId?: string): TeamRoster | undefined => {
      const roster = teamId ? (selectedTeam?.id === teamId ? selectedTeam : teams.find((team: TeamRoster) => team.id === teamId)) : undefined
      return roster && relationForRoster(roster) === 'concurrent' ? roster : undefined
    }
    const presenterSeatId: string =
      (typeof teamChatMemberId === 'string' && teamChatMemberId.trim()) ||
      (teamFromUrl as string | null) ||
      (selectedBlueprint === 'cli_agent' ? activeChatAgentId as string | null : null) ||
      (typeof agentIdFromBlueprint === 'function'
        ? (agentIdFromBlueprint(selectedBlueprint) as string | null)
        : null) ||
      (activeChatAgentId as string | null) ||
      ''

    /* Which of this seat's discussions this is.
     *
     * #1902. `railChatRows.ts` already makes a chat its own rail row, so two
     * discussions with one agent are two rows with the same `agentId` and
     * different `sessionId` — and until now they drew the same face with nothing
     * to tell them apart. The rail's rows are three live lanes' territory
     * (`components/sidebar/*`, `index.css`, `AgentSidebar.tsx`), so this lands
     * on the surface this lane owns and the one the operator is actually looking
     * at when the question arises: the transcript.
     *
     * The plan refuses the cases where a number would be decoration — a seat with
     * one chat, the first chat, a team seat, a conversation with no rail row —
     * and those refusals are asserted in `seatInstances1902.test.ts`. */
    const railChatRows = useSeatChatRows()
    const seatInstance = useMemo(
      () =>
        seatInstancePlan({
          seatId: presenterSeatId,
          conversationId,
          chatRows: railChatRows,
          // A team seat's face is its membership: several seats on screen at once
          // is the group working, not one seat duplicated.
          kind: teamFromUrl ? 'team' : (agentKind as string | null),
        }),
      [presenterSeatId, conversationId, railChatRows, teamFromUrl, agentKind],
    )
    const presenterSeatName = seatName(presenterSeatId)

    // #1684: reveal state, shared by the two hover targets. `null` = neither.
    const [revealKey, setRevealKey] = useState<string | null>(null)
    const revealRow = useCallback((key: string) => setRevealKey(key), [])
    const concealRow = useCallback(
      (key: string) => setRevealKey((prev) => (prev === key ? null : prev)),
      [],
    )
    // Keep the same hover target and live status for a direct discussion without
    // mounting its seat face. Group discussions can identify the working seat.
    const workingIndicator = (key: string, persona?: string | null, accessories?: ChatMessage['accessories']) => (
      <div
        className="os-composer-working os-inline-working"
        data-testid="composer-working-indicator"
        role="status"
        aria-live="polite"
        aria-label={workingTip}
        onMouseEnter={revealRow.bind(null, key)}
        onPointerEnter={revealRow.bind(null, key)}
        onMouseLeave={concealRow.bind(null, key)}
        onPointerLeave={concealRow.bind(null, key)}
      >
        <span className="tooltip tooltip-right os-composer-working__tip" data-tip={workingTip}>
          {showTranscriptAvatars ? (
            <span className="os-composer-working__avatar os-inline-working__avatar">
              <AgentAvatar
                src={seatAvatarSrc(selectedAgent)}
                agentId={teamFromUrl || agentIdFromBlueprint(selectedBlueprint)}
                active={true}
                status="working"
                size="xs"
                className="shrink-0"
                persona={persona ?? undefined}
                accessories={accessories}
              />
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-1 text-xs leading-normal text-base-content/70">
              <span className="loading loading-dots loading-xs" aria-hidden="true" />
              Working…
            </span>
          )}
        </span>
      </div>
    )

    const handleLoadEarlier = () => {
      const box = scrollBoxRef?.current
      if (box) {
        earlierAnchorRef.current = {
          height: box.scrollHeight,
          top: box.scrollTop,
          rows: renderedRowCount,
        }
      }
      onLoadEarlierMessages?.()
    }

    // Restore the anchor on the first commit that has more rows above the window
    // than the click did. Measuring the RENDERED row count rather than
    // `messages.length` is what lets one control cover both routes back: a page
    // fetched from the server and a page the parent already held but was not
    // mounting. The second grows the rendered block without growing the message
    // array at all, so a `messages.length` trigger never fires for it and the
    // prepend would throw the user to the top of history — which is worse than
    // having no control at all. Waiting on `loadingEarlierMessages` alone has
    // the mirror failure: a fetch that resolves with nothing leaves the anchor
    // armed until some unrelated row arrives, and then that arrival inherits a
    // stale offset.
    useLayoutEffect(() => {
      const anchor = earlierAnchorRef.current
      if (!anchor) return
      // Wait for the in-flight older page before re-anchoring.
      if (loadingEarlierMessages) return
      if (renderedRowCount <= anchor.rows) return
      earlierAnchorRef.current = null
      const box = scrollBoxRef?.current
      if (!box) return
      const delta = box.scrollHeight - anchor.height
      if (delta > 0) box.scrollTop = anchor.top + delta
    }, [renderedRowCount, loadingEarlierMessages, scrollBoxRef])

    // #1252: the openai-agents / team blueprint first-use tips. The
    // openai-agents tip is itself an experimental affordance (#1230) and only
    // appears when that flag is on; the workspace-team tip is always available.
    const blueprintTipKind = useMemo<BlueprintTipKind | null>(() => {
      const kind = blueprintTipKindFor({
        teamId: teamFromUrl as string | null | undefined,
        team: selectedTeam as any,
        agent: selectedAgent as any,
        blueprint: selectedBlueprint as any,
      })
      if (!kind) return null
      if (kind === 'openai-agents' && !isExperimentalFeatureEnabled('openai_agents')) {
        return null
      }
      return kind
    }, [teamFromUrl, selectedTeam, selectedAgent, selectedBlueprint])
    const [blueprintTipDismissed, setBlueprintTipDismissed] = useState<boolean>(() =>
      blueprintTipKind ? isBlueprintTipDismissed(blueprintTipKind) : false,
    )
    useEffect(() => {
      if (!blueprintTipKind) {
        setBlueprintTipDismissed(false)
        return
      }
      setBlueprintTipDismissed(isBlueprintTipDismissed(blueprintTipKind))
      let cancelled = false
      void hydrateBlueprintTipsDismissed().then((bag) => {
        if (!cancelled && bag[blueprintTipKind]) setBlueprintTipDismissed(true)
      })
      return () => {
        cancelled = true
      }
    }, [blueprintTipKind])
    const handleBlueprintTipDismiss = (neverShowAgain: boolean) => {
      const kind = blueprintTipKind
      setBlueprintTipDismissed(true)
      if (kind) void persistBlueprintTipDismissed(kind, neverShowAgain)
    }

    // Where each row is, in one pass. The row loop used to walk `messages`
    // three times per rendered row — once for the turn's raw offset (edit,
    // reaction, compress, and the "context starts here" marker), once to find
    // the live copy of the row, and once for its index — which is quadratic in
    // the length of the conversation and re-paid on every streamed token.
    //
    // Duplicate keys resolve to the FIRST occurrence, which is what a linear
    // scan returns. `set` alone would keep the last, so a key already in either
    // map is left alone; the two answers differ and only one matches the scan
    // this replaces.
    const { rowIndexByKey, rawOffsetByKey } = useMemo(() => {
      const indexByKey = new Map<string, number>()
      const offsetByKey = new Map<string, number>()
      let offset = -1
      for (let i = 0; i < messages.length; i += 1) {
        const row = messages[i]
        if (!indexByKey.has(row.key)) indexByKey.set(row.key, i)
        if (row.role !== 'user' && row.role !== 'assistant') continue
        offset += 1
        if (!offsetByKey.has(row.key)) offsetByKey.set(row.key, offset)
      }
      return { rowIndexByKey: indexByKey, rawOffsetByKey: offsetByKey }
    }, [messages])
    /* A day boundary that shares its anchor with a long break carries the pause
       here rather than beside itself as a second full-width rule — the operator
       reported the stacked pair as redundant chrome. The day label stays the one
       visible thing on the row, because it is the only place the transcript says
       which calendar day a row is on; the pause was never visible (it is the
       separator row's accessible name), so it stays in the accessibility tree as
       `sr-only` text rather than becoming a tooltip, a `title`, or a second line.

       `sr-only` rather than `aria-description` on purpose: the phrase is real
       text in the real DOM, so it is announced by every screen reader rather than
       only by the ones implementing a newer ARIA attribute, and it can still be
       asserted in a test without asserting on an attribute name.

       `data-pause-ms` keeps the measured duration inspectable on the rendered row
       — the separator row exposed it the same way, and it is the number a
       reviewer can check without parsing prose. */
    const markerNode = (marker: TimelineMarker, key: string, pause?: TranscriptBoundaryPause) => (
      <p
        key={key}
        className="os-chat-status"
        data-role="status"
        data-testid="timeline-marker"
        data-marker-kind={marker.kind}
        data-pause-ms={pause?.gapMs}
      >
        <span>{marker.label}</span>
        {pause ? <span className="sr-only">. {pause.accessibleLabel}</span> : null}
      </p>
    )

    /* A long break gets its own role, and it is deliberately NOT a status row.
       `role="separator"` says "this is a boundary in the reading order", which
       is what it is: nothing here was said. `os-chat-status` carries
       `data-role="status"`, and status is a live-region role — a row that
       announces itself as a message would put a non-message into the
       transcript's announcement stream.

       #2053 — the row no longer renders a duration. It renders as a rule, so
       that a pause still LOOKS like a pause without spending a line of chrome
       on every paused thread, and because the day heading above it already
       said which day the conversation was on. What the rule cannot do is be
       read, so `aria-label` carries the pause in words: removing the visible
       text is not removing the information, it is moving the one carrier of it
       to the audience that had no other way to get it.

       `<time datetime>` carries the ISO instant verbatim from the server, so
       the machine-readable value is unambiguous while the row says nothing in
       pixels. It is empty on purpose and stays for exactly that reason. Nothing
       here is focusable and nothing here is selectable: `select-none` keeps it
       out of a paste the way the rest of the chrome is kept out. */
    const separatorNode = (separator: TranscriptTimeSeparator, key: string) => (
      <p
        key={key}
        role="separator"
        aria-orientation="horizontal"
        aria-label={separator.accessibleLabel}
        className="os-chat-status os-chat-time-separator select-none"
        data-testid="time-separator"
        data-gap-ms={separator.gapMs}
      >
        <time dateTime={separator.ts} />
      </p>
    )

    /* #1793 — one classification of the load state, so "no rows on screen" is
       never ambiguous between "still loading" and "your messages are gone".
         loading-empty → an explicit loading state (never a blank transcript)
         loading-stale → the rows on screen are a previous copy: dimmed,
                          aria-busy and inert, so no control inside is
                          clickable-but-confused
         error        → the refresh failed and the kept copy says so
         empty        → the fetch resolved with genuinely nothing
       The stale flag is applied to the ROWS THEMSELVES, not to a wrapper:
       wrapping them in an element that appears and disappears with the phase
       would unmount and remount every row on each transition (losing focus,
       scroll anchoring, and DOM identity). Each row keeps a stable parent, so
       the only change is an attribute plus a class. The status notice is a
       SIBLING of the rows, so it is never inside an `aria-busy` subtree and a
       screen reader announces it immediately. */
    const loadPhase = threadLoadPhase({
      threadReady: threadReady === true,
      messageCount: Array.isArray(messages) ? messages.length : 0,
      hydrateError,
    })
    const staleCopy = loadPhase === 'loading-stale'
    const staleCopyError = !hydrateRequiresSignIn && loadPhase === 'error' && (messages?.length ?? 0) > 0

    const rowsNode = (
      <>
      {displayItemsWithMarkers.map((item: any, idx: any) => {
            if (item.kind === 'marker') {
              // #1274: virtual timeline marker (day boundary / session resume).
              // `pause` is set only when a long break was folded onto this
              // boundary, so the ordinary day/resume row is unchanged.
              const pause = (item as TranscriptMarkerRow).pause
              return markerNode(item.marker, item.key, pause)
            }
            if (item.kind === 'time-separator') {
              // A long break in the conversation. Virtual, so it never enters
              // `messages` and never shifts the index any turn reports.
              return separatorNode(
                (item as TranscriptSeparatorRow).separator,
                item.key,
              )
            }
            if (item.kind === 'summary') {
              if (hiddenSummaryIds.includes(item.summary.id)) return null
              return (
                <SummaryBlock
                  key={`sum-${item.summary.id}`}
                  summary={item.summary}
                  byId={summaryMap}
                  hiddenIds={hiddenSummaryIds}
                  onHide={(id: any) =>
                    setHiddenSummaryIds((prev: any) => (prev.includes(id) ? prev : [...prev, id]))
                  }
                  onToggleContext={handleToggleSummaryContext}
                  canEdit={messagesEditable}
                  onSaveEdit={handleSaveSummary}
                />
              )
            }
            const message = item.message
            if (hiddenMessageKeys.includes(message.key) || message.replyLink?.parent) return null
            const messageIndex = rowIndexByKey.get(message.key) ?? -1
            const liveMessage = messageIndex >= 0 ? messages[messageIndex] : undefined
            const rawOffset = rawOffsetByKey.get(message.key) ?? -1
            const teammateTask = liveMessage?.teammateTask
            const subagentLifecycle = liveMessage?.subagentLifecycle || message.subagentLifecycle
            if (subagentLifecycle) {
              return (
                <div key={message.key} data-message-key={message.key} className="os-subagent-lifecycle-wrap my-2">
                  <SubagentLifecycleLine event={subagentLifecycle} onOpenRun={onOpenSubagentRun} />
                </div>
              )
            }
            if (teammateTask) {
              const comms = (teammateTask as { communications?: unknown[]; comms?: unknown[] })
                .communications || (teammateTask as { comms?: unknown[] }).comms
              const listOnlyHelpers =
                Array.isArray((teammateTask as { subagents?: unknown[] }).subagents) &&
                ((teammateTask as { subagents?: unknown[] }).subagents?.length ?? 0) > 0 &&
                !(Array.isArray(comms) && comms.length > 0)
              if (listOnlyHelpers) return null
              const roster = message.role === 'status' ? groupRoster(teammateTask.teamId) : undefined
              const groupHref = roster && roster.members.some((member) => member.id === teammateTask.workerId)
                ? groupChatHref(roster.id)
                : undefined
              return (
                <div key={message.key} className="os-teammate-task-wrap my-2">
                  <TeammateTaskCard
                    event={teammateTask}
                    groupHref={groupHref}
                    context={{
                      teamId: teamFromUrl,
                      team: selectedTeam,
                      remotes: configuredRemotes(remotesListQuery.data),
                    }}
                  />
                </div>
              )
            }
            const prOpened = liveMessage?.prOpened
            if (prOpened) {
              const openerId = prOpened.opener?.agentId
              const openerAgent = openerId
                ? blueprints.find((bp: any) => bp.id === openerId) ||
                  cliAgents.find((row: any) => row.id === openerId)
                : undefined
              const openerLabel =
                prOpened.opener?.name ||
                (openerAgent
                  ? editedAgentLabel({
                      id: openerId || '',
                      name: openerAgent.name || openerId,
                    })
                  : openerId)
              return (
                <div key={message.key} className="os-pr-opened-wrap my-2">
                  <PrOpenedCard
                    event={prOpened}
                    currentAgentId={activeChatAgentId}
                    currentConversationId={conversationId}
                    openerName={openerLabel}
                    openerAvatarSrc={seatAvatarSrc(openerAgent)}
                    showAvatar={showTranscriptAvatars}
                    onJumpToOpener={jumpToPrOpener}
                  />
                </div>
              )
            }
            const asTool = liveMessage?.asTool || message.asTool
            if (asTool) {
              return (
                <div key={message.key} data-message-key={message.key} className="os-delegated-action-wrap my-2">
                  <DelegatedActionCard
                    action={asTool}
                    seatId={activeChatAgentId}
                    seatSrc={seatAvatarSrc(selectedAgent)}
                    showAvatar={showTranscriptAvatars}
                  />
                </div>
              )
            }
            if (message.agentQuestion) {
              // A prompt the agent is blocked on. Deliberately ahead of the
              // bubble: this is not something the agent said, and rendering
              // it inside one made it read as a message the operator had
              // already ignored. Checked before ``isStatusRole`` so a chrome
              // role carrying a payload still gets the card, not a text line.
              return (
                <div key={message.key} data-message-key={message.key} className="os-agent-question-wrap my-2">
                  <AvatarQuestionBeacon
                    agentIds={[rowAgentId]}
                    questionId={String(
                      (message.agentQuestion as AgentQuestion | undefined)?.callId || message.key,
                    )}
                    pending={message.agentQuestionAnswered !== true}
                  />
                  <AgentQuestionCard
                    question={message.agentQuestion as AgentQuestion}
                    answered={message.agentQuestionAnswered === true}
                    // ``sendText`` is the only channel a seat that is not an
                    // in-process ``ask_user`` bridge can be reached on — the
                    // next turn resumes the session. Passing ``null`` instead
                    // would render a prompt the operator cannot escape.
                    onAnswer={(answer) => {
                      if (sendText(answer) === false) return false
                      setThreads((prev: any) => {
                        const current = prev[threadKey] ?? []
                        return {
                          ...prev,
                          [threadKey]: current.map((row: any) =>
                            row.key === message.key
                              ? { ...row, agentQuestionAnswered: true }
                              : row,
                          ),
                        }
                      })
                    }}
                  />
                </div>
              )
            }
            if (message.kind === 'prior_history') {
              const pill = (
                <SystemPreloadPill
                  key={message.key}
                  text={message.text}
                  label="Prior history"
                  onRemove={() =>
                    setHiddenMessageKeys((prev: any) =>
                      prev.includes(message.key) ? prev : [...prev, message.key],
                    )
                  }
                />
              )
              // #782: bubble-theme aware — IRC keeps the pill's disclosure but
              // seats it in the gutter grid so the vertical line stays whole.
              if (themeUsesIrcGutter(bubbleTheme)) {
                return (
                  <div key={message.key} className="os-irc-notice-row" data-testid="irc-notice-line">
                    <span
                      role="separator"
                      aria-orientation="vertical"
                      aria-label="Resize IRC name column"
                      className="os-irc-gutter-divider"
                      data-testid="irc-gutter-divider"
                    />
                    {pill}
                  </div>
                )
              }
              return pill
            }
            if (message.kind === 'transport_error') {
              return <p key={message.key} className="os-chat-status" role="note" data-role="status" data-testid="chat-transport-status"><span className="whitespace-pre-wrap break-words" style={{ overflowWrap: 'anywhere' }}>{message.text}</span></p>
            }
            if (message.kind === 'native_history_readonly') {
              return <p key={message.key} className="os-chat-status" role="note" data-role="status" data-testid="chat-native-history-readonly">{message.text}</p>
            }
            if (message.kind === 'provider_switch') {
              return (
                <div key={message.key} role="note" className="my-2 text-center text-sm">
                  {message.text}
                </div>
              )
            }
            if (isStatusRole(message.role)) {
              const statusMs = parseCreatedAtMs(message.ts)
              // #1694: a hop that actually carried something is a boundary
              // marker, not a status line — the reader can open it and see the
              // context their next message was built on. Checked BEFORE the
              // rate-limit branch because a hop is never a rate-limit wait,
              // and before the generic status line so the announcement is not
              // rendered twice. The payload's PRESENCE is the discriminator:
              // the empty "No prior context to carry" branch never produces
              // one, so it falls through to the plain status line unchanged.
              if (CarriedSummaryBlock && message.carriedSummary) {
                return (
                  <CarriedSummaryBlock
                    key={message.key}
                    summary={message.carriedSummary}
                    notice={message.text}
                  />
                )
              }
              if (message.rateLimit) {
                // #782: rate-limit lines are bubble-theme aware — IRC renders
                // them as gutter lines; the settings click survives.
                const noticeSpec = getBubbleTheme(bubbleTheme).renderNoticeRow(
                  'System',
                  formatRateLimitNotice(message.rateLimit),
                  message.ts,
                  message.key,
                )
                if (noticeSpec.kind === 'gutter-line') {
                  const target =
                    message.rateLimit.settings ||
                    settingsTargetForProvider(message.rateLimit.provider)
                  return (
                    <IrcNoticeLine
                      key={message.key}
                      speaker={noticeSpec.speaker}
                      text={noticeSpec.text}
                      ts={noticeSpec.ts}
                      rowKey={noticeSpec.key}
                      onClick={() =>
                        openSettingsSheet({
                          section: target.section,
                          providerId: target.provider_id,
                          focusRateLimits: true,
                        })
                      }
                    />
                  )
                }
                return (
                  <RateLimitStatusLine
                    key={message.key}
                    wait={message.rateLimit}
                    nowMs={nowMs}
                    ts={message.ts}
                    timeLabel={statusMs != null ? formatGapLabel(statusMs) : undefined}
                  />
                )
              }
              // #1874: past this point the row is a MECHANICAL notice — a
              // session start, a CLI step, a dropdown change — which is the
              // only one of the three status shapes the operator gets to
              // suppress. The carried summary above is transcript content and
              // the rate limit above carries a live countdown plus a
              // click-through, neither of which a toast can hold, so both stay
              // inline in every mode. This is presentation only: the notice is
              // still recorded, and `inline` restores the row exactly.
              if (message.handoffTeamId) {
                const handoffGroup = groupRoster(message.handoffTeamId)
                return (
                  <p key={message.key} className="os-chat-status" data-role="status" data-testid="chat-status">
                    {handoffGroup ? (
                      <Link className="link link-hover" to={groupChatHref(handoffGroup.id)}>{message.text}</Link>
                    ) : <span>{message.text}</span>}
                  </p>
                )
              }
              if (noticeMode !== 'inline') return null
              // #782: notice rows follow the bubble theme — IRC renders them
              // as `<System> message` gutter lines so the transcript column
              // stays whole; every other theme keeps the legacy status line.
              const noticeSpec = getBubbleTheme(bubbleTheme).renderNoticeRow(
                'System',
                message.text,
                message.ts,
                message.key,
              )
              if (noticeSpec.kind === 'gutter-line') {
                return (
                  <IrcNoticeLine
                    key={message.key}
                    speaker={noticeSpec.speaker}
                    text={noticeSpec.text}
                    ts={noticeSpec.ts}
                    rowKey={noticeSpec.key}
                  />
                )
              }
              return (
                <p
                  key={message.key}
                  className="os-chat-status"
                  data-role="status"
                  data-testid="chat-status"
                  data-ts={message.ts || undefined}
                >
                  <span>{message.text}</span>
                  {statusMs != null ? (
                    <time dateTime={message.ts} data-testid="chat-status-time">
                      {formatGapLabel(statusMs)}
                    </time>
                  ) : null}
                </p>
              )
            }
            // The last MOUNTED row, counted over the list actually being walked.
            // `displayItems.length` was the wrong denominator the moment either a
            // timeline marker or a render window sat between them: both add or
            // remove entries, so a genuinely final turn could compare false and
            // silently lose its Retry action.
            const isLast = idx === displayItemsWithMarkers.length - 1
            const retryEnabled =
              SHOW_MESSAGE_ACTIONS &&
              isLast &&
              message.role === 'assistant' &&
              !message.streaming &&
              lastUserTextRef.current.length > 0
            const canEditThis =
              messagesEditable &&
              !message.streaming &&
              (message.role === 'user' || message.role === 'assistant')
            const canCompressThis =
              (isApiAgent || agentKind === 'blueprint') &&
              !message.streaming &&
              (message.role === 'user' || message.role === 'assistant') &&
              rawOffset >= 0
            const showRowActions =
              !message.streaming &&
              editingKey !== message.key &&
              (message.role === 'user' || message.role === 'assistant') &&
              (Boolean(message.text.trim()) || retryEnabled || canEditThis || canCompressThis)
            // #505 / REQ-907: IRC overlays the action row onto the bubble line.
            // Overlay is hover-scoped in CSS; below md the row stays in flow so
            // touch devices never permanently cover message text.
            const rowOverlay =
              getBubbleTheme(bubbleTheme).actionRowPlacement === 'overlay' && !message.streaming
            // #1684: indicator (a) — "waiting on a model response". Unchanged,
            // and deliberately NOT the same source the badge reads.
            const isStreamingAssistant = message.role === 'assistant' && Boolean(message.streaming)
            /* The face, and the slot that says whose it is.
             *
             * `data-seat-face-role={showTranscriptAvatars ? "presenter" : undefined}` is the #2037 decision made
             * inspectable rather than implied: the slot carries the conversation
             * the operator is being addressed by, never the seat whose turn wrote
             * the row. `data-face-presenter` is the seat's own id, so a rename
             * cannot make two rows from two seats look alike, and the producer's
             * id stays on the attribution line where it is labelled.
             *
             * #1902 draws the discussion index in this slot. It is a `relative`
             * frame for that, and it is deliberately NOT the place the
             * attribution line lives — see the line's own comment. */
            const rowPersona =
              message.role === 'assistant'
                ? personaForAgentMessage(message, selectedAgent?.personas)
                : null
            const effectivePersona = rowPersona ?? message.persona ?? null
            // REQ-156: Only internal API personas get distinct accessories; real role@rig seats remain real seats.
            const rowAccessories = effectivePersona ? message.accessories : undefined
            const bubbleAvatar =
              showTranscriptAvatars && message.role === 'assistant' ? (
                <span
                  className="relative inline-flex shrink-0"
                  data-seat-face="presenter"
                  data-seat-face-role="presenter"
                  data-face-presenter={presenterSeatId || undefined}
                >
                  {isStreamingAssistant ? (
                    workingIndicator(message.key, effectivePersona, rowAccessories)
                  ) : (
                    <AgentAvatar
                      src={seatAvatarSrc(selectedAgent)}
                      agentId={teamFromUrl || agentIdFromBlueprint(selectedBlueprint)}
                      active={false}
                      status="idle"
                      size="xs"
                      className="shrink-0"
                      persona={effectivePersona ?? undefined}
                      accessories={rowAccessories}
                    />
                  )}
                </span>
              ) : undefined
            const showStartMarker =
              contextMeta.start_offset > 0 && rawOffset === contextMeta.start_offset
            // Same record the bubble reads for this turn's body: one parse per
            // distinct text, so the row asking "does this turn reason?" does not
            // re-walk every line of a reply that has not changed.
            const hasThinking = Boolean(parseMessageArtifacts(message.text).thinking)
            const thinkingOpen = expandedThinkingKeys.has(message.key)
            const isHerdrMessage = isHerdrSeat || Boolean(message.rawResponse)
            // #1793: while the thread is still loading, this row is the CACHED
            // copy — `os-thread-stale` greys it, `aria-busy` tells AT the
            // content is not final, and `inert` makes every control inside
            // non-focusable and non-clickable. Applied to the ROW itself so no
            // wrapper appears/disappears with the phase and the row subtree is
            // never remounted.
            const rowClass = staleCopy
              ? 'group/osrow group/running os-chat-row os-thread-stale'
              : 'group/osrow group/running os-chat-row'
            /* Who wrote this row, and who it speaks as.
             *
             * Read straight off the row's own copy — no index, no lookup, no
             * position in `messages` — so the render window and the virtual
             * day/separator rows cannot shift it. `liveMessage` first because
             * that is the copy the rest of this loop reads, with the display
             * item as the fallback for a row that is not in `messages`.
             *
             * An assistant row only: the producer is a fact about a seat's
             * turn, and no turn of the operator's own has one. */
            const speakerRow = (liveMessage ?? message) as any
            const attribution =
              speakerRow.role === 'assistant'
                ? rowAttribution(speakerRow, seatName)
                : null
            return (
              <div
                key={message.key}
                data-message-key={message.key}
                data-persona={effectivePersona ?? undefined}
                data-accessory-hat={rowAccessories?.hat || undefined}
                data-accessory-glasses={rowAccessories?.glasses ? 'true' : undefined}
                data-accessory-monocle={rowAccessories?.monocle ? 'true' : undefined}
                className={rowClass}
                {...(staleCopy
                  ? {
                      'aria-busy': 'true',
                      'data-stale-copy': 'true',
                      inert: '' as unknown as boolean,
                    }
                  : {})}
                onContextMenu={(e) => {
                  if (message.role === 'system') return
                  if (staleCopy) return
                  handleBubbleContextMenu(e, message)
                }}
                onMouseUp={(e) => {
                  // #846: remember what was highlighted in THIS row before any
                  // right-click can collapse the selection.
                  if (message.role === 'system') return
                  cacheRowSelection(message.key, e.currentTarget)
                }}
                onMouseDown={(e) => {
                  if (message.role === 'system') return
                  if (e.button === 2) {
                    // #846: stop the right-click from wiping the selection
                    // before the context menu can read it.
                    e.preventDefault()
                  }
                }}
              >
                {newBeforeKey === message.key ? <ChatNewRule /> : null}
                {showStartMarker ? (
                  <div
                    className="my-2 flex items-center gap-2 text-[11px] uppercase tracking-wide text-base-content/50"
                    data-testid="context-starts-here"
                    role="separator"
                    aria-label={START_CONTEXT_FROM_HERE_LABEL}
                  >
                    <span className="h-px flex-1 bg-base-300" />
                    <span>{START_CONTEXT_FROM_HERE_LABEL}</span>
                    <span className="h-px flex-1 bg-base-300" />
                  </div>
                ) : null}
                {/* The provenance line, and only on a row that has provenance to
                    state. A sibling of the bubble and OUTSIDE the avatar slot on
                    purpose: the row's face belongs to the conversation (that is
                    what the bubble's speaker name and `seatId` are for, and what
                    a second chat with the same agent will need to disambiguate),
                    while this says something narrower and per-turn. Putting the
                    producer in the face would make one seat's face stand for
                    several.
                    The names are real text, so the line has an accessible name
                    and a reader can select it; each half is prefixed by the
                    field it reports, because "Engineer" and "Codey" mean
                    different things and a bare pair of names does not say which
                    is which. No animation, so there is no motion to suppress. */}
                {attribution ? (
                  <p
                    data-testid="row-attribution"
                    data-attribution-producer={attribution.producer}
                    data-attribution-presenter={attribution.presenter ?? undefined}
                    className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-base-content/50"
                  >
                    <span data-testid="attribution-producer">
                      Written by{' '}
                      <span data-testid="attribution-producer-name">
                        {attribution.producerName}
                      </span>
                    </span>
                    {attribution.presenterName ? (
                      <span data-testid="attribution-presenter">
                        Answering as{' '}
                        <span data-testid="attribution-presenter-name">
                          {attribution.presenterName}
                        </span>
                      </span>
                    ) : null}
                  </p>
                ) : null}
                {message.role === 'assistant' ? (
                  <SeatInstanceBadge inline plan={seatInstance} seatName={presenterSeatName} />
                ) : null}
                {message.teamRun ? <TeamResults run={message.teamRun} /> : null}
                {message.externalTask ? (
                  /* The external task's acceptance receipt, as a SIBLING of the
                     bubble and above it — not inside it. The receipt is a record
                     about a task upstream owns; the seat's own line about it
                     stays the seat's line, and putting the card in the bubble
                     would make an acceptance read as something the seat said.
                     Rendered from this list rather than from the bubble so the
                     bubble's own component (and its renderer contract) is not
                     widened by a payload that only some turns carry. */
                  <div className="os-external-task-wrap my-2">
                    <ExternalTaskReceiptCard receipt={message.externalTask} />
                  </div>
                ) : null}
                <ChatMessageBubble
                  theme={bubbleTheme}
                  role={message.role}
                  agentName={message.cliProvider || (message.role === 'assistant' && (agentKind === 'cli' || selectedBlueprint === 'cli_agent')
                    && !message.streaming ? 'Assistant' : selectedAgentName)}
                  text={message.reactionOnly ? '' : message.text}
                  reactionOnly={Boolean(message.reactionOnly)}
                  streaming={message.streaming}
                  seatId={activeChatAgentId}
                  edited={message.edited}
                  ts={message.ts}
                  avatar={bubbleAvatar}
                  skillCatalog={skillCatalog}
                  sendFailed={message.sendFailed && !message.protectedComposerSend}
                  sendFailure={message.sendFailure}
                  onResend={() => onResendSend?.(message.key, message.text)}
                  onOpenSkill={setOpenSkillName}
                  thinkingOpen={thinkingOpen}
                  onToggleThinking={() => toggleThinking(message.key)}
                  isHerdr={isHerdrMessage}
                  onRemoveCard={() =>
                    setHiddenMessageKeys((prev: any) =>
                      prev.includes(message.key) ? prev : [...prev, message.key],
                    )
                  }
                  editing={editingKey === message.key}
                  onCancelEdit={() => setEditingKey(null)}
                  onSaveEdit={(next: any) => {
                    if (messageIndex >= 0) void saveEditedMessage(messageIndex, next)
                  }}
                >
                  {message.reactionOnly ? (
                    <MessageReactionPills
                      alwaysVisible
                      reactions={message.reactions ?? []}
                    />
                  ) : null}
                  {message.subagentLifecycle ? (
                    <div className="my-2">
                      <SubagentLifecycleLine
                        event={message.subagentLifecycle}
                        onOpenRun={onOpenSubagentRun}
                      />
                    </div>
                  ) : null}
                  {(message.tools ?? []).map((tool: any) => (
                    <ToolCallPopup
                      key={tool.id}
                      tool={tool}
                      hideRunningBadge={
                        Boolean(activeTool?.toolId) && tool.id === activeTool?.toolId
                      }
                      onDetach={sendDetachTool ? (toolId: string) => sendDetachTool(toolId) : undefined}
                      onDecision={(decision: any) => {
                        const agentId = tool.agentId || selectedBlueprint || threadKey
                        if (decision === 'always') rememberAlwaysAllow(agentId, tool.name)
                        sendToolDecision(tool.id, decision)
                        attachToolToThread({
                          ...tool,
                          needsApproval: false,
                          status:
                            decision === 'deny'
                              ? 'denied'
                              : decision === 'always' || decision === 'allow'
                                ? 'allowed'
                                : tool.status,
                        })
                      }}
                    />
                  ))}
                  {message.question && !message.questionBlocking && message.replyLink?.id && sendDecision ? (() => {
                    const id = message.replyLink.id
                    const savedStatus = decisionStatuses
                      ? parseDecisionStatus(decisionStatuses[id])
                      : message.decisionStatus
                    const status = savedStatus?.state === 'pending' && message.staleAfterEdit
                      ? { ...savedStatus, state: 'replaced' as const } : savedStatus
                    const reference = { message: id, version: status?.version ?? '' }
                    return <DecisionControls key={`${id}:${status?.version ?? ""}`} question={message.question} status={status}
                      onAnswer={(text, setup) => sendDecision(reference, text, setup)}
                      onDismiss={() => dismissDecision(reference)} onReviewSetup={reviewTeamSetup} />
                  })() : message.question ? (
                    <>
                    {!message.question.managed && <AvatarQuestionBeacon
                      agentIds={[rowAgentId]}
                      questionId={String(message.question.id)}
                      pending={message.questionAnswered !== true}
                    />}
                    <QuestionCard
                      question={message.question}
                      disabled={
                        message.questionAnswered === true || message.questionSettling === true ||
                        (message.tools ?? []).some((tool: any) => tool.needsApproval)
                      }
                      state={message.questionState}
                      settling={message.questionSettling}
                      onCancel={message.question.managed ? () => {
                        if (sendQuestionAnswer(message.question!.id, null) !== true) return false
                        setThreads((prev: any) => ({...prev, [threadKey]: (prev[threadKey] ?? []).map((row: ChatMessage) =>
                          row.key === message.key && !row.questionAnswered ? {...row, questionSettling: true} : row)}))
                      } : undefined}
                      onChoose={(value: any) => {
                        if (message.questionBlocking) {
                          /* CONFIRMED SEND FIRST.
                           *
                           * `sendQuestionAnswer` reports whether the frame reached
                           * the socket. A send that did not happen must leave the
                           * card exactly as it was — still answerable, no
                           * "Answered.", no reply slot — because the seat is still
                           * blocked on the operator and the only honest thing to
                           * show is a question they can still answer. Greying the
                           * card and spinning a slot for a frame the server never
                           * received is the success animation for a lost decision.
                           */
                          if (sendQuestionAnswer(message.question!.id, value) !== true) return false
                          if (message.question?.managed) {
                            setThreads((prev: any) => ({...prev, [threadKey]: (prev[threadKey] ?? []).map((row: ChatMessage) =>
                              row.key === message.key && !row.questionAnswered ? {...row, questionSettling: true} : row)}))
                            return true
                          }
                        } else {
                          if (sendText(value) === false) return false
                        }
                        // Answering closes THIS card and opens the reply slot the run
                        // continues in. Scoped to the question's own id rather than
                        // to this row's key, because the projection addresses the
                        // card by the id the answer frame carries: a second question
                        // with a re-used id, a stale acknowledgement or a replayed
                        // frame must all leave every other card untouched.
                        setThreads((prev: any) => {
                          const current = prev[threadKey] ?? []
                          const next = answerQuestion(
                            current,
                            message.question!.id,
                            new Date().toISOString(),
                            message.key,
                          )
                          if (next === current) return prev
                          return { ...prev, [threadKey]: next }
                        })
                      }}
                    />
                    </>
                  ) : null}
                </ChatMessageBubble>
                {/* #1096: the per-agent stop tracks the END of the streaming
                    message — it renders AFTER the bubble content, not beside
                    the avatar. Clicking interrupts this agent's turn; other
                    turns keep streaming (per-agent interrupt, #1097 seam). */}
                {/* #1684: the stop slot is mounted for a streaming assistant
                    row — that is the "this turn is live" contract, unchanged
                    from #1371 — but the BADGE inside it is now the
                    tool-in-flight signal, not a second view of `streaming`. A
                    plain streaming turn therefore shows eye-dots only, and a
                    tool call shows the badge. */}
                {isStreamingAssistant && !showTranscriptAvatars ? (
                  <div className="os-stream-progress">{workingIndicator(message.key)}</div>
                ) : null}
                {isStreamingAssistant && interruptRunningTurn && interruptOffered ? (
                  <div
                    className={`mt-1 flex justify-start os-agent-row__stop-slot os-agent-row__stop-slot--${
                      getBubbleTheme(bubbleTheme).messageLayout === 'line' ? 'line' : 'bubble'
                    }`}
                    data-stop-axis={
                      getBubbleTheme(bubbleTheme).messageLayout === 'line' ? 'line' : 'bubble'
                    }
                    data-testid="agent-row-stop-slot"
                  >
                    {/* #1371: the badge slot is the standing chrome; Stop
                        reveals on hover of EITHER working indicator (the
                        eye-dots above, or this badge). Click still interrupts
                        this agent's turn (#1096 / #1097). */}
                    <RunningStopBadge
                      onStop={() => interruptRunningTurn()}
                      onBackground={detachable && sendDetachTool && activeTool?.toolId === detachable.toolId ? () => sendDetachTool(detachable.toolId) : undefined}
                      toolName={activeToolName}
                      title={interruptTitle}
                      revealedExternally={revealKey === message.key}
                    />
                  </div>
                ) : null}
                {message.reactionOnly ? null : (
                  <MessageReactionPills reactions={message.reactions ?? []} />
                )}


                {message.staleAfterEdit && (
                  <p className="text-xs text-base-content/70">Reply out of date · written before the prompt was edited</p>
                )}
                {replyThreads?.canRegenerate?.(message) && (
                  <div className="flex justify-end">
                    <button type="button" className="btn btn-ghost btn-sm"
                      onClick={() => replyThreads.regenerate(message)}>Regenerate in thread</button>
                  </div>
                )}
                {replyThreads?.preview(message)}
                {showRowActions ? (
                  <MessageRowActions
                    text={message.text}
                    overlay={rowOverlay}
                    canEdit={canEditThis}
                    onStartEdit={() => setEditingKey(message.key)}
                    canCompress={canCompressThis}
                    contextStrategy={contextStrategy}
                    hasThinking={hasThinking}
                    thinkingOpen={thinkingOpen}
                    onToggleThinking={() => toggleThinking(message.key)}
                    isHerdr={isHerdrMessage}
                    rawResponse={message.rawResponse || (isHerdrMessage ? message.text : undefined)}
                    onShowRawResponse={() => setRawResponseModalText(message.rawResponse || message.text)}
                    onReact={
                      message.role === 'assistant' && messageIndex >= 0 && toggleMessageReaction
                        ? (emoji: string) => toggleMessageReaction(messageIndex, emoji)
                        : undefined
                    }
                    reactions={message.reactions}
                    userReactionEmojis={userReactionEmojis}
                    onCompressToHere={() => {

                      handleContextToHere(message)
                    }}
                    onReply={replyThreads?.supported === false ? undefined : () => {
                      // #846: row-action Reply honors a scoped selection in
                      // this bubble too — not just the context menu.
                      const row = document.querySelector<HTMLDivElement>(
                        `[data-message-key="${CSS.escape(message.key)}"]`,
                      )
                      const quoted =
                        resolveReplyQuote({
                          targetElement: row,
                          cached: activeSelectionRef.current,
                          messageKey: message.key,
                        }) || message.text
                      if (replyThreads?.open(message, quoted)) return
                      setReplyTarget({
                        origin: replyOrigin(message),
                        key: message.key,
                        role: message.role,
                        speaker:
                          message.role === 'user' ? 'You' : selectedAgentName,
                        text: quoted,
                      })
                      composerRef.current?.focus()
                    }}
                    className={message.role === 'user' ? 'w-full justify-end' : undefined}
                  >
                    {message.role === 'assistant' && message.text.trim() ? (
                      <ReadAloudButton
                        text={message.text}
                        agentId={activeChatAgentId}
                        bind={voiceBind}
                      />
                    ) : null}
                    {message.role === 'assistant' && SHOW_MESSAGE_ACTIONS && (
                      <ChatMessageActions
                        text={message.text}
                        onRetry={
                          retryEnabled
                            ? () => {
                                retryCliSession()
                              }
                            : undefined
                        }
                      />
                    )}
                  </MessageRowActions>
                ) : null}
                {message.key === followupSuggestionReplyKey &&
                  liveMessage?.followupSuggestions && chooseGeneratedSuggestion ? (
                    <FollowupSuggestions
                      result={liveMessage.followupSuggestions}
                      onChoose={chooseGeneratedSuggestion}
                    />
                  ) : null}
              </div>
            )
          })}
      </>
    )

    return (
        <div
          className="os-chat-messages space-y-1 flex-1"
          data-testid="chat-messages-container"
          data-load-phase={loadPhase}
        >
        {staleCopy ? (
          <p
            className="os-thread-load-notice"
            data-testid="chat-thread-stale-status"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <span className="loading loading-spinner loading-xs" aria-hidden="true" />
            <span>{THREAD_STALE_LABEL}</span>
          </p>
        ) : null}
        {staleCopyError ? (
          <p
            className="os-thread-load-notice os-thread-load-notice--error"
            data-testid="chat-thread-stale-error"
            role="alert"
          >
            <span>
              Could not refresh this conversation — showing the copy already on screen.
              {hydrateError ? ` ${hydrateError}` : ''}
            </span>
          </p>
        ) : null}
        {loadPhase === 'loading-empty' ? (
          <div
            className="flex h-full min-h-64 flex-col items-center justify-center gap-3 text-center text-base-content/45"
            data-testid="chat-thread-loading"
            role="status"
            aria-live="polite"
            aria-atomic="true"
          >
            <span className="loading loading-spinner loading-md" aria-hidden="true" />
            <p className="text-sm">{THREAD_LOADING_LABEL}…</p>
          </div>
        ) : null}
        {/* A window that is not announced is a truncation. This says how much of the
            transcript is on screen and how much is one click above it, so the
            rows above the window are never simply missing. */}
        {renderWindowStart > 0 ? (
          <p
            className="os-chat-status"
            data-role="status"
            data-testid="transcript-window-status"
            role="status"
          >
            <span>
              Showing the {renderedRowCount} most recent{' '}
              {renderedRowCount === 1 ? 'row' : 'rows'}. {renderWindowStart} earlier{' '}
              {renderWindowStart === 1 ? 'row is' : 'rows are'} above — load them to read the
              rest of this conversation.
            </span>
          </p>
        ) : null}
        {hasEarlierMessages ? (
          <div className="flex w-full justify-center py-2">
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              data-testid="load-earlier-messages"
              // #1793: a control inside the dimmed copy is DISABLED, not
              // clickable-but-confused — the page it would fetch is not the
              // one on screen.
              disabled={loadingEarlierMessages || staleCopy}
              aria-busy={loadingEarlierMessages || staleCopy}
              onClick={handleLoadEarlier}
            >
              {loadingEarlierMessages ? 'Loading earlier messages…' : 'Load earlier messages'}
            </button>
          </div>
        ) : null}
        {blueprintTipKind && !blueprintTipDismissed ? (
          <BlueprintTip kind={blueprintTipKind} onDismiss={handleBlueprintTipDismiss} />
        ) : null}
        {restoreNotice ? (
          <p className="os-chat-status" data-role="status" data-testid="chat-status">
            <span>{restoreNotice}</span>
            {restoreMissingSession && <button type="button" className="btn btn-ghost btn-xs" onClick={restoreMissingSession}>
              Start new chat
            </button>}
          </p>
        ) : null}
        {!hydrateRequiresSignIn && loadPhase === 'error' && (messages?.length ?? 0) === 0 ? (
          <div
            className="flex h-full min-h-64 flex-col items-center justify-center gap-3 text-center text-base-content/70"
            data-testid="chat-hydrate-error"
            role="alert"
          >
            <p className="text-sm font-medium">Could not load this chat</p>
            <p className="max-w-sm text-xs text-base-content/50">{hydrateError}</p>
          </div>
        ) : loadPhase === 'empty' ? (
          <div className="flex h-full min-h-64 flex-col items-center justify-center gap-3 text-center text-base-content/45">
            <p className="text-sm">Message {selectedAgentName}</p>
            {demoMode ? (
              <DemoTourBanner disabled={chipsDisabled} onChoose={chooseSuggestion} />
            ) : showGettingStartedFlow && gettingStartedFlow ? (
              <>
                <p
                  className="max-w-sm text-xs text-base-content/50"
                  data-testid="getting-started-flow"
                >
                  First chat applies getting-started skill{' '}
                  <span className="font-medium text-base-content/70">
                    {gettingStartedFlow.skill}
                  </span>
                  . When to use: {gettingStartedFlow.whenToUse}
                </p>
                <SuggestionChips
                  chips={gettingStartedChips}
                  disabled={chipsDisabled}
                  variant="empty"
                  onChoose={chooseSuggestion}
                />
              </>
            ) : showSupportJourneyChips ? (
              <>
                <p className="max-w-sm text-xs text-base-content/50">
                  Start with a team, or ask how rigs, roles, and harnesses fit — one pane, no
                  Settings maze.
                </p>
                <SuggestionChips
                  chips={supportJourneyChips}
                  disabled={chipsDisabled}
                  variant="empty"
                  onChoose={chooseSuggestion}
                />
              </>
            ) : showApiStarterPrompts && apiStarterPrompts.length > 0 && onInsertStarterPrompt ? (
              <div className="flex flex-col items-center gap-2" data-testid="api-starter-prompts">
                <SuggestionChips chips={apiStarterPrompts} disabled={chipsDisabled} variant="empty" onChoose={onInsertStarterPrompt} />
                {starterPromptNotice ? <p className="max-w-sm text-xs text-warning" role="status" data-testid="starter-prompt-notice">{starterPromptNotice}</p> : null}
              </div>
            ) : null}
          </div>
        ) : (messages?.length ?? 0) === 0 ? null : (
          rowsNode
        )}
        {showCliSessionRecovery ? (
          <CliSessionRecoveryBanner
            onStartFresh={startFreshCliSession}
            onRetry={retryCliSession}
            onClearHistory={clearCliSessionHistory}
            configTarget={cliRecoveryConfigTarget}
            onConfigure={(target: any) => openSettingsSheet({ section: target.section })}
          />
        ) : null}
        {fanOutCards.length > 0 ? (
          <div
            className="os-running-card-stack"
            data-testid="running-card-stack"
            role="status"
            aria-live="polite"
            aria-label="Running agents"
          >
            {fanOutCards.map((card) => (
              <RunningCard
                key={card.key}
                legId={card.legId}
                name={card.name}
                badge={card.badge}
                status={card.status}
                live={card.live}
                href={card.href}
                external={card.external}
                onStop={stopLeg}
              />
            ))}
          </div>
        ) : null}
        {awaitingAssistant && !streamingMessage && fanOutCards.length === 0 && (
          <div
            className="os-chat-message os-chat-message--assistant group/osrow flex flex-col gap-1 items-start my-2"
            role="status"
            aria-live="polite"
            aria-label={workingTip}
          >
            <div className="group/running flex items-center gap-2.5 py-1 px-1" data-testid="agent-row-running">
              {/* #1684: same split as the streaming row — the eye-dots are
                  "waiting on a model response", the badge is "a tool call is
                  in flight". This standalone row is the awaiting-first-token
                  state, so it is dominated by the eye-dots and only badges
                  when the phase signal says a tool is actually running. */}
              {workingIndicator(AWAITING_ROW_KEY)}
              {foregroundTools.length > 1 ? (
                <div className="flex flex-wrap gap-2" data-testid="parallel-foreground-tools">
                  {foregroundTools.map((call) => (
                    <ToolCallPopup key={call.toolId}
                      tool={{ id: call.toolId, name: call.name, status: 'running', backgroundable: call.backgroundable }}
                      onDetach={sendDetachTool ? (toolId: string) => sendDetachTool(toolId) : undefined}
                    />
                  ))}
                </div>
              ) : null}
              {/* #1371: the badge slot hosts the stop control, revealed on
                  hover of EITHER indicator (#1684). Composer stays
                  submit-only (#1096). */}
              {interruptRunningTurn && interruptOffered ? (
                <RunningStopBadge
                  onStop={() => interruptRunningTurn()}
                  onBackground={detachable && sendDetachTool && activeTool?.toolId === detachable.toolId ? () => sendDetachTool(detachable.toolId) : undefined}
                  toolName={activeToolName}
                  title={interruptTitle}
                  revealedExternally={revealKey === AWAITING_ROW_KEY}
                />
              ) : null}
            </div>
          </div>
        )}
        <div ref={listEndRef} />
        </div>

    )
  },
)

export default ChatMessageList


function TeamResults({ run }: { run: NonNullable<ChatMessage['teamRun']> }) {
  const labels = { done: 'Done', error: 'Failed', cancelled: 'Cancelled' }
  return (
    <ul aria-label="Team results" data-team-run={run.batch_id} className="my-1 flex flex-wrap gap-2 text-xs">
      {run.legs.map((leg) => (
        <li key={leg.id} data-worker={leg.id}
          className="max-w-full break-words rounded-lg border border-base-content/15 px-2 py-1">
          {leg.label} · <strong className={leg.status === 'error' ? 'text-error' : ''}>{labels[leg.status]}</strong>
        </li>
      ))}
    </ul>
  )
}
