/**
 * An agent that stopped and asked must be VISIBLE and ANSWERABLE in the chat.
 *
 * The backend reads the request out of opencode's store and gives it its own
 * turn role. These tests drive the real wire row → `chatMessageFromThreadRow` →
 * `ChatMessageList` path and assert on the rendered DOM, because the defect was
 * never in the reader alone: a prompt that is read but not rendered still looks
 * like a seat that went silent.
 *
 * The wire row below is exactly what `thread_load.public_message` emits for a
 * persisted `agent_question` turn, which is the shape that has to survive the
 * round trip — a card that renders on import and vanishes on reload has told
 * the operator the seat is waiting again.
 */
import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { chatMessageFromThreadRow } from '../chatMessages'
import { ChatMessageList } from '../ChatMessageList'
import type { BubbleTheme } from '../../../lib/bubbleTheme'

vi.mock('../../lib/api', () => ({ configuredRemotes: () => [] }))

const stub = (testid: string) =>
  function Stub() {
    return <div data-testid={testid} />
  }

const fn = () => vi.fn(() => undefined)

/** Exactly what the wire emits for an opencode question the seat is blocked on. */
const QUESTION_ROW = {
  role: 'agent_question',
  kind: 'agent_question',
  content: 'What to push: What should I push?',
  ts: '2026-10-01T00:00:00Z',
  question: {
    kind: 'question',
    call_id: 'call_function_j4c8pafkuyr0_1',
    pending: true,
    decline_label: 'Neither of these — skip this and continue',
    questions: [
      {
        question: 'What should I push?',
        header: 'What to push',
        options: [
          { label: 'Put it under version control (Recommended)', description: 'Yes.' },
          { label: 'Leave the remotes alone', description: 'No.' },
        ],
      },
    ],
  },
}

const PERMISSION_ROW = {
  ...QUESTION_ROW,
  content: 'Permission: bash',
  question: {
    kind: 'permission',
    call_id: 'nzz2L9Gn2NmCRS1YA0iuEZpT3x7zLC6',
    pending: true,
    decline_label: 'No — deny and stop',
    questions: [
      {
        question: 'bash',
        header: 'Permission',
        options: [
          { label: 'Yes — allow once', description: '' },
          { label: 'Always allow', description: '' },
        ],
      },
    ],
  },
}

function baseProps(overrides: Record<string, any> = {}) {
  const theme: BubbleTheme = 'speech'
  return {
    AgentAvatar: stub('avatar'),
    ChatMessageActions: stub('msg-actions'),
    ChatMessageBubble: function Bubble({ children, avatar }: any) {
      return (
        <div data-testid="chat-bubble">
          {avatar}
          {children}
        </div>
      )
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
    SubagentFanOutBlock: stub('fanout'),
    SuggestionChips: stub('chips'),
    SummaryBlock: stub('summary-block'),
    SystemPreloadPill: stub('preload'),
    TeammateTaskCard: stub('teammate'),
    ToolCallPopup: stub('tool-popup'),
    SHOW_MESSAGE_ACTIONS: false,
    START_CONTEXT_FROM_HERE_LABEL: 'Context from here',
    agentIdFromBlueprint: (id: string) => id,
    extractThinkingBlock: () => ({}),
    formatGapLabel: (ms: number) => `${Math.round(ms / 1000)}s`,
    formatRateLimitNotice: () => 'rate limited',
    getBubbleTheme: () => ({
      messageLayout: 'bubble',
      actionRowPlacement: 'flow',
      renderNoticeRow: (
        _speaker: string,
        text: string,
        ts?: string,
        key?: string,
      ) => ({ kind: 'legacy', text, ts, key } as const),
    }),
    isStatusRole: (role: string) => role === 'status' || role === 'info' || role === 'system',
    personaForAgentMessage: () => null,
    rawOffsetForMessage: () => -1,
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
    setLastRead: fn(),
    setMessages: fn(),
    setNotice: fn(),
    startFreshCliSession: fn(),
    toggleThinking: fn(),
    interruptRunningTurn: fn(),
    activeChatAgentId: 'cli_agent',
    activeSelectionRef: { current: null },
    agentKind: 'cli',
    awaitingAssistant: false,
    blueprints: [],
    bubbleTheme: theme,
    chipsDisabled: false,
    cliAgents: [],
    cliRecoveryConfigTarget: null,
    composerRef: { current: null },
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
    selectedAgentName: 'CLI',
    selectedBlueprint: 'cli_agent',
    selectedTeam: null,
    showCliSessionRecovery: false,
    showSupportJourneyChips: false,
    skillCatalog: [],
    streamingMessage: null,
    summaryMap: {},
    supportJourneyChips: [],
    teamFromUrl: null,
    threadKey: 'cli_agent',
    threadReady: true,
    voiceBind: null,
    workingTip: 'Thinking…',
    ...overrides,
  }
}

function renderRow(row: unknown, overrides: Record<string, any> = {}) {
  const message = chatMessageFromThreadRow(row as never, 0)
  return {
    message,
    ...render(
      <ChatMessageList
        {...baseProps({
          messages: [message],
          displayItems: [{ kind: 'message', message }],
          ...overrides,
        } as never)}
      />,
    ),
  }
}

describe('an opencode question reaches the transcript as a prompt', () => {
  it('hydrates the payload off the wire row', () => {
    const message = chatMessageFromThreadRow(QUESTION_ROW as never, 0)
    expect(message.agentQuestion).toBeTruthy()
    expect(message.agentQuestion!.callId).toBe('call_function_j4c8pafkuyr0_1')
    expect(message.agentQuestion!.pending).toBe(true)
    expect(message.agentQuestion!.questions[0].header).toBe('What to push')
    // The card owns the prompt text; leaving it on the row would print it twice.
    expect(message.text).toBe('')
  })

  it('renders the card, not a bubble', () => {
    renderRow(QUESTION_ROW)

    expect(screen.getByTestId('agent-question-card')).toBeTruthy()
    expect(screen.getByText('What should I push?')).toBeTruthy()
    // It is NOT a message: no assistant bubble was mounted for this row.
    expect(screen.queryAllByTestId('chat-bubble')).toHaveLength(0)
    expect(screen.queryAllByTestId('chat-status')).toHaveLength(0)
  })

  it('shows the options the agent offered, plus a decline', () => {
    renderRow(QUESTION_ROW)

    expect(screen.getByRole('button', { name: 'Put it under version control (Recommended)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Leave the remotes alone' })).toBeTruthy()
    expect(
      screen.getByRole('button', { name: 'Neither of these — skip this and continue' }),
    ).toBeTruthy()
  })

  it('leaves a refused answer editable without marking the question answered', () => {
    const setThreads = vi.fn()
    renderRow(QUESTION_ROW, { sendText: () => false, setThreads })
    const field = screen.getByLabelText('Answer in your own words')
    fireEvent.change(field, { target: { value: 'keep me' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(setThreads).not.toHaveBeenCalled()
    expect(field).toHaveValue('keep me')
  })

  it('sends the answer to the seat', () => {
    const sendText = vi.fn()
    renderRow(QUESTION_ROW, { sendText })

    fireEvent.click(screen.getByRole('button', { name: 'Leave the remotes alone' }))
    expect(sendText).toHaveBeenCalledWith('Leave the remotes alone')
  })

  it('sends the decline too, so no prompt is a trap', () => {
    const sendText = vi.fn()
    renderRow(QUESTION_ROW, { sendText })

    fireEvent.click(
      screen.getByRole('button', { name: 'Neither of these — skip this and continue' }),
    )
    expect(sendText).toHaveBeenCalledWith('Neither of these — skip this and continue')
  })

  it('renders a pending permission as a permission, not a question', () => {
    renderRow(PERMISSION_ROW)

    expect(screen.getByTestId('agent-question-banner').textContent).toMatch(
      /waiting for your permission/i,
    )
    expect(screen.getByTestId('agent-question-card').dataset.questionKind).toBe('permission')
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'No — deny and stop' })).toBeTruthy()
  })

  it('does not render a card for a row with no question payload', () => {
    // An ordinary assistant turn must be unaffected.
    renderRow({ role: 'assistant', content: 'here is what I found', ts: '2026-10-01T00:00:00Z' })

    expect(screen.queryByTestId('agent-question-card')).toBeNull()
    expect(screen.getByTestId('chat-bubble')).toBeTruthy()
  })
})
