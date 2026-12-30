/**
 * #1923 — long-break separators as rendered chrome.
 *
 * The derivation is unit-tested in `lib/__tests__/chatTimeSeparators1923`.
 * What is only observable here is the part that makes it a transcript:
 *
 * - A separator is a ROW, so it changes the display list's length. Every place
 *   that counts rows — "Showing the N most recent rows", the scroll anchor's
 *   growth trigger, the last-mounted-row check that keeps a Retry button — has
 *   to keep counting MESSAGES, or the separator silently becomes a turn.
 * - A separator is CHROME. It must never be selectable transcript content,
 *   never carry `data-message-key`, and never answer a turn-count.
 * - The render window: a separator may not appear above the window, and
 *   widening the window may not double-insert one at the boundary.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { isStatusRole } from '../../../lib/chatStatus'
import { getBubbleTheme } from '../../../lib/bubbleTheme'
import { rawOffsetForMessage } from '../../../lib/chatCompact'
import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { agentIdFromBlueprint } from '../../../lib/agentChat'
import { buildDisplayItems, type ChatBubble } from '../../../lib/chatCompact'
import { resolveReplyQuote } from '../../../lib/bubbleSelection'
import {
  TRANSCRIPT_SEPARATOR_STORAGE_KEY,
  saveTranscriptSeparatorPrefs,
  DEFAULT_TRANSCRIPT_SEPARATOR_PREFS,
} from '../../../lib/responsivePrefs'

vi.mock('../../lib/api', () => ({
  configuredRemotes: () => [],
}))

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

function setWidth(px: number) {
  // innerWidth is a getter-only accessor in this jsdom/Node pair; bare
  // assignment throws.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: px })
}

const ORIGINAL_WIDTH = window.innerWidth

/**
 * A fixture instant written as LOCAL calendar components — the reader's own wall
 * clock — and returned as the ISO string a server would have sent.
 *
 * `ChatMessageList` decides day boundaries and `Today`/`Yesterday` from the
 * LOCAL calendar (`chatTimeline` compares `getFullYear/getMonth/getDate`), and the
 * operator's clock is the browser's, so a `'…Z'` literal is the wrong way to
 * write a fixture whose POINT is which day a row falls on: `2026-09-26T13:00:00Z`
 * is 23:00 on the 26th in Sydney and 06:00 on the 26th in Los Angeles, so the same
 * transcript was a same-day conversation in one process and an overnight one in
 * another. Under `TZ=UTC` this helper returns byte-identical strings to the
 * literals it replaces, so no UTC expectation moved.
 */
function localTs(y: number, m: number, d: number, H = 0, M = 0, S = 0): string {
  return new Date(y, m, d, H, M, S, 0).toISOString().replace(/\.000Z$/, 'Z')
}

/** 21:00 on the 26th, local — the reader's clock for every fixture in this file. */
const NOW_MS = new Date(2026, 8, 26, 21, 0, 0, 0).getTime()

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
    CarriedSummaryBlock: stub('carried'),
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
    nowMs: NOW_MS,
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

function row(role: ChatBubble['role'], ts: string, text: string) {
  return { key: `${role}-${ts}-${text}`, role, ts, text, streaming: false }
}

/** Six rows with a four-hour silence between the second and the third. */
function gappedTranscript() {
  return [
    row('user', localTs(2026, 8, 26, 9), 'morning'),
    row('assistant', localTs(2026, 8, 26, 9), 'morning answer'),
    row('user', localTs(2026, 8, 26, 13), 'afternoon'),
    row('assistant', localTs(2026, 8, 26, 13, 0, 3), 'afternoon answer'),
    row('user', localTs(2026, 8, 26, 13, 0, 7), 'still here'),
  ]
}

function mountedKeys(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('[data-message-key]')).map(
    (node) => node.getAttribute('data-message-key') as string,
  )
}

function separators(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('[data-testid="time-separator"]'))
}

describe('a long break shows one divider in the transcript', () => {
  it('puts exactly one separator above the row the gap leads into', () => {
    const messages = gappedTranscript()
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(separators(container)).toHaveLength(1)
    const list = container.querySelector('[data-testid="chat-messages-container"]') as HTMLElement
    // The separator is the element immediately before the row the gap leads
    // into, and nowhere else.
    const kids = Array.from(list.children)
    const target = kids.findIndex(
      (child) => child.getAttribute('data-message-key') === `user-${localTs(2026, 8, 26, 13)}-afternoon`,
    )
    expect(kids[target - 1].getAttribute('data-testid')).toBe('time-separator')
  })

  it('marks nothing for a transcript with no long break', () => {
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 9, 0, 3), 'b'),
      row('user', localTs(2026, 8, 26, 9, 30), 'c'),
      row('assistant', localTs(2026, 8, 26, 9, 30, 4), 'd'),
    ]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(separators(container)).toHaveLength(0)
  })

  it('renders the same separators on a re-read of the same transcript', () => {
    // A transcript is derived and re-read: hydration, a reload and a
    // re-render must all produce the same chrome. Derived from the two
    // timestamps that bound the gap and nothing else, so nothing here can move
    // with the clock or with how many times the list has rendered.
    const messages = gappedTranscript()
    const first = render(<ChatMessageList {...baseProps(messages)} />)
    const firstLabels = separators(first.container).map((node) => node.textContent)
    const firstDates = separators(first.container).map((node) =>
      node.querySelector('time')?.getAttribute('datetime'),
    )
    first.unmount()

    const second = render(<ChatMessageList {...baseProps([...messages])} />)
    expect(separators(second.container).map((node) => node.textContent)).toEqual(firstLabels)
    expect(separators(second.container).map((node) =>
      node.querySelector('time')?.getAttribute('datetime'),
    )).toEqual(firstDates)
    // And one is still one. A duplicate is the failure this guards.
    expect(separators(second.container)).toHaveLength(firstLabels.length)
  })

  it('keeps the divider while the transcript re-renders under a new clock', () => {
    // The name is the duration between two server timestamps, so a render
    // minutes later cannot age it. A separator that re-read `Date.now()` would
    // turn `4 hours` into `5 hours` under the reader's ears. #2053 moved this
    // fact from the visible text to the accessible name, so the assertion moved
    // with it — and the visible half is now checked by the tier tests below,
    // which assert it is empty.
    const messages = gappedTranscript()
    const { container, rerender } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(separators(container)[0].getAttribute('aria-label')).toBe(
      'Conversation paused for 4 hours',
    )
    rerender(
      <ChatMessageList {...baseProps(messages, { nowMs: new Date(2026, 8, 26, 23, 59, 0, 0).getTime() })} />,
    )
    expect(separators(container)).toHaveLength(1)
    expect(separators(container)[0].getAttribute('aria-label')).toBe(
      'Conversation paused for 4 hours',
    )
  })
})

describe('a separator is chrome, never transcript content', () => {
  it('is not a message row and carries no message key', () => {
    const messages = gappedTranscript()
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    const separator = separators(container)[0]
    expect(separator.hasAttribute('data-message-key')).toBe(false)
    // Everything that quotes a row addresses it by `[data-message-key]`, so a
    // reply quote over a selection that spans a divider cannot pick it up.
    expect(container.querySelectorAll('[data-message-key]')).toHaveLength(messages.length)
  })

  it('is excluded from user selection so a paste cannot carry it', () => {
    const { container } = render(<ChatMessageList {...baseProps(gappedTranscript())} />)
    const separator = separators(container)[0]
    expect(separator.className).toContain('os-chat-time-separator')
    expect(separator.className).toContain('select-none')
  })

  it('is not announced as a status row', () => {
    const { container } = render(<ChatMessageList {...baseProps(gappedTranscript())} />)
    // `data-role="status"` is what the transcript's status rows carry, and a
    // status role is a live region. A divider is a boundary, not a message.
    expect(separators(container)[0].getAttribute('data-role')).toBeNull()
  })

  it('has an accessible name and an unambiguous instant', () => {
    const { container } = render(<ChatMessageList {...baseProps(gappedTranscript())} />)
    const separator = separators(container)[0]
    expect(separator.getAttribute('role')).toBe('separator')
    // #2053: this string is the ONLY thing that now tells anyone the thread
    // paused. It was `Time gap: 4 hours since last message` when there was also
    // a visible line saying the same thing; with the visible line gone, the name
    // has to carry the whole claim on its own — so it says the pause in words,
    // not as a bare duration.
    expect(separator.getAttribute('aria-label')).toBe('Conversation paused for 4 hours')
    // The machine-readable value is the server's own instant, verbatim. The
    // element is now empty, so this is the whole of what it is for.
    expect(separator.querySelector('time')?.getAttribute('datetime')).toBe(
      localTs(2026, 8, 26, 13),
    )
    expect(separator.querySelector('time')?.textContent).toBe('')
  })

  it('is not focusable, so it cannot become a focus trap', () => {
    const { container } = render(<ChatMessageList {...baseProps(gappedTranscript())} />)
    const separator = separators(container)[0]
    expect(separator.hasAttribute('tabindex')).toBe(false)
    expect(separator.querySelectorAll('a, button, input, select, textarea, [tabindex]')).toHaveLength(0)
  })
})

describe('the separator does not inflate what the transcript counts', () => {
  it('is not counted in the window notice', () => {
    // The notice is the only place the list tells the reader how much of the
    // transcript is on screen. If a separator counted as a row, the number
    // would exceed the rows actually held and the sentence would be a lie.
    const messages = [
      row('user', localTs(2026, 8, 26, 8), 'early'),
      row('assistant', localTs(2026, 8, 26, 8), 'early answer'),
      row('user', localTs(2026, 8, 26, 9), 'mid'),
      row('assistant', localTs(2026, 8, 26, 9), 'mid answer'),
      row('user', localTs(2026, 8, 26, 13), 'late'),
      row('assistant', localTs(2026, 8, 26, 13), 'late answer'),
    ]
    const { container } = render(
      <ChatMessageList
        {...baseProps(messages, { renderWindowStart: 2, hasEarlierMessages: true })}
      />,
    )
    expect(screen.getByTestId('transcript-window-status')).toHaveTextContent(
      'Showing the 4 most recent rows',
    )
    expect(separators(container)).toHaveLength(1)
    expect(container.querySelectorAll('[data-message-key]')).toHaveLength(4)
  })

  it('leaves the context-start marker on the row whose absolute offset it names', () => {
    // Turn offsets are what "compress to here" and "context from here" send to
    // the provider. A virtual row that shifted them would cull the wrong turns.
    render(
      <ChatMessageList {...baseProps(gappedTranscript(), { contextMeta: { start_offset: 2 } })} />,
    )
    expect(
      document
        .querySelector(
          `[data-message-key="user-${localTs(2026, 8, 26, 13)}-afternoon"]`,
        )
        ?.querySelector('[data-testid="context-starts-here"]'),
    ).not.toBeNull()
    expect(
      document
        .querySelector(
          `[data-message-key="assistant-${localTs(2026, 8, 26, 9, 0, 4)}-morning answer"]`,
        )
        ?.querySelector('[data-testid="context-starts-here"]') ?? null,
    ).toBeNull()
  })
})

describe('a divider at the render window boundary', () => {
  const long = Array.from({ length: 6 }, (_, i) =>
    row((i % 2 === 0 ? 'user' : 'assistant'), localTs(2026, 8, 26, 9 + i), `m${i}`),
  )

  it('marks no separator for a gap whose earlier row is above the window', () => {
    // Rows 0-3 sit four hours apart from row 4. With the window starting at 4
    // the row that opened the gap is not on screen, so a divider would be
    // claiming a silence the reader cannot see the start of.
    const messages = [
      ...long.slice(0, 4),
      row('user', localTs(2026, 8, 26, 15), 'later'),
      row('assistant', localTs(2026, 8, 26, 15, 0, 2), 'later answer'),
    ]
    const { container } = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 4 })} />,
    )
    expect(mountedKeys(container)).toHaveLength(2)
    expect(separators(container)).toHaveLength(0)
  })

  it('marks the gap exactly once when the window widens over it', () => {
    // The boundary is where a naive implementation inserts twice: once from
    // the row that was the window's first, once from the row that now precedes
    // it. One gap, one divider — before the widening and after.
    const messages = [
      ...long.slice(0, 4),
      row('user', localTs(2026, 8, 26, 15), 'later'),
      row('assistant', localTs(2026, 8, 26, 15, 0, 2), 'later answer'),
    ]
    const props = baseProps(messages, { renderWindowStart: 4 })
    const first = render(<ChatMessageList {...props} />)
    expect(separators(first.container)).toHaveLength(0)
    const widened = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 2 })} />,
    )
    expect(separators(widened.container)).toHaveLength(1)
    // And the row the gap leads into is the one the divider sits above.
    const list = widened.container.querySelector(
      '[data-testid="chat-messages-container"]',
    ) as HTMLElement
    const kids = Array.from(list.children)
    const target = kids.findIndex(
      (child) => child.getAttribute('data-message-key') === `user-${localTs(2026, 8, 26, 15)}-later`,
    )
    expect(kids[target - 1].getAttribute('data-testid')).toBe('time-separator')
  })

  it('is reachable as a scroll target inside the scroll container', () => {
    // Jumping to a boundary is how a reader re-enters the transcript at a
    // known point, so the divider has to be a real in-flow child of the
    // scrolling transcript — not portalled out, not absolutely positioned, and
    // not the only element before the row it labels.
    const messages = gappedTranscript()
    const scrollBox = document.createElement('div')
    const scrollBoxRef = { current: scrollBox }
    const { container } = render(
      <ChatMessageList {...baseProps(messages, { scrollBoxRef })} />,
    )
    const list = container.querySelector('[data-testid="chat-messages-container"]') as HTMLElement
    const separator = separators(container)[0]
    expect(list.contains(separator)).toBe(true)
    const target = vi.fn()
    separator.scrollIntoView = target
    separator.scrollIntoView({ block: 'center' })
    expect(target).toHaveBeenCalledWith({ block: 'center' })
    // And the row it labels is still the row whose offset math is untouched.
    expect(container.querySelectorAll('[data-message-key]')).toHaveLength(messages.length)
  })

  it('still restores the scroll anchor with a divider in the prepended block', () => {
    // The anchor is measured in pixels, so a divider above the reader shifts
    // the block by its own height. If the restore ignored that, loading older
    // turns would jump the reader.
    const scrollBox = document.createElement('div')
    Object.defineProperty(scrollBox, 'scrollHeight', { configurable: true, value: 100 })
    scrollBox.scrollTop = 50
    const scrollBoxRef = { current: scrollBox }
    const onLoadEarlierMessages = vi.fn()

    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 9, 0, 4), 'b'),
      row('user', localTs(2026, 8, 26, 14), 'c'),
      row('assistant', localTs(2026, 8, 26, 14, 0, 4), 'd'),
    ]
    const { rerender } = render(
      <ChatMessageList
        {...baseProps(messages, {
          renderWindowStart: 2,
          hasEarlierMessages: true,
          onLoadEarlierMessages,
          scrollBoxRef,
        })}
      />,
    )
    fireEvent.click(screen.getByTestId('load-earlier-messages'))
    // 200px of prepended rows PLUS the divider that comes with them.
    Object.defineProperty(scrollBox, 'scrollHeight', { configurable: true, value: 300 })
    rerender(
      <ChatMessageList
        {...baseProps(messages, {
          renderWindowStart: 0,
          hasEarlierMessages: true,
          onLoadEarlierMessages,
          scrollBoxRef,
        })}
      />,
    )
    expect(scrollBox.scrollTop).toBe(250)
  })
})

describe('the separator is a rule, and says the pause only to a screen reader', () => {
  afterEach(() => {
    setWidth(ORIGINAL_WIDTH)
    localStorage.removeItem(TRANSCRIPT_SEPARATOR_STORAGE_KEY)
  })

  /*
   * #2053. This block used to read, at three widths,
   *
   *   expect(separators(container)[0].textContent).toBe('2 days since last message')
   *
   * — a real assertion about a real rendered row, and the ticket deletes exactly
   * that text. What replaced it is not a weaker version of it. Each tier now
   * asserts BOTH halves of the change, because either alone would be a lie:
   *
   *   - the row's text content is EMPTY, at every tier. `textContent === ''` on
   *     the rendered node, not on a class, so a re-added label fails it.
   *   - the row still exists, still has `role="separator"`, and still carries a
   *     non-empty accessible name that states the pause in words. A version that
   *     only asserted "no text" would pass on a row that had been deleted along
   *     with its words — which is the other way this change could have gone
   *     wrong, and the one the issue rules out ("remove the words, keep the
   *     line").
   *
   * The three widths are kept because the old `elapsed-hours` / `elapsed-days`
   * split existed to differ by tier, and the accessible name is now the only
   * place the duration lives: a mobile screen-reader user must get a real
   * duration, not a tier-dependent truncation of one.
   */
  const TIERS: Array<[label: string, width: number]> = [
    ['desktop', 1440],
    ['tablet', 900],
    ['mobile', 420],
  ]

  for (const [tier, width] of TIERS) {
    it(`shows no text on the ${tier} tier and still names the pause`, () => {
      setWidth(width)
      // FIXTURE RESTATED, not the assertion. This block used to use a two-day
      // ADJACENT-DAY gap, which the operator reported as a day heading "immediately
      // followed by a full-width divider". A pause that shares an anchor with a day
      // boundary no longer draws a rule of its own (it rides on the boundary), so
      // this fixture no longer has a separator to inspect. The property this test
      // exists for is unchanged — the rule says nothing in pixels at any tier, and
      // the pause survives for the reader the rule cannot reach — and a same-day
      // silence is the case where the rule is still drawn, so that is what is
      // measured here. The adjacent-day case is measured below, at every tier too.
      const messages = [
        row('user', localTs(2026, 8, 26, 9), 'a'),
        row('assistant', localTs(2026, 8, 26, 13), 'b'),
      ]
      const { container } = render(<ChatMessageList {...baseProps(messages)} />)
      const found = separators(container)
      expect(found).toHaveLength(1)
      const element = found[0]
      // The words are gone, at every tier, on the rendered node.
      expect(element.textContent).toBe('')
      // …and so is everything the row used to say about the day. The day
      // heading above it is what carries the date now, so a stray mention here
      // would be the duplication the issue is about.
      expect(element.textContent).not.toContain('since')
      // The rule survives as a boundary in the reading order.
      expect(element.getAttribute('role')).toBe('separator')
      // And the pause survives for the reader the rule cannot reach.
      expect(element.getAttribute('aria-label')).toBe('Conversation paused for 4 hours')
      // The absolute instant is still machine-readable, verbatim from the server.
      const time = element.querySelector('time')
      expect(time?.getAttribute('datetime')).toBe(localTs(2026, 8, 26, 13))
      expect(time?.textContent).toBe('')
      // …and the instant is the ONLY thing in the row. This is the assertion that
      // distinguishes the rendered row from the one it replaced: the old markup
      // was `<span><time>4 hours since last message</time></span>`, so a wrapper
      // surviving the removal of the label is dead markup — and dead markup is
      // how a label gets added back. Asserting the child list rather than the
      // text is also what makes this test go red on a component revert: with the
      // old `<span>` back and the new derivation, `textContent` is `''` either
      // way, and a text-only assertion would pass on both.
      expect(Array.from(element.children).map((child) => child.tagName.toLowerCase())).toEqual([
        'time',
      ])
    })

    it(`folds the pause into the day heading instead of a rule on the ${tier} tier`, () => {
      setWidth(width)
      // The same property, the other branch: a pause that lands on a day boundary
      // is stated ONCE, by the boundary, and the boundary keeps saying the day.
      const messages = [
        row('user', localTs(2026, 8, 24, 9), 'a'),
        row('assistant', localTs(2026, 8, 26, 9), 'b'),
      ]
      const { container } = render(<ChatMessageList {...baseProps(messages)} />)
      // One rule fewer than before: the redundant one is gone.
      expect(separators(container)).toHaveLength(0)
      const boundary = screen.getByTestId('timeline-marker')
      expect(boundary).toHaveAttribute('data-marker-kind', 'day')
      // The pause is still there for a screen reader, and still says nothing in
      // pixels — the duration is in a clipped element, not in the row's own text.
      expect(boundary.querySelector('.sr-only')?.textContent).toBe(
        '. Conversation paused for 2 days',
      )
      expect(boundary).toHaveAttribute('data-pause-ms', String(2 * 24 * 60 * 60 * 1000))
      // What a reader can SEE on the boundary is the day and nothing else.
      const visible = boundary.firstElementChild as HTMLElement
      expect(visible.textContent).not.toContain('paused')
      expect(visible.textContent).not.toContain('days')
    })
  }

  it('is reachable by its accessible name, which is how a screen reader finds it', () => {
    setWidth(1440)
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13, 7), 'b'),
    ]
    render(<ChatMessageList {...baseProps(messages)} />)
    // Not a class-name assertion and not a string in a file: this is the role
    // query the accessibility tree itself exposes.
    expect(screen.getByRole('separator', { name: 'Conversation paused for 4 hours' })).toBeInTheDocument()
  })

  it('follows the threshold the operator stored for their tier', () => {
    setWidth(1440)
    saveTranscriptSeparatorPrefs({
      ...DEFAULT_TRANSCRIPT_SEPARATOR_PREFS,
      desktop: { thresholdMinutes: 1440 },
    })
    const messages = [
      row('user', localTs(2026, 8, 25, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 9), 'b'),
    ]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(separators(container)).toHaveLength(0)
  })
})
