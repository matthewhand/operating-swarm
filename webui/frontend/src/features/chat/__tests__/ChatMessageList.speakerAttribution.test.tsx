/**
 * The transcript renders WHO PRODUCED a row, not the seat you happen to be looking at.
 *
 * Before this, every assistant row in the column drew the *page's* seat: its
 * avatar came from `selectedAgent`, its `agentId` from the current blueprint, and
 * the bubble's speaker name was `selectedAgentName`. On a single seat that is
 * indistinguishable from correct, which is why the gap survived. On a seat graph
 * it is a false statement about every row except the one the operator addressed.
 *
 * The line this adds is a sibling of the bubble, inside the same row, and it is
 * the ONLY place a producer is displayed. Three things follow from that shape and
 * are asserted here rather than described:
 *
 *   1. A row with no producer renders no line at all. Not the page's seat, not
 *      the presenter. `rowAttribution` gates on the producer, so the DOM cannot
 *      grow an element whose content was invented.
 *   2. When the two fields name the same seat, the line is silent — after a
 *      handoff there is nothing to say, and a line on every row is noise.
 *   3. The line never touches the bubble's identity face. #1902 is going to put
 *      a `#` overlay on the avatar to tell two chats with the same agent apart,
 *      and that work needs the avatar slot to stay the conversation's face
 *      rather than becoming a per-row producer. Two rows from the same agent
 *      stay distinguishable through the line, and the avatar is left alone.
 *
 * Index arithmetic is not involved anywhere: a row's own copy carries its own
 * fields, and the render window (#1923) only decides which rows mount. The
 * windowed case below is the guard for that — a row that is the first mounted
 * one, behind a virtual time separator, still names its own producer.
 *
 * FAIL-BEFORE: `rowAttribution` did not exist, the fields were not hydrated, and
 * `ChatMessageList` rendered `selectedAgentName` and the page seat's avatar for
 * every row. Each blank-producer case is therefore paired with a positive case on
 * the same fixture, so a suite that rendered nothing at all could not report
 * itself green.
 */
import { act, render, renderHook, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { MutableRefObject } from 'react'
import { ChatMessageList } from '../ChatMessageList'
import { chatMessageFromThreadRow, type ChatMessage } from '../chatMessages'
import { useChatWsDispatcher } from '../useChatWsDispatcher'
import { parseChatWsMessage } from '../../../lib/chatWs'
import { buildDisplayItems, rawOffsetForMessage } from '../../../lib/chatCompact'
import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { getBubbleTheme } from '../../../lib/bubbleTheme'
import { isStatusRole } from '../../../lib/chatStatus'
import { agentIdFromBlueprint } from '../../../lib/agentChat'
import { resolveReplyQuote } from '../../../lib/bubbleSelection'

vi.mock('../../lib/api', () => ({ configuredRemotes: () => [] }))

const fn = () => vi.fn(() => undefined)

/** The seats on this machine. `codey` is the one the page has selected. */
const SEATS = [
  { id: 'codey', name: 'Codey', object: 'cli.agent', kind: 'cli' },
  { id: 'engineer', name: 'Engineer', object: 'cli.agent', kind: 'cli' },
]

/**
 * The bubble is a stub so the test can see what the row handed it. Its own
 * `data-agent-name` / `data-seat-id` are how "the identity face is still the
 * conversation's" is checked rather than assumed.
 */
function BubbleStub(props: any) {
  return (
    <div
      data-testid="chat-bubble"
      data-agent-name={props.agentName}
      data-seat-id={props.seatId}
      data-avatar={props.avatar ? 'present' : 'absent'}
    >
      {props.text}
      {props.avatar}
    </div>
  )
}

function baseProps(messages: any[], overrides: Record<string, any> = {}) {
  return {
    AgentAvatar: function AvatarStub() {
      return <span data-testid="row-avatar" />
    },
    ChatMessageActions: () => <div data-testid="msg-actions" />,
    ChatMessageBubble: BubbleStub,
    ChatNewRule: () => <div data-testid="new-rule" />,
    CliSessionRecoveryBanner: () => <div data-testid="recovery" />,
    DemoTourBanner: () => <div data-testid="tour" />,
    IrcNoticeLine: () => <div data-testid="irc-notice" />,
    MessageRowActions: () => <div data-testid="row-actions" />,
    PrOpenedCard: () => <div data-testid="pr-card" />,
    QuestionCard: () => <div data-testid="question" />,
    RateLimitStatusLine: () => <div data-testid="rate-limit" />,
    ReadAloudButton: () => <div data-testid="read-aloud" />,
    SubagentFanOutBlock: () => <div data-testid="fanout" />,
    SuggestionChips: () => <div data-testid="chips" />,
    SummaryBlock: () => <div data-testid="summary-block" />,
    SystemPreloadPill: () => <div data-testid="preload" />,
    TeammateTaskCard: () => <div data-testid="teammate" />,
    ToolCallPopup: () => <div data-testid="tool-popup" />,
    SHOW_MESSAGE_ACTIONS: false,
    START_CONTEXT_FROM_HERE_LABEL: 'Context from here',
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
    resolveReplyQuote,
    parseCreatedAtMs: (ts?: string) => (ts ? new Date(ts).getTime() : null),
    attachToolToThread: fn(),
    cacheRowSelection: fn(),
    chooseSuggestion: fn(),
    clearCliSessionHistory: fn(),
    handleBubbleContextMenu: fn(),
    handleContextToHere: fn(),
    handleSaveSummary: fn(),
    handleToggleSummaryContext: fn(),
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
    activeChatAgentId: 'codey',
    activeSelectionRef: { current: null },
    agentKind: 'cli',
    awaitingAssistant: false,
    blueprints: [],
    bubbleTheme: 'simple',
    chipsDisabled: false,
    cliAgents: SEATS,
    cliRecoveryConfigTarget: null,
    composerRef: { current: null },
    configuredRemotes: () => [],
    contextMeta: { start_offset: 0 },
    contextStrategy: 'all',
    conversationId: 'c1',
    demoMode: false,
    displayItems: buildDisplayItems(messages, []),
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
    ...overrides,
  } as any
}

/** One wire row → `ChatMessage`, with nothing stubbed in between. */
function row(fields: Record<string, unknown>, over: Record<string, unknown> = {}) {
  return chatMessageFromThreadRow(
    {
      role: 'assistant',
      content: 'The aggregate is ready.',
      ts: '2026-10-01T00:00:00Z',
      ...fields,
      ...over,
    } as never,
    0,
  )
}

function renderRows(messages: ChatMessage[], overrides: Record<string, any> = {}) {
  return render(<ChatMessageList {...baseProps(messages as any[], overrides)} />)
}

/** What the row's line actually says, or `null` when it says nothing. */
function renderedLine() {
  const line = screen.queryByTestId('row-attribution')
  if (!line) return null
  return {
    text: line.textContent,
    producer: screen.queryByTestId('attribution-producer-name')?.textContent ?? null,
    presenter: screen.queryByTestId('attribution-presenter-name')?.textContent ?? null,
  }
}

describe('a row names the seat that produced it', () => {
  it('names the producer and, when it differs, the presenter as separate fields', () => {
    renderRows([row({ produced_by: 'engineer', speaker_agent_id: 'codey' })])

    const line = renderedLine()
    // Two different seats, so two names, and neither presented as the other's
    // field. A reader who cannot tell them apart cannot use either.
    expect(line?.producer).toBe('Engineer')
    expect(line?.presenter).toBe('Codey')
    expect(line?.text).toContain('Written by')
    expect(line?.text).toContain('Answering as')
  })

  it('stamps the raw ids on the line, so a display name is never the only record', () => {
    // #1902 has to tell two rows from the same agent apart, and a rename must
    // not make two seats indistinguishable. The ids are what stays stable.
    const { container } = renderRows([row({ produced_by: 'engineer', speaker_agent_id: 'codey' })])
    const line = container.querySelector('[data-testid="row-attribution"]')
    expect(line?.getAttribute('data-attribution-producer')).toBe('engineer')
    expect(line?.getAttribute('data-attribution-presenter')).toBe('codey')
  })

  it('says only the producer when the runtime recorded no presenter', () => {
    renderRows([row({ produced_by: 'engineer' })])
    const line = renderedLine()
    expect(line?.producer).toBe('Engineer')
    expect(line?.presenter).toBeNull()
    expect(line?.text).toContain('Written by')
  })

  it('names an unresolvable producer by its id rather than by the seat being looked at', () => {
    // A seat absent from this machine's roster is still a fact about the row.
    // The page's seat is a fact about the page, and swapping one for the other
    // is the defect this line exists to remove.
    renderRows([row({ produced_by: 'retired-seat', speaker_agent_id: 'codey' })])
    const line = renderedLine()
    expect(line?.producer).toBe('retired-seat')
    expect(line?.presenter).toBe('Codey')
  })

  it('is silent when the producer and the presenter are the same seat', () => {
    // After a handoff they coincide: the seat that wrote the row is the seat you
    // are addressed by. Nothing to add, on every such row.
    renderRows([row({ produced_by: 'codey', speaker_agent_id: 'codey' })])
    expect(screen.queryByTestId('row-attribution')).toBeNull()
  })
})

describe('a row with no producer is not given one', () => {
  it('renders no line when only a presenter was recorded', () => {
    // The case the defect returns through. A presenter on its own is exactly the
    // ambiguous reading — a lone name on a row reads as provenance — so the line
    // does not appear at all. "Codey" here is the seat the operator has
    // selected, which is precisely the substitution being refused.
    renderRows([row({ speaker_agent_id: 'codey' })])
    expect(screen.queryByTestId('row-attribution')).toBeNull()
    expect(document.body.textContent).not.toContain('Written by')
    expect(document.body.textContent).not.toContain('Answering as')
  })

  it('renders no line when the row names neither field', () => {
    renderRows([row({})])
    expect(screen.queryByTestId('row-attribution')).toBeNull()
  })

  it('renders no line when the producer is blank rather than absent', () => {
    for (const produced_by of ['', '   ']) {
      const view = renderRows([row({ produced_by, speaker_agent_id: 'codey' })])
      expect(screen.queryByTestId('row-attribution')).toBeNull()
      view.unmount()
    }
  })

  it('renders no line for an operator row, whatever the server sent on it', () => {
    // The wire is untrusted and `chatMessageFromThreadRow` is where it is
    // validated. A producer on a `user` turn is not something the runtime means,
    // and "Written by" above your own message would be nonsense, not a bug.
    renderRows([row({ produced_by: 'engineer', speaker_agent_id: 'codey' }, { role: 'user' })])
    expect(screen.queryByTestId('row-attribution')).toBeNull()
  })
})

describe('the line is a sibling of the DM bubble', () => {
  it('sits beside the bubble and leaves no inline seat face', () => {
    // #1902 puts a `#` overlay on the avatar to separate two chats with the same
    // agent. That work needs the avatar to stay the conversation's face.
    // Asserting the containment here is what keeps the two from colliding.
    const { container } = renderRows([row({ produced_by: 'engineer', speaker_agent_id: 'codey' })])
    const line = container.querySelector('[data-testid="row-attribution"]')
    const bubble = container.querySelector('[data-testid="chat-bubble"]')
    const avatar = container.querySelector('[data-testid="row-avatar"]')

    expect(line?.parentElement).toBe(bubble?.parentElement)
    expect(bubble?.contains(line as Node)).toBe(false)
    expect(avatar).toBeNull()
    // The unproven CLI reply only identifies the conversation seat.
    expect(bubble?.getAttribute('data-agent-name')).toBe('Assistant')
    expect(bubble?.getAttribute('data-seat-id')).toBe('codey')
    expect(bubble?.getAttribute('data-avatar')).toBe('absent')
  })

  it('travels with its own row rather than floating free of one', () => {
    // Two rows from one agent are told apart by the line and by the row it
    // belongs to, so the line has to be inside the row keyed to that turn.
    const message = row({ produced_by: 'engineer', speaker_agent_id: 'codey' })
    const { container } = renderRows([message])
    const line = container.querySelector('[data-testid="row-attribution"]')
    const rowEl = container.querySelector(`[data-message-key="${message.key}"]`)
    expect(rowEl?.contains(line as Node)).toBe(true)
  })
})

describe('the render window and virtual rows do not move an attribution', () => {
  it('names the first mounted row from its own fields, behind a virtual separator', () => {
    // #1923: virtual rows are never in `messages`, so a per-row lookup done by
    // index would be off by however many separators preceded it. Each row reads
    // its own fields and the window only decides which rows mount.
    const hour = 60 * 60 * 1000
    // Two intents live in this fixture, and they are kept apart on purpose.
    //
    // * WHICH rows mount is the render window's business, and is stated by
    //   `renderWindowStart` below.
    // * THAT a long break reaches the screen is the gap between the two mounted
    //   rows -- but the component mints a RULE only for a break that stays inside
    //   one local calendar day. A break crossing the reader's local midnight is
    //   folded into the day heading instead, deliberately
    //   (`ChatMessageList.timeSeparators1923.test.tsx`, "folds the pause into the
    //   day heading instead of a rule").
    //
    // Anchoring the pair to `Date.now()` conflated those intents, and the failure
    // was a premise rather than a threshold: at 01:33 UTC the five-hour pair ran
    // 20:33 -> 01:33 and straddled local midnight, so the pause was carried by
    // the day boundary and `time-separator` was legitimately absent, while the
    // same code under +10:00 (07:33 -> 12:33) minted the rule. Nothing about the
    // gap or the threshold moved here -- it is still five hours, and it is now a
    // same-local-day gap in every zone at every hour of the day.
    //
    // The anchor is 12:00 on the reader's own calendar day, rolled back a day
    // when that is still ahead of the clock, so the newest row is never in the
    // future and the pair can never straddle midnight.
    const midday = new Date()
    midday.setHours(12, 0, 0, 0)
    if (midday.getTime() > Date.now()) midday.setDate(midday.getDate() - 1)
    const at = (hoursAgo: number) => new Date(midday.getTime() - hoursAgo * hour).toISOString()
    const messages: ChatMessage[] = [
      chatMessageFromThreadRow(
        { role: 'assistant', content: 'above the window', ts: at(30), produced_by: 'engineer' } as never,
        0,
      ),
      chatMessageFromThreadRow({ role: 'user', content: 'go on', ts: at(30) } as never, 1),
      chatMessageFromThreadRow(
        {
          role: 'assistant',
          content: 'windowed row',
          ts: at(5),
          produced_by: 'engineer',
          speaker_agent_id: 'codey',
        } as never,
        2,
      ),
      chatMessageFromThreadRow(
        { role: 'assistant', content: 'after the gap', ts: at(0), produced_by: 'codey', speaker_agent_id: 'codey' } as never,
        3,
      ),
    ]
    const { container } = renderRows(messages, { renderWindowStart: 2 })

    // The row above the window is not mounted, so it cannot be the one speaking.
    const keys = Array.from(container.querySelectorAll('[data-message-key]')).map((node) =>
      node.getAttribute('data-message-key'),
    )
    expect(keys).toEqual([messages[2].key, messages[3].key])

    // A five-hour gap falls inside the window, so a virtual time separator is on
    // screen: the interleaved walk that mints it must not have shifted which row
    // owns the line, nor turned the newest row's agreeing pair into a line.
    expect(container.querySelectorAll('[data-testid="time-separator"]').length).toBeGreaterThan(0)

    const lines = Array.from(container.querySelectorAll('[data-testid="row-attribution"]'))
    expect(lines).toHaveLength(1)
    const line = lines[0]
    expect(line.getAttribute('data-attribution-producer')).toBe('engineer')
    expect(line.textContent).toContain('Engineer')
    expect(line.textContent).toContain('Codey')
    expect(line.closest('[data-message-key]')?.getAttribute('data-message-key')).toBe(
      messages[2].key,
    )
  })
})

describe('a live frame and a rehydrated row agree', () => {
  /** The dispatcher, wired to one thread, the way the page wires it. */
  function dispatchLive() {
    const threads: { current: Record<string, ChatMessage[]> } = { current: { codey: [] } }
    const setThreads = (updater: unknown) => {
      const prev = threads.current
      threads.current =
        typeof updater === 'function'
          ? (updater as (v: Record<string, ChatMessage[]>) => Record<string, ChatMessage[]>)(prev)
          : (updater as Record<string, ChatMessage[]>)
    }
    const notifyCtxRef = {
      current: { agentId: 'codey', agentName: 'Codey', agentKind: 'cli', blueprintId: 'codey' },
    } as MutableRefObject<{
      agentId: string | null
      agentName: string
      agentKind: string
      blueprintId: string
    }>
    const hook = renderHook(() =>
      useChatWsDispatcher({
        activeChatAgentId: 'codey',
        attachQuestionToThread: vi.fn(),
        attachToolToThread: vi.fn(),
        sendToolDecision: vi.fn(),
        threadKey: 'codey',
        useSuggestions: false,
        seatUnread: false,
        pinnedToBottomRef: { current: true },
        setContextUsage: vi.fn(),
        setAgentTurns: vi.fn(),
        setFanOutLegs: vi.fn(),
        setAuxTasks: vi.fn(),
        setSuggestionChips: vi.fn(),
        setThreads: setThreads as never,
        setUnreadIds: vi.fn(),
        selectedBlueprint: 'codey',
        userKeyCounterRef: { current: 0 },
        notifyCtxRef,
      }),
    )
    return {
      send: (event: ReturnType<typeof parseChatWsMessage>) => {
        act(() => {
          hook.result.current(event)
        })
      },
      threads,
    }
  }

  function finalFrame(attributes: string) {
    return `<div id="message-response-live"${attributes} hx-swap-oob="true" class="assistant-message">streamed in</div>`
  }

  it('puts the producer and presenter the frame carried onto the row it renders', () => {
    const { send, threads } = dispatchLive()
    send(parseChatWsMessage(finalFrame(' data-produced-by="engineer" data-speaker-agent-id="codey"')))
    renderRows(threads.current.codey)

    const line = renderedLine()
    expect(line?.producer).toBe('Engineer')
    expect(line?.presenter).toBe('Codey')
  })

  it('leaves a live row with no producer unsaid, the same as a rehydrated one', () => {
    // A live row and a reloaded row reading differently is the bug: the reader
    // would learn to trust the line and then be handed a producer by the reload
    // path alone.
    const { send, threads } = dispatchLive()
    send(parseChatWsMessage(finalFrame('')))
    renderRows(threads.current.codey)
    expect(screen.queryByTestId('row-attribution')).toBeNull()
    expect(document.body.textContent).not.toContain('Written by')
  })

  it('leaves the keys off the live row when the frame named nobody', () => {
    // The wire contract is that a blank value OMITS the key. A row carrying
    // `producedBy: ''` would satisfy a truthiness check here while still being
    // something for a renderer to resolve.
    const { send, threads } = dispatchLive()
    send(parseChatWsMessage(finalFrame(' data-produced-by="  " data-speaker-agent-id=""')))
    const live = threads.current.codey[0]
    expect('producedBy' in live).toBe(false)
    expect('speakerAgentId' in live).toBe(false)
  })
})
