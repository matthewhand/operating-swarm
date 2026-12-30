/**
 * The render window: a bound on what the transcript MOUNTS, never on what the
 * transcript HOLDS.
 *
 * The list is given `renderWindowStart` — the absolute index of the oldest row
 * it may mount — and mounts everything from there to the newest. Rows above it
 * stay in the parent's `messages` and come back one page at a time through the
 * "Load earlier messages" control, so the window is a bound on DOM rather than a
 * truncation of history.
 *
 * The offset maps are the reason this is safe. A row resolves its live copy and
 * its raw offset through maps built from the WHOLE `messages` array, so a row
 * that is the third mounted one still reports its position in the full
 * transcript — which is the number "compress to here" and "context starts here"
 * send to the provider. If the window ever leaked into that math, culling would
 * silently act on a shorter transcript, and the guard here would fail.
 *
 * FAIL-BEFORE: `renderWindowStart` did not exist. Every row mounted regardless,
 * so the capped-count cases below mounted all ten, the day markers anchored to
 * the top of the whole list instead of the top of the window, a summary whose
 * rows were all hidden above the window still rendered its block, and a reveal
 * that grew the rendered block without growing `messages` restored no scroll
 * anchor at all.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { ChatMessageBubble } from '../../../components/ChatMessageBubble'
import { isStatusRole } from '../../../lib/chatStatus'
import { getBubbleTheme } from '../../../lib/bubbleTheme'
import { rawOffsetForMessage } from '../../../lib/chatCompact'
import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { agentIdFromBlueprint } from '../../../lib/agentChat'
import { buildDisplayItems, type ChatBubble, type ConversationSummary } from '../../../lib/chatCompact'
import { resolveReplyQuote } from '../../../lib/bubbleSelection'

vi.mock('../../lib/api', () => ({
  configuredRemotes: () => [],
}))

const DAY = 24 * 60 * 60 * 1000

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

/** Row actions as clickable affordances, so each handler is reachable by DOM. */
function RowActions(props: any) {
  return (
    <div data-testid="row-actions">
      <button type="button" data-testid={`start-edit-${props.text}`} onClick={props.onStartEdit}>
        edit
      </button>
      <button
        type="button"
        data-testid={`compress-${props.text}`}
        onClick={props.onCompressToHere}
      >
        compress
      </button>
      <button type="button" data-testid={`reply-${props.text}`} onClick={props.onReply}>
        reply
      </button>
      <button
        type="button"
        data-testid={`thinking-${props.text}`}
        onClick={props.onToggleThinking}
      >
        thinking
      </button>
      {/* The read-aloud / retry pair is passed in as children. */}
      {props.children}
    </div>
  )
}

const fn = () => vi.fn(() => undefined)

function baseProps(messages: any[], overrides: Record<string, any> = {}) {
  return {
    AgentAvatar: stub('avatar'),
    ChatMessageActions: stub('msg-actions'),
    ChatMessageBubble: function Bubble({ text }: any) {
      return <div data-testid="bubble">{text}</div>
    },
    ChatNewRule: stub('new-rule'),
    CliSessionRecoveryBanner: stub('recovery'),
    DemoTourBanner: stub('tour'),
    IrcNoticeLine: stub('irc-notice'),
    MessageRowActions: RowActions,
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
    agentKind: 'api',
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
    displayItems: buildDisplayItems(messages, []),
    editingKey: null,
    expandedThinkingKeys: new Set<string>(),
    hiddenSummaryIds: [],
    hiddenMessageKeys: [],
    hydrateError: null,
    isApiAgent: true,
    isHerdrSeat: false,
    lastUserTextRef: { current: '' },
    listEndRef: { current: null },
    messages,
    messagesEditable: true,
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

/**
 * Ten alternating turns. The first five sit three days back and the last five
 * today, so there is a day boundary in the middle and the first mounted row
 * always has a ts of its own — a marker the window has to re-anchor.
 */
function transcript(now = Date.now()) {
  return Array.from({ length: 10 }, (_, i) => ({
    key: `m${i}`,
    role: (i % 2 === 0 ? 'user' : 'assistant') as ChatBubble['role'],
    text: `message ${i}`,
    streaming: false,
    ts: new Date(i < 5 ? now - 3 * DAY : now).toISOString(),
  }))
}

function mountedKeys(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-message-key]')).map(
    (node) => node.getAttribute('data-message-key') as string,
  )
}

/** Rendered rows and markers in document order, so a marker can be tied to its row. */
function renderedOrder(container: HTMLElement): Array<{ kind: 'marker' | 'row'; id: string }> {
  const list = container.querySelector('[data-testid="chat-messages-container"]') as HTMLElement
  return Array.from(list.children).flatMap((child): Array<{ kind: 'marker' | 'row'; id: string }> => {
    const markerKind = child.getAttribute('data-marker-kind')
    if (markerKind) return [{ kind: 'marker', id: markerKind }]
    const key = child.getAttribute('data-message-key')
    return key ? [{ kind: 'row', id: key }] : []
  })
}

function summary(over: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 7,
    body: 'earlier turns, compacted',
    span: { start: 0, end: 1 },
    ...over,
  } as ConversationSummary
}

describe('the render window bounds what the transcript mounts', () => {
  it('mounts only the rows inside the window while every row stays in the transcript', () => {
    const messages = transcript()
    const { container } = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 3 })} />,
    )
    // The cap is a statement about the DOM, so it is asserted on the DOM.
    expect(mountedKeys(container)).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'])
    expect(container.querySelectorAll('[data-message-key]')).toHaveLength(7)
    // And the transcript the list was handed is untouched, which is what keeps
    // the token meter, the compaction span and the reply target whole.
    expect(messages).toHaveLength(10)
  })

  it('mounts the newest row and the one after it, and never the oldest', () => {
    const messages = transcript()
    const { container } = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 8 })} />,
    )
    expect(mountedKeys(container)).toEqual(['m8', 'm9'])
    expect(screen.queryByText('message 0')).toBeNull()
  })

  it('mounts every row when there is no window, so a short transcript is unchanged', () => {
    const messages = transcript()
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(mountedKeys(container)).toHaveLength(10)
  })

  it('says how much is above the window, so a window is never a silent truncation', () => {
    const messages = transcript()
    render(
      <ChatMessageList
        {...baseProps(messages, { renderWindowStart: 3, hasEarlierMessages: true })}
      />,
    )
    const status = screen.getByTestId('transcript-window-status')
    expect(status).toHaveTextContent('Showing the 7 most recent rows')
    expect(status).toHaveTextContent('3 earlier rows are above')
    // And there is a way to ask for them, not just a notice that they are gone.
    expect(screen.getByTestId('load-earlier-messages')).toBeEnabled()
  })

  it('has no window notice when nothing is hidden', () => {
    render(<ChatMessageList {...baseProps(transcript(), { hasEarlierMessages: true })} />)
    expect(screen.queryByTestId('transcript-window-status')).toBeNull()
  })
})

describe('the window re-anchors what it moved', () => {
  it('puts the day marker on the first mounted row, not on the first row of all', () => {
    const messages = transcript()
    const { container } = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 3 })} />,
    )
    const order = renderedOrder(container)
    const firstRow = order.findIndex((entry) => entry.kind === 'row')
    // Row m3 opens the mounted block, so it is the row a day label belongs to.
    // Anchored on m0 instead, the label would sit three rows off and the mounted
    // block would begin with no indication of when it starts.
    expect(order[firstRow - 1]).toEqual({ kind: 'marker', id: 'day' })
    expect(order[firstRow]).toEqual({ kind: 'row', id: 'm3' })
  })

  it('keeps the mid-transcript day boundary on the row that crossed it', () => {
    // Non-regression guard: an unwindowed list already marked this row, and the
    // window must not move the boundary onto a neighbour.
    const messages = transcript()
    const { container } = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 3 })} />,
    )
    const order = renderedOrder(container)
    const boundary = order.findIndex(
      (entry, i) => entry.kind === 'row' && entry.id === 'm5' && order[i - 1]?.kind === 'marker',
    )
    expect(boundary).toBeGreaterThan(0)
    expect(order[boundary - 1]).toEqual({ kind: 'marker', id: 'day' })
  })

  it('drops a summary block whose turns are all above the window', () => {
    const messages = transcript()
    const { container } = render(
      <ChatMessageList
        {...
          baseProps(messages, {
            renderWindowStart: 3,
            displayItems: buildDisplayItems(messages, [summary()]),
            summaryMap: { 7: summary() },
          })
        }
      />,
    )
    // Rendering a block that summarises rows 0-1 while neither of those rows is
    // mounted would put a summary of invisible turns in front of visible ones.
    expect(screen.queryByTestId('summary-block')).toBeNull()
    expect(mountedKeys(container)[0]).toBe('m3')
  })

  it('still renders a summary block whose turns are inside the window', () => {
    const messages = transcript()
    const inner = summary({ id: 9, span: { start: 6, end: 7 } })
    render(
      <ChatMessageList
        {...baseProps(messages, {
          renderWindowStart: 3,
          displayItems: buildDisplayItems(messages, [inner]),
          summaryMap: { 9: inner },
        })}
      />,
    )
    expect(screen.getByTestId('summary-block')).toBeInTheDocument()
  })
})

describe('the window never changes what a row reports about the conversation', () => {
  it('marks the row whose absolute offset is the context start, not the window-relative one', () => {
    const messages = transcript()
    // Offset 6 in the full transcript. Inside a window starting at 3 it is the
    // fourth mounted row — so a window that leaked into the offset math would
    // look for offset 6 among 0..6 and either miss it or land on another turn.
    render(
      <ChatMessageList
        {...baseProps(messages, { renderWindowStart: 3, contextMeta: { start_offset: 6 } })}
      />,
    )
    const row = document.querySelector('[data-message-key="m6"]')
    expect(row?.querySelector('[data-testid="context-starts-here"]')).not.toBeNull()
    expect(
      document.querySelector('[data-message-key="m3"]')?.querySelector(
        '[data-testid="context-starts-here"]',
      ),
    ).toBeNull()
  })

  it('marks the first mounted row when its absolute offset IS the context start', () => {
    const messages = transcript()
    render(
      <ChatMessageList
        {...baseProps(messages, { renderWindowStart: 3, contextMeta: { start_offset: 3 } })}
      />,
    )
    // If offsets were window-relative, every mounted row would report offset 0
    // and this marker could never appear at all.
    expect(
      document.querySelector('[data-message-key="m3"]')?.querySelector(
        '[data-testid="context-starts-here"]',
      ),
    ).not.toBeNull()
  })
})

describe('a reveal from rows the page already holds keeps the reader in place', () => {
  it('restores the scroll anchor when the mounted block grows without a fetch', () => {
    const scrollBox = document.createElement('div')
    Object.defineProperty(scrollBox, 'scrollHeight', { configurable: true, value: 100 })
    scrollBox.scrollTop = 50
    const scrollBoxRef = { current: scrollBox }
    const onLoadEarlierMessages = vi.fn()

    const { rerender } = render(
      <ChatMessageList
        {...baseProps(transcript(), {
          renderWindowStart: 5,
          hasEarlierMessages: true,
          onLoadEarlierMessages,
          scrollBoxRef,
        })}
      />,
    )
    expect(mountedKeys(document.body).length).toBe(5)
    fireEvent.click(screen.getByTestId('load-earlier-messages'))
    expect(onLoadEarlierMessages).toHaveBeenCalledTimes(1)

    // The parent widens the window over rows it already held. `messages` is the
    // same ten rows it already had, so nothing about `messages.length` moved —
    // an anchor trigger on that would never fire and the prepend would throw the
    // reader to the top of the transcript.
    Object.defineProperty(scrollBox, 'scrollHeight', { configurable: true, value: 300 })
    rerender(
      <ChatMessageList
        {...baseProps(transcript(), {
          renderWindowStart: 3,
          hasEarlierMessages: true,
          onLoadEarlierMessages,
          scrollBoxRef,
        })}
      />,
    )
    expect(mountedKeys(document.body).length).toBe(7)
    expect(scrollBox.scrollTop).toBe(250)
  })

  it('holds the anchor until the in-flight page lands', () => {
    // Non-regression guard: the wait on the in-flight flag predates the window.
    const scrollBox = document.createElement('div')
    Object.defineProperty(scrollBox, 'scrollHeight', { configurable: true, value: 100 })
    scrollBox.scrollTop = 50
    const scrollBoxRef = { current: scrollBox }

    const { rerender } = render(
      <ChatMessageList
        {...baseProps(transcript(), {
          renderWindowStart: 5,
          hasEarlierMessages: true,
          loadingEarlierMessages: true,
          onLoadEarlierMessages: vi.fn(),
          scrollBoxRef,
        })}
      />,
    )
    Object.defineProperty(scrollBox, 'scrollHeight', { configurable: true, value: 300 })
    rerender(
      <ChatMessageList
        {...baseProps(transcript(), {
          renderWindowStart: 3,
          hasEarlierMessages: true,
          loadingEarlierMessages: true,
          onLoadEarlierMessages: vi.fn(),
          scrollBoxRef,
        })}
      />,
    )
    expect(scrollBox.scrollTop).toBe(50)
  })
})

/**
 * Non-regression guards. Every one of these already worked before the window
 * existed and still does; they are here because the window re-keys which rows
 * mount and re-walks the display list, and a reply target, an edit, a selection
 * and a context menu are all addressed BY a row's key or element. If the window
 * ever stops mounting a row, re-keys one, or shifts one, these are what say so.
 */
describe('the window leaves every existing row interaction working', () => {
  const windowStart = 3

  function windowed(overrides: Record<string, any> = {}) {
    const messages = transcript()
    return {
      messages,
      props: baseProps(messages, { renderWindowStart: windowStart, ...overrides }),
    }
  }

  it('opens the row context menu for a mounted row', () => {
    const handleBubbleContextMenu = vi.fn()
    const { props } = windowed({ handleBubbleContextMenu })
    render(<ChatMessageList {...props} />)
    const row = document.querySelector('[data-message-key="m5"]') as HTMLElement
    fireEvent.contextMenu(row)
    expect(handleBubbleContextMenu).toHaveBeenCalledTimes(1)
    expect(handleBubbleContextMenu.mock.calls[0][1]).toMatchObject({ key: 'm5' })
  })

  it('caches a selection for a mounted row on click', () => {
    const cacheRowSelection = vi.fn()
    const { props } = windowed({ cacheRowSelection })
    render(<ChatMessageList {...props} />)
    const row = document.querySelector('[data-message-key="m5"]') as HTMLElement
    fireEvent.mouseUp(row)
    expect(cacheRowSelection).toHaveBeenCalledWith('m5', row)
  })

  it('blocks the right button from collapsing the selection', () => {
    const { props } = windowed()
    render(<ChatMessageList {...props} />)
    const row = document.querySelector('[data-message-key="m5"]') as HTMLElement
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })
    row.dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
  })

  it('starts an inline edit on a mounted row', () => {
    const setEditingKey = vi.fn()
    const { props } = windowed({ setEditingKey })
    render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('start-edit-message 5'))
    expect(setEditingKey).toHaveBeenCalledWith('m5')
  })

  it('compresses to a mounted row', () => {
    const handleContextToHere = vi.fn()
    const { props } = windowed({ handleContextToHere })
    render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('compress-message 5'))
    expect(handleContextToHere).toHaveBeenCalledTimes(1)
    expect(handleContextToHere.mock.calls[0][0]).toMatchObject({ key: 'm5' })
  })

  it('toggles thinking on a mounted row', () => {
    const toggleThinking = vi.fn()
    const { props } = windowed({ toggleThinking })
    render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('thinking-message 5'))
    expect(toggleThinking).toHaveBeenCalledWith('m5')
  })

  it('sets a reply target keyed by the mounted row, and resolves the quote against it', () => {
    const setReplyTarget = vi.fn()
    const liveQuote = vi.fn(
      (_opts: { messageKey: string; targetElement: Element | null }) => 'a highlighted fragment',
    )
    const { props } = windowed({ setReplyTarget, resolveReplyQuote: liveQuote })
    render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('reply-message 5'))
    // The reply target is the row's KEY, so a window that renumbered a mounted
    // row would make the composer quote the wrong turn.
    expect(setReplyTarget).toHaveBeenCalledWith({
      key: 'm5',
      role: 'assistant',
      speaker: 'Codey',
      text: 'a highlighted fragment',
    })
    expect(liveQuote.mock.calls[0][0]).toMatchObject({ messageKey: 'm5' })
    expect(liveQuote.mock.calls[0][0].targetElement).toBe(
      document.querySelector('[data-message-key="m5"]'),
    )
  })

  it('does not let a selection cached in one row quote another mounted row', () => {
    // The real resolver, not a stub: the guard is the message-key comparison
    // itself, which is the only thing standing between a window that re-keys
    // rows and a reply that quotes a different turn.
    const setReplyTarget = vi.fn()
    const { props } = windowed({
      setReplyTarget,
      activeSelectionRef: { current: { messageKey: 'm4', text: 'cached from row m4' } },
    })
    render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('reply-message 5'))
    // No live selection exists, and the cache belongs to m4, so the resolver
    // returns null and the row falls back to quoting the whole turn.
    expect(setReplyTarget).toHaveBeenCalledWith({
      key: 'm5',
      role: 'assistant',
      speaker: 'Codey',
      text: 'message 5',
    })
  })

  it('quotes a selection cached in the SAME row it is replying to', () => {
    const setReplyTarget = vi.fn()
    const { props } = windowed({
      setReplyTarget,
      activeSelectionRef: { current: { messageKey: 'm5', text: 'cached from row m5' } },
    })
    render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('reply-message 5'))
    expect(setReplyTarget).toHaveBeenCalledWith({
      key: 'm5',
      role: 'assistant',
      speaker: 'Codey',
      text: 'cached from row m5',
    })
  })

  it('opens the lightbox for an image in a mounted row', () => {
    // The real bubble: the lightbox is its own click handler on a mounted
    // transcript image, so a stubbed bubble would assert nothing about it.
    const messages = transcript()
    messages[6] = {
      ...messages[6],
      role: 'assistant',
      text: '![a rendered chart](https://example.test/chart.png)',
    }
    render(
      <ChatMessageList
        {...baseProps(messages, {
          renderWindowStart: windowStart,
          ChatMessageBubble,
        })}
      />,
    )
    const image = document.querySelector('img.os-msg-image') as HTMLImageElement
    expect(image).not.toBeNull()
    fireEvent.click(image)
    expect(screen.getByTestId('chat-image-lightbox')).toBeInTheDocument()
    expect(screen.getByTestId('chat-image-lightbox-img')).toHaveAttribute(
      'src',
      'https://example.test/chart.png',
    )
  })

  it('offers Retry on the last mounted turn even though the transcript ends there', () => {
    // `isLast` is counted over the list being walked. Counting it against the
    // unwindowed display list made the final row of a windowed transcript compare
    // false, and the Retry action vanished with nothing to explain the loss.
    const messages = transcript()
    const sendText = vi.fn()
    render(
      <ChatMessageList
        {...baseProps(messages, {
          renderWindowStart: windowStart,
          SHOW_MESSAGE_ACTIONS: true,
          isApiAgent: true,
          lastUserTextRef: { current: 'message 8' },
          sendText,
        })}
      />,
    )
    const lastRow = document.querySelector('[data-message-key="m9"]')
    expect(lastRow?.querySelector('[data-testid="msg-actions"]')).not.toBeNull()
  })
})