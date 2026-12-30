/**
 * Turn addressing in the transcript is one pass, not one walk per row.
 *
 * The row loop needs three things about the turn it is drawing: where the row
 * sits in `messages` (edit and reaction address by index), a live copy of the
 * row (fan-out and PR cards read the latest payload), and the turn's raw offset
 * (compress-to-here and the "context starts here" marker). Asking for each one
 * by key meant walking the whole array once per rendered row, which is
 * quadratic in the length of the conversation and is re-paid on every streamed
 * token.
 *
 * A key that appears twice is the trap in replacing a scan with a map: a scan
 * stops at the FIRST match, `map.set` keeps the LAST. These cases use the real
 * scan as the oracle and assert the rendered result still agrees with it.
 *
 * FAIL-BEFORE: `rawOffsetForMessage` was called once per row per use — 4000
 * calls for 2000 rows. Hoisted, it is not called at all by the list.
 */
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { rawOffsetForMessage } from '../../../lib/chatCompact'
import { ChatMessageList } from '../ChatMessageList'

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

function baseProps(overrides: Record<string, any> = {}) {
  return {
    AgentAvatar: stub('avatar'),
    ChatMessageActions: stub('msg-actions'),
    ChatMessageBubble: stub('bubble'),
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
    extractThinkingBlock: () => ({}),
    formatGapLabel: (ms: number) => `${Math.round(ms / 1000)}s`,
    formatRateLimitNotice: () => 'rate limited',
    getBubbleTheme: () => ({
      messageLayout: 'bubble',
      actionRowPlacement: 'flow',
      // A status row goes through the notice path; anything that is not a
      // gutter line falls back to the plain status line.
      renderNoticeRow: (speaker: string, text: string, ts?: string, rowKey?: string) => ({
        kind: 'notice',
        speaker,
        text,
        ts,
        rowKey,
      }),
    }),
    isStatusRole: (role: string) => role === 'status',
    personaForAgentMessage: () => null,
    rawOffsetForMessage,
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

function turn(index: number, text: string, role = 'assistant') {
  return { key: `turn-${index}`, role, text, streaming: false }
}

function withDisplayItems(messages: any[]) {
  return messages.map((message) => ({ kind: 'message' as const, message }))
}

const rowFor = (key: string) => document.querySelector<HTMLDivElement>(`[data-message-key="${key}"]`)!

describe('the row loop does not walk the transcript per row', () => {
  it('does not call the per-key scan at all, at 2000 rows', () => {
    const messages = Array.from({ length: 2000 }, (_, i) => turn(i, `turn ${i}`))
    // The real scan, wrapped in a counter. The list must not need it: the
    // offsets come from one pass over `messages` instead.
    const scan = vi.fn(rawOffsetForMessage)

    render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          rawOffsetForMessage: scan,
        })}
      />,
    )

    expect(document.querySelectorAll('[data-message-key]')).toHaveLength(2000)
    // Before: two calls per row. Hoisted out of the loop, it is not used at all.
    expect(scan).not.toHaveBeenCalled()
  })

  it('still renders every row', () => {
    const messages = Array.from({ length: 200 }, (_, i) => turn(i, `turn ${i}`))
    render(
      <ChatMessageList
        {...baseProps({ messages, displayItems: withDisplayItems(messages) })}
      />,
    )
    const rows = document.querySelectorAll('[data-message-key]')
    expect(rows).toHaveLength(200)
    expect(rows[0]).toHaveAttribute('data-message-key', 'turn-0')
    expect(rows[199]).toHaveAttribute('data-message-key', 'turn-199')
  })
})

describe('the marker lands on the turn the scan says it does', () => {
  it('places it on the one row whose raw offset matches the context start', () => {
    // Status rows are skipped by the raw-offset count, so the offsets here are
    // not the same as the indices.
    const messages: any[] = [
      { key: 'q0', role: 'user', text: 'q0', streaming: false },
      { key: 'hop', role: 'status', text: 'hopped', streaming: false },
      { key: 'a0', role: 'assistant', text: 'a0', streaming: false },
      { key: 'q1', role: 'user', text: 'q1', streaming: false },
      { key: 'a1', role: 'assistant', text: 'a1', streaming: false },
    ]
    // Offsets: q0 → 0, a0 → 1, q1 → 2, a1 → 3. 'hop' has none.
    const start = rawOffsetForMessage(messages, 'a1')
    expect(start).toBe(3)

    render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          contextMeta: { start_offset: start },
        })}
      />,
    )

    const marked = screen.getAllByTestId('context-starts-here')
    expect(marked).toHaveLength(1)
    expect(marked[0].closest('[data-message-key]')).toBe(rowFor('a1'))
  })

  it('resolves a duplicated key to the FIRST occurrence, as a scan does', () => {
    // 'dup' appears at raw offsets 1 and 4. A map built with a bare `set` would
    // answer 4 and hang the marker on the second row; the scan answers 1.
    const messages: any[] = [
      { key: 'q0', role: 'user', text: 'q0', streaming: false },
      { key: 'dup', role: 'assistant', text: 'first copy', streaming: false },
      { key: 'q1', role: 'user', text: 'q1', streaming: false },
      { key: 'a1', role: 'assistant', text: 'a1', streaming: false },
      { key: 'dup', role: 'assistant', text: 'second copy', streaming: false },
    ]
    const first = rawOffsetForMessage(messages, 'dup')
    const secondIfLastWon = 4
    expect(first).toBe(1)
    expect(secondIfLastWon).not.toBe(first)

    const { unmount } = render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          contextMeta: { start_offset: first },
        })}
      />,
    )
    // Both rows carry the key, so both resolve to the same first offset and
    // both are marked — which is exactly what the scan did before.
    const rows = Array.from(document.querySelectorAll('[data-message-key]'))
    expect(rows.map((row) => row.getAttribute('data-message-key'))).toEqual([
      'q0',
      'dup',
      'q1',
      'a1',
      'dup',
    ])
    const marked = screen.getAllByTestId('context-starts-here')
    expect(marked).toHaveLength(2)
    expect(marked[0].closest('[data-message-key]')).toBe(rows[1])
    expect(marked[1].closest('[data-message-key]')).toBe(rows[4])
    unmount()

    // The offset the LAST occurrence would have produced must NOT be honoured:
    // no row renders the marker, because the scan says the key is turn 1.
    render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          contextMeta: { start_offset: secondIfLastWon },
        })}
      />,
    )
    expect(screen.queryByTestId('context-starts-here')).toBeNull()
  })

  it('shows no marker when no turn carries the context start offset', () => {
    const messages = [turn(0, 'q0', 'user'), turn(1, 'a0')]
    render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          contextMeta: { start_offset: 99 },
        })}
      />,
    )
    expect(screen.queryByTestId('context-starts-here')).toBeNull()
  })
})

describe('a row addresses the turn by its index in the transcript', () => {
  it('saves an edit against the first index the key appears at', () => {
    const messages: any[] = [
      { key: 'q0', role: 'user', text: 'q0', streaming: false },
      { key: 'dup', role: 'assistant', text: 'first copy', streaming: false },
      { key: 'q1', role: 'user', text: 'q1', streaming: false },
      { key: 'dup', role: 'assistant', text: 'second copy', streaming: false },
    ]
    const saveEditedMessage = vi.fn(() => undefined)

    function Bubble({ text, editing, onSaveEdit }: any) {
      return (
        <div>
          <span>{text}</span>
          {editing ? (
            <button type="button" data-testid="save" onClick={() => onSaveEdit('edited')}>
              save
            </button>
          ) : null}
        </div>
      )
    }

    render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          saveEditedMessage,
          editingKey: 'dup',
          messagesEditable: true,
          ChatMessageBubble: Bubble,
        })}
      />,
    )

    // Every 'dup' row is in edit mode (the key is what the editor keys on), so
    // both save buttons address the same turn — and that turn is the first one.
    const saves = screen.getAllByTestId('save')
    expect(saves).toHaveLength(2)
    saves.forEach((button) => button.click())
    expect(saveEditedMessage).toHaveBeenCalledTimes(2)
    for (const call of saveEditedMessage.mock.calls) {
      expect(call).toEqual([1, 'edited'])
    }
  })
})

/**
 * The row loop's own handlers, and the two reads that came out of `messages`
 * rather than out of the item. Nothing here was reimplemented — the point is
 * that hoisting the lookups did not detach a handler or lose a live payload.
 */
describe('row handlers still fire, and the live copy is still found', () => {
  function RowActionsStub(props: any) {
    return (
      <div>
        <button type="button" data-testid="start-edit" onClick={props.onStartEdit} />
        <button type="button" data-testid="reply" onClick={props.onReply} />
        <button
          type="button"
          data-testid="compress-here"
          onClick={props.onCompressToHere}
        />
        <button
          type="button"
          data-testid="toggle-thinking"
          onClick={props.onToggleThinking}
        />
      </div>
    )
  }

  const messages: any[] = [
    { key: 'q0', role: 'user', text: 'q0', streaming: false },
    { key: 'a0', role: 'assistant', text: 'a0', streaming: false },
  ]

  function renderRows(overrides: Record<string, any> = {}) {
    return render(
      <ChatMessageList
        {...baseProps({
          messages,
          displayItems: withDisplayItems(messages),
          MessageRowActions: RowActionsStub,
          ...overrides,
        })}
      />,
    )
  }

  it('renders the fan-out block from the live copy of the row', () => {
    const withFanOut: any[] = [
      messages[0],
      {
        ...messages[1],
        subagentLifecycle: {
          kind: 'subagent_lifecycle',
          ids: ['child-1'],
          names: ['Child 1'],
          phase: 'completed',
          parentAgentId: 'codey',
        },
      },
    ]
    renderRows({ messages: withFanOut, displayItems: withDisplayItems(withFanOut) })
    // The subagent lifecycle line replaces the bubble for that row.
    expect(screen.getByTestId('subagent-lifecycle-line')).toBeInTheDocument()
  })

  it('renders the PR card from the live copy of the row', () => {
    const withPr: any[] = [
      messages[0],
      {
        ...messages[1],
        prOpened: { opener: { agentId: 'codey', name: 'Codey' } },
      },
    ]
    renderRows({ messages: withPr, displayItems: withDisplayItems(withPr) })
    expect(screen.getByTestId('pr-card')).toBeInTheDocument()
  })

  it('fires the row mouse and context-menu handlers', () => {
    const handleBubbleContextMenu = vi.fn()
    const cacheRowSelection = vi.fn()
    renderRows({ handleBubbleContextMenu, cacheRowSelection })

    const row = rowFor('a0')
    fireEvent.contextMenu(row)
    expect(handleBubbleContextMenu).toHaveBeenCalledTimes(1)
    expect(handleBubbleContextMenu.mock.calls[0][1]).toBe(messages[1])

    fireEvent.mouseUp(row)
    expect(cacheRowSelection).toHaveBeenCalledTimes(1)
    expect(cacheRowSelection.mock.calls[0][0]).toBe('a0')
  })

  it('keeps the right-button guard on the row', () => {
    renderRows()
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })
    rowFor('a0').dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)

    const leftClick = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
    rowFor('a0').dispatchEvent(leftClick)
    expect(leftClick.defaultPrevented).toBe(false)
  })

  it('fires the row-action callbacks with the right turn', () => {
    const setEditingKey = vi.fn()
    const setReplyTarget = vi.fn()
    const handleContextToHere = vi.fn()
    const toggleThinking = vi.fn()
    renderRows({ setEditingKey, setReplyTarget, handleContextToHere, toggleThinking })

    const rows = Array.from(document.querySelectorAll('[data-message-key]'))
    const assistantRow = rows[1] as HTMLElement

    fireEvent.click(within(assistantRow).getByTestId('start-edit'))
    expect(setEditingKey).toHaveBeenCalledWith('a0')

    fireEvent.click(within(assistantRow).getByTestId('reply'))
    expect(setReplyTarget).toHaveBeenCalledTimes(1)
    expect(setReplyTarget.mock.calls[0][0]).toMatchObject({ key: 'a0', role: 'assistant' })

    fireEvent.click(within(assistantRow).getByTestId('compress-here'))
    expect(handleContextToHere).toHaveBeenCalledWith(messages[1])

    fireEvent.click(within(assistantRow).getByTestId('toggle-thinking'))
    expect(toggleThinking).toHaveBeenCalledWith('a0')
  })
})
