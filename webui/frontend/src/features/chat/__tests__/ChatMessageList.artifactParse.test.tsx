/**
 * The transcript row and the bubble ask the same question of the same turn.
 *
 * The row asks "does this turn carry a thinking block?" so it can decide the
 * reaction button; the bubble asks for the cleaned body. Both answers come
 * from one parse, and a settled turn is not re-parsed when the list re-renders
 * for an unrelated reason.
 *
 * FAIL-BEFORE: the row and the bubble each parsed the turn, so a single row
 * cost two parses and every re-render of the list cost one parse per row.
 */
import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../lib/messageArtifacts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/messageArtifacts')>()
  return { ...actual, extractThinkingBlock: vi.fn(actual.extractThinkingBlock) }
})

import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { __resetMessageArtifactsMemoForTests } from '../../../lib/messageArtifactsMemo'
import { ChatMessageBubble } from '../../../components/ChatMessageBubble'
import { ChatMessageList } from '../ChatMessageList'

const parse = extractThinkingBlock as unknown as ReturnType<typeof vi.fn>
const parseCalls = () => parse.mock.calls.length
const parsedTexts = () => parse.mock.calls.map((call) => call[0])

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

function turn(index: number, text: string) {
  return {
    key: `turn-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    text,
    streaming: false,
  }
}

function baseProps(overrides: Record<string, any> = {}) {
  return {
    AgentAvatar: stub('avatar'),
    ChatMessageActions: stub('msg-actions'),
    ChatMessageBubble,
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
    agentIdFromBlueprint: (id: string) => id,
    formatGapLabel: (ms: number) => `${Math.round(ms / 1000)}s`,
    formatRateLimitNotice: () => 'rate limited',
    getBubbleTheme: () => ({ messageLayout: 'bubble', actionRowPlacement: 'flow' }),
    isStatusRole: () => false,
    personaForAgentMessage: () => null,
    themeUsesIrcGutter: () => false,
    editedAgentLabel: ({ name }: any) => name || '',
    settingsTargetForProvider: () => ({ section: 'llm', providerId: '' }),
    resolveReplyQuote: () => null,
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
    bubbleTheme: 'speech',
    chipsDisabled: false,
    cliAgents: [],
    cliRecoveryConfigTarget: null,
    composerRef: { current: null },
    configuredRemotes: () => [],
    contextMeta: { start_offset: 0 },
    contextStrategy: 'all',
    conversationId: 'c1',
    demoMode: false,
    displayItems: [],
    editingKey: null,
    expandedThinkingKeys: new Set<string>(),
    hiddenSummaryIds: [],
    hiddenMessageKeys: [],
    hydrateError: null,
    isApiAgent: false,
    isHerdrSeat: false,
    lastUserTextRef: { current: '' },
    listEndRef: { current: null },
    messages: [],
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
    workingTip: 'Thinking…',
    ...overrides,
  } as any
}

function withDisplayItems(messages: any[]) {
  return messages.map((message) => ({ kind: 'message' as const, message }))
}

beforeEach(() => {
  __resetMessageArtifactsMemoForTests()
  parse.mockClear()
})

describe('the row and the bubble share one parse of a turn', () => {
  it('parses a single turn once, even though two components read it', () => {
    const messages = [turn(0, '┃ Build ╹▀▀▀▀ 12% ctrl+p commands\nThe deploy is green.')]
    render(
      <ChatMessageList
        {...baseProps({ messages, displayItems: withDisplayItems(messages) })}
      />,
    )
    expect(parsedTexts()).toEqual([messages[0].text])
  })

  it('parses each settled turn once and never again across re-renders', () => {
    const messages = [
      turn(0, 'First question.'),
      turn(1, '┃ Build ╹▀▀▀▀ 12% ctrl+p commands\nFirst answer.'),
      turn(2, 'Second question.'),
      turn(3, '<think>weighing options</think>Second answer.'),
    ]
    const props = baseProps({ messages, displayItems: withDisplayItems(messages) })
    const view = render(<ChatMessageList {...props} />)
    expect(parseCalls()).toBe(messages.length)

    // Three re-renders that change nothing about the transcript — the shape of
    // an unrelated state change, a tick, a re-render caused by a sibling.
    for (const nowMs of [1, 2, 3]) {
      view.rerender(<ChatMessageList {...props} nowMs={nowMs} />)
    }
    expect(parseCalls()).toBe(messages.length)
  })

  it('re-parses only the turn whose text changed', () => {
    // A settled turn, so the bubble's derived text is the row's text and the
    // two readers share one record. (A streaming row is two distinct strings by
    // construction — the raw text and the rendered partial — so it is one parse
    // each, which is the floor rather than a leak.)
    const settled = '┃ Build ╹▀▀▀▀ 12% ctrl+p commands\nA settled answer.'
    const initial = [turn(0, 'A question.'), turn(1, settled)]
    const view = render(
      <ChatMessageList
        {...baseProps({ messages: initial, displayItems: withDisplayItems(initial) })}
      />,
    )
    expect(parseCalls()).toBe(2)

    const edited = '┃ Build ╹▀▀▀▀ 12% ctrl+p commands\nA settled answer, corrected.'
    const next = [turn(0, 'A question.'), turn(1, edited)]
    view.rerender(
      <ChatMessageList {...baseProps({ messages: next, displayItems: withDisplayItems(next) })} />,
    )

    // The question is untouched, so it was not re-read; the edited answer is a
    // new string, so it was.
    expect(parseCalls()).toBe(3)
    expect(parsedTexts()).toEqual(['A question.', settled, edited])
  })
})
