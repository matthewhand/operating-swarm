/**
 * #1274 — timeline markers render as centered status chrome between messages.
 *
 * Contracts:
 * - Day markers and resumed dividers render from `ts` alone (no persistence).
 * - Status rows never carry markers.
 * - Markers are virtual: message rows keep their keys/indices, so turn-index
 *   math (edit/resend/reactions) is untouched.
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { isStatusRole } from '../../../lib/chatStatus'
import { getBubbleTheme } from '../../../lib/bubbleTheme'
import { rawOffsetForMessage } from '../../../lib/chatCompact'
import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { agentIdFromBlueprint } from '../../../lib/agentChat'

vi.mock('../../lib/api', () => ({
  configuredRemotes: () => [],
}))

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

function baseProps(messages: any[], displayItems?: any[]) {
  return {
    // Injected components (the #856 extraction passes them down).
    AgentAvatar: stub('avatar'),
    ChatMessageActions: stub('msg-actions'),
    ChatMessageBubble: function Bubble({ text }: any) {
      return <div data-testid="bubble">{text}</div>
    },
    ChatNewRule: stub('new-rule'),
    CliSessionRecoveryBanner: stub('recovery'),
    DemoTourBanner: stub('tour'),
    IrcNoticeLine: stub('irc-notice'),
    MessageRowActions: stub('row-actions'),
    PrOpenedCard: stub('pr-card'),
    QuestionCard: stub('question'),
    RateLimitStatusLine: stub('rate-limit'),
    ReadAloudButton: stub('read-aloud'),
    SuggestionChips: stub('chips'),
    SummaryBlock: stub('summary-block'),
    SystemPreloadPill: stub('preload'),
    TeammateTaskCard: stub('teammate'),
    ToolCallPopup: stub('tool-popup'),
    SubagentFanOutBlock: stub('fanout'),
    SHOW_MESSAGE_ACTIONS: false,
    START_CONTEXT_FROM_HERE_LABEL: 'Context from here',
    // lib helpers (real implementations — pin behaviour, not wiring).
    agentIdFromBlueprint,
    extractThinkingBlock,
    getBubbleTheme,
    isStatusRole,
    personaForAgentMessage: () => null,
    rawOffsetForMessage,
    themeUsesIrcGutter: () => false,
    editedAgentLabel: ({ name }: any) => name || '',
    formatGapLabel: (ms: number) => `${Math.round(ms / 1000)}s`,
    formatRateLimitNotice: () => 'rate limited',
    settingsTargetForProvider: () => ({ section: 'llm', providerId: '' }),
    resolveReplyQuote: () => null,
    parseCreatedAtMs: (ts?: string) => (ts ? new Date(ts).getTime() : null),
    // callbacks
    attachToolToThread: fn(),
    cacheRowSelection: fn(),
    chooseSuggestion: fn(),
    clearCliSessionHistory: fn(),
    handleBubbleContextMenu: fn(),
    handleContextToHere: fn(),
    handleSaveSummary: fn(),
    onResendSend: fn(),
    jumpToPrOpener: fn(),
    openSettingsSheet: fn(),
    rememberAlwaysAllow: fn(),
    retryCliSession: fn(),
    saveEditedMessage: fn(),
    sendQuestionAnswer: fn(),
    sendText: fn(),
    sendToolDecision: fn(),
    setEditingKey: fn(),
    setHiddenMessageKeys: fn(),
    setHiddenSummaryIds: fn(),
    setOpenSkillName: fn(),
    setRawResponseModalText: fn(),
    setReplyTarget: fn(),
    setThreads: fn(),
    startFreshCliSession: fn(),
    toggleThinking: fn(),
    interruptRunningTurn: fn(),
    // state/data
    activeChatAgentId: 'codey',
    activeSelectionRef: { current: null },
    agentKind: 'cli',
    awaitingAssistant: false,
    blueprints: [],
    bubbleTheme: 'simple',
    chipsDisabled: false,
    cliAgents: [],
    cliRecoveryConfigTarget: null,
    composerRef: { current: null },
    configuredRemotes: () => [],
    contextMeta: { start_offset: 0 },
    contextStrategy: 'all',
    conversationId: 'c1',
    demoMode: false,
    displayItems: displayItems ?? messages.map((message) => ({ kind: 'message', message })),
    editingKey: null,
    expandedThinkingKeys: new Set<string>(),
    hiddenSummaryIds: [],
    hiddenMessageKeys: [],
    hydrateError: null,
    isApiAgent: false,
    isHerdrSeat: false,
    lastUserTextRef: { current: '' },
    listEndRef: { current: null },
    messages,
    messagesEditable: false,
    newBeforeKey: null,
    nowMs: Date.now(),
    remotesListQuery: { data: [] },
    restoreNotice: null,
    selectedAgent: null,
    selectedAgentName: 'Codey',
    selectedBlueprint: 'codey',
    selectedTeam: null,
    showCliSessionRecovery: false,
    showSupportJourneyChips: false,
    skillCatalog: [],
    streamingMessage: null,
    summaryMap: {},
    supportJourneyChips: [],
    teamFromUrl: null,
    threadKey: 'codey',
    threadReady: true,
    voiceBind: null,
    workingTip: null,
  } as any
}

const DAY_A = '2026-09-25T22:10:00'
const DAY_B = '2026-09-26T08:30:00'

function row(role: 'user' | 'assistant', ts: string, text: string) {
  return { key: `${role}-${ts}-${text}`, role, ts, text, streaming: false }
}

describe('#1274 timeline markers in the transcript', () => {
  it('renders a day divider where the calendar day changes', () => {
    const messages = [
      row('user', DAY_A, 'evening question'),
      row('assistant', DAY_A, 'evening answer'),
      row('user', DAY_B, 'morning question'),
    ]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    const markers = screen.getAllByTestId('timeline-marker')
    // One, not two. This suite used to expect the opener's day marker as well,
    // and the operator reported that heading as jarring: `--Today--` above the
    // first message of a freshly opened chat, dividing nothing. What replaced it
    // is the requirement — the calendar-day change is still marked, and it sits
    // above the row that changed day, which has rows above it.
    expect(markers).toHaveLength(1)
    expect(markers[0]).toHaveAttribute('data-marker-kind', 'day')
    // Position, not just presence: the divider belongs to the morning row, which
    // has rows above it.
    //
    // RESTATED: this used to assert TWO rows above that message — `kids[morning-2]`
    // was the day marker and `kids[morning-1]` a `time-separator`, described as "two
    // different facts … in the order the walk emits them". The operator reported
    // the pair as redundant chrome: a day heading immediately followed by a
    // full-width divider. They describe ONE silence, so they are one row now, and
    // it is the day boundary that survives because it is the only place the
    // transcript says which calendar day a row is on. What the assertion still
    // protects is unchanged: the day change is still marked, it still sits directly
    // above the row that changed day, and it still carries the pause.
    const list = container.querySelector('[data-testid="chat-messages-container"]') as HTMLElement
    const kids = Array.from(list.children)
    const morning = kids.findIndex((child) => child.textContent?.includes('morning question'))
    expect(kids[morning - 1]).toBe(markers[0])
    expect(markers[0]).toHaveAttribute('data-pause-ms')
    // And no second rule is left where the first one used to be.
    expect(kids[morning - 2].getAttribute('data-testid')).not.toBe('time-separator')
    // The transcript opens with a message, not with a divider.
    expect(kids[0].getAttribute('data-message-key')).not.toBeNull()
    // Both real bubbles still render.
    expect(screen.getByText('evening question')).toBeInTheDocument()
    expect(screen.getByText('morning question')).toBeInTheDocument()
  })

  it('marks a same-day gap once, without touching message rows', () => {
    // This used to assert a `resumed` divider reading `Resumed HH:MM`. The
    // gap-marking requirement changed: a long break is now stated as a
    // duration — which #2053 then stopped stating in pixels, because the day
    // heading above it already said which day the conversation was on. The 2h
    // resume divider is a strict subset of the same event (2h > 1h), so both
    // would render for one silence: two dividers in one gap. The duration
    // separator claims it instead, and now says it in its accessible name.
    //
    // What this still pins: the gap IS marked by exactly one divider, message
    // rows keep their identity for turn-index math, and the resumed divider does
    // not stack on top of the separator.
    const messages = [
      row('user', '2026-09-26T08:00:00', 'morning ping'),
      row('assistant', '2026-09-26T08:00:05', 'quick answer'),
      row('user', '2026-09-26T14:32:00', 'back again'),
    ]
    render(<ChatMessageList {...baseProps(messages)} />)
    // No opener marker any more, so the only divider is the one for the gap.
    expect(screen.queryAllByTestId('timeline-marker')).toHaveLength(0)
    const dividers = screen.getAllByTestId('time-separator')
    expect(dividers).toHaveLength(1)
    // #2053: no visible text on the row, and the duration survives as the name
    // a screen reader announces — 6h31m55s rounds down to 6 hours, as before.
    expect(dividers[0].textContent).toBe('')
    expect(dividers[0]).toHaveAttribute('aria-label', 'Conversation paused for 6 hours')
    expect(screen.queryByText(/^Resumed /)).toBeNull()
    // Message rows keep their identity for turn-index math.
    expect(document.querySelector('[data-message-key]')).not.toBeNull()
  })

  it('renders no markers at all within one afternoon', () => {
    // This used to assert exactly ONE marker — the opener's. With the opener
    // gone, a conversation that never leaves the afternoon carries no divider,
    // which is the operator's requirement rather than a weaker version of the
    // old claim: the first message is the whole transcript, and there is nothing
    // for a heading to divide.
    const messages = [
      row('user', '2026-09-26T13:00:00', 'hi'),
      row('assistant', '2026-09-26T13:00:20', 'hello'),
    ]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(screen.queryAllByTestId('timeline-marker')).toHaveLength(0)
    expect(screen.queryAllByTestId('time-separator')).toHaveLength(0)
    // Not merely "no divider of these two kinds": the container's rows are the
    // two messages and nothing else, so there is no chrome row of any shape
    // sitting at the top of a freshly opened conversation.
    const list = container.querySelector('[data-testid="chat-messages-container"]') as HTMLElement
    // Every child is a message row except the scroll-anchor sentinel the list
    // renders last. Counted rather than filtered on a selector that could also
    // match chrome: the claim is that the transcript's own children ARE its
    // turns, with no divider row among them at any position.
    const keyed = Array.from(list.children).filter((child) =>
      child.hasAttribute('data-message-key'),
    )
    expect(keyed).toHaveLength(messages.length)
    expect(
      Array.from(list.children).filter(
        (child) => !child.hasAttribute('data-message-key') && child.children.length === 0,
      ),
    ).toHaveLength(1)
  })
})
