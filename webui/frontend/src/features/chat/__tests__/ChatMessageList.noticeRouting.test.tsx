import { parseThreadMessage } from '../../../lib/agentChat'
import { messagesFromThreadPayload } from '../../../lib/transcriptReconstruct'
/**
 * #1874 — how a transcript progress notice is presented, and when it is not.
 *
 * A plain progress notice (`Started a new qwen session.`, `Running CLI agent
 * agy…`, a dropdown-change line) is mechanical chatter, not conversation, and
 * used to occupy a permanent row in the transcript for the life of the
 * conversation. The operator now picks per viewport tier how it appears.
 *
 * The three-way split is the point of this file, and `inline` is the branch
 * that gets the least attention and matters most: it is the pre-#1874
 * behaviour, and a "default is quiet" change that quietly made `inline` a no-op
 * would look identical on a default install while deleting a mode.
 *
 * The status split above it is deliberately NOT collapsed. A carried summary is
 * a boundary marker the reader opens, and a rate limit carries a live countdown
 * plus a click-through to the offending provider's settings — neither of which
 * a toast can hold, so both stay inline in every mode.
 *
 * The toast path is where the real work is, because a toast that fires for
 * HISTORY is worse than no toast at all: opening yesterday's thread must not
 * produce twenty popups. So:
 *
 *  1. nothing present at mount toasts; what arrives afterwards does
 *  2. a row leaving the render window and coming back does NOT toast twice
 *  3. `popups` raises exactly ONE toast, carrying the notice text
 *  4. a bare render with no ToastProvider is a no-op, not a crash
 *
 * FAIL-BEFORE: `useStatusNoticeToasts`, `useNotificationMode` and the whole pref
 * did not exist. Every mode rendered the row (`popups` and `none` are
 * unreachable), and there was no toast path to be silent on history.
 */
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { chatMessageFromThreadRow } from '../chatMessages'
import { ChatMessageList } from '../ChatMessageList'
import { useNotificationMode } from '../useStatusNoticeToasts'
import { ToastProvider } from '../../../components/DaisyUI/Toast'
import { CarriedSummaryBlock } from '../../../components/CarriedSummaryBlock'
import { isStatusRole } from '../../../lib/chatStatus'
import { getBubbleTheme } from '../../../lib/bubbleTheme'
import { rawOffsetForMessage } from '../../../lib/chatCompact'
import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { agentIdFromBlueprint } from '../../../lib/agentChat'
import { buildDisplayItems } from '../../../lib/chatCompact'
import { resolveReplyQuote } from '../../../lib/bubbleSelection'
import {
  NOTIFICATION_MODES_STORAGE_KEY,
  saveNotificationModes,
  type NotificationMode,
} from '../../../lib/responsivePrefs'

vi.mock('../../lib/api', () => ({ configuredRemotes: () => [] }))

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

function setMode(mode: NotificationMode) {
  saveNotificationModes({ mobile: mode, tablet: mode, desktop: mode })
}

/**
 * Every tier at `mode`, written straight into storage. `useNotificationMode`
 * reads storage on mount, so this is the "the operator already configured
 * this" precondition each case needs.
 */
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
    settingsTargetForProvider: () => ({ section: 'llm', provider_id: '' }),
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
    displayItems: buildDisplayItems(messages, []),
  } as any
}

const noticeRow = (key: string, text: string, extra: Record<string, any> = {}) => ({
  key,
  role: 'status',
  text,
  ts: '2026-09-05T12:00:00Z',
  streaming: false,
  ...extra,
})

/** Toast text as a screen reader would reach it, for the assertions below. */
const liveToasts = () =>
  Array.from(document.querySelectorAll('[role="status"][aria-live]')).map((el) =>
    (el.textContent ?? '').trim(),
  )

describe('#1874 notice routing in the transcript', () => {
  beforeEach(() => localStorage.clear())

  it('inline renders the notice row — the mode is not a no-op', () => {
    setMode('inline')
    render(<ChatMessageList {...baseProps([noticeRow('n1', 'Started a new qwen session.')])} />)

    const row = screen.getByTestId('chat-status')
    expect(row).toHaveTextContent('Started a new qwen session.')
    expect(row).toHaveAttribute('data-role', 'status')
    expect(liveToasts()).toEqual([])
  })

  it('popups renders no row and raises exactly one toast carrying the notice text', () => {
    setMode('popups')
    const opening = { key: 'u1', role: 'user', text: 'hello', ts: '2026-09-05T11:59:00Z', streaming: false }
    const arrived = noticeRow('n1', 'Running CLI agent agy…')
    const view = (messages: any[]) => (
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps(messages)} />
      </ToastProvider>
    )
    const { rerender } = render(view([opening]))
    expect(liveToasts()).toEqual([])

    act(() => {
      rerender(view([opening, arrived]))
    })

    expect(screen.queryByTestId('chat-status')).toBeNull()
    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toContain('Running CLI agent agy…')

    // The toast has to be reachable without a mouse: it is a live region (so a
    // screen reader announces it) and its dismiss control is a real button, so
    // Tab+Enter works. A notice the operator cannot clear is worse than a row.
    const live = document.querySelector('[role="status"][aria-live]') as HTMLElement
    expect(live).toHaveAttribute('aria-live', 'polite')
    const dismiss = within(live).getByRole('button', { name: /dismiss/i })
    dismiss.focus()
    expect(dismiss).toHaveFocus()
    fireEvent.click(dismiss)
    expect(liveToasts()).toEqual([])
  })

  it('none renders no row and raises no toast', () => {
    setMode('none')
    render(
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps([noticeRow('n1', 'Started a new qwen session.')])} />
      </ToastProvider>,
    )

    expect(screen.queryByTestId('chat-status')).toBeNull()
    expect(liveToasts()).toEqual([])
  })

  it('ships quiet on every tier with nothing stored — the shipped default is `none`', () => {
    // Deliberately NOT calling setMode: this is a first-run install.
    expect(localStorage.getItem(NOTIFICATION_MODES_STORAGE_KEY)).toBeNull()
    render(
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps([noticeRow('n1', 'Started a new qwen session.')])} />
      </ToastProvider>,
    )

    expect(screen.queryByTestId('chat-status')).toBeNull()
    expect(liveToasts()).toEqual([])
  })

  it('toasts an arrival once, and says nothing about what was already there', () => {
    setMode('popups')
    const history = noticeRow('h1', 'Started a new qwen session.')
    const { rerender } = render(
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps([history])} />
      </ToastProvider>,
    )
    // Opening a thread is silent: yesterday's session is history, not news.
    expect(liveToasts()).toEqual([])

    const arrived = noticeRow('n1', 'Streaming CLI agent agy…')
    rerender(
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps([history, arrived])} />
      </ToastProvider>,
    )

    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toContain('Streaming CLI agent agy…')
  })

  it('does not re-toast a row that leaves the render window and comes back', () => {
    setMode('popups')
    // Notices alternate with real turns so there is text in the DOM at every
    // window width — under `popups` the notices themselves render nothing, so a
    // notice row cannot double as proof that a row is mounted.
    const rows = Array.from({ length: 6 }, (_, i) =>
      i % 2 === 0
        ? noticeRow(`n${i}`, `Step ${i}`)
        : {
            key: `u${i}`,
            role: 'user',
            text: `question ${i}`,
            ts: '2026-09-05T12:00:00Z',
            streaming: false,
          },
    )
    const view = (messages: any[], renderWindowStart: number) => (
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps(messages, { renderWindowStart })} />
      </ToastProvider>
    )

    const { rerender } = render(view(rows, 0))
    expect(liveToasts()).toEqual([])

    const arrived = noticeRow('n6', 'Streaming CLI agent agy…')
    act(() => {
      rerender(view([...rows, arrived], 0))
    })
    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toContain('Streaming CLI agent agy…')

    // The window engages: the older rows stop being mounted at all.
    act(() => {
      rerender(view([...rows, arrived], 4))
    })
    expect(screen.queryByText('question 1')).toBeNull()

    // …and paging back in re-mounts them. Re-mounting is not a new arrival, so
    // scrolling is not news.
    act(() => {
      rerender(view([...rows, arrived], 0))
    })
    expect(screen.queryByText('question 1')).not.toBeNull()
    expect(liveToasts()).toHaveLength(1)
  })

  it('widening the render window over older history is silent', () => {
    setMode('popups')
    const rows = Array.from({ length: 6 }, (_, i) =>
      i % 2 === 0
        ? noticeRow(`n${i}`, `Step ${i}`)
        : {
            key: `u${i}`,
            role: 'user',
            text: `question ${i}`,
            ts: '2026-09-05T12:00:00Z',
            streaming: false,
          },
    )
    const view = (messages: any[], renderWindowStart: number) => (
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps(messages, { renderWindowStart })} />
      </ToastProvider>
    )

    // Mounted with the window already engaged, so rows 0–3 were never on screen.
    const { rerender } = render(view(rows, 4))
    expect(screen.queryByText('question 1')).toBeNull()
    expect(liveToasts()).toEqual([])

    // "Load earlier messages" brings historical notices into view. They were
    // recorded before this hook ever saw them, and they are history: paging
    // back through a thread must not be the loudest thing in the app.
    act(() => {
      rerender(view(rows, 0))
    })
    expect(screen.queryByText('question 1')).not.toBeNull()
    expect(liveToasts()).toEqual([])

    // …and the silent widening must not have deafened the hook either: the next
    // genuine arrival toasts exactly once, not once per re-mounted row.
    const arrived = noticeRow('n6', 'Streaming CLI agent agy…')
    act(() => {
      rerender(view([...rows, arrived], 0))
    })
    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toContain('Streaming CLI agent agy…')
  })

  it('does not fire for a conversation it was not mounted for', () => {
    setMode('popups')
    const view = (messages: any[], conversationId: string) => (
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps(messages, { conversationId })} />
      </ToastProvider>
    )
    const { rerender } = render(view([noticeRow('a1', 'Session A started')], 'conv-a'))

    // Switching threads re-seeds: everything in the new conversation is history.
    rerender(view([noticeRow('b1', 'Session B started')], 'conv-b'))
    expect(liveToasts()).toEqual([])

    // …and the re-seed must not have deafened the hook: a real arrival in B
    // toasts, and only that one.
    act(() => {
      rerender(
        view(
          [noticeRow('b1', 'Session B started'), noticeRow('b2', 'Session B stepped')],
          'conv-b',
        ),
      )
    })
    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toContain('Session B stepped')
  })

  it('a bare render without a ToastProvider is a no-op rather than a crash', () => {
    setMode('popups')
    // `ChatMessageList` is unit-tested without a provider all over the tree; the
    // toast hook must not turn that into a throw out of the render.
    expect(() =>
      render(<ChatMessageList {...baseProps([noticeRow('n1', 'Started a new qwen session.')])} />),
    ).not.toThrow()
    expect(screen.queryByTestId('chat-status')).toBeNull()
  })

  it('carried summaries and rate limits stay inline in every mode', () => {
    const carried = noticeRow('c1', 'Carried summary context (42 tokens).', {
      carriedSummary: {
        text: 'the carried body',
        fromCli: 'grok',
        toCli: 'agy',
        mode: 'auto',
        tokens: 42,
        turnCount: 3,
        omitted: [],
      },
    })
    const limited = noticeRow('r1', 'Rate limited on grok.', {
      rateLimit: { wait_seconds: 30, provider: 'grok', retry_after: 'later' },
    })
    const chatter = noticeRow('n1', 'Started a new qwen session.')
    const failure = chatMessageFromThreadRow({ role: 'status', kind: 'transport_error', content: 'AnythingLLM upstream error: invalid model', transport_event_id: 'message-response-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }, 4)

    const readonlyWire = messagesFromThreadPayload({turns: [], ui_events: [{ role: 'status', kind: 'native_history_readonly', content: 'Qwen history restored; continuation not verified.' }]})[0]
    const parsedReadonly = parseThreadMessage(readonlyWire)
    expect(parsedReadonly?.kind).toBe('native_history_readonly')
    const readonly = chatMessageFromThreadRow(parsedReadonly!, 5)
    for (const mode of ['none', 'popups', 'inline'] as NotificationMode[]) {
      localStorage.clear()
      setMode(mode)
      const view = render(
        <ToastProvider autoExpire={false}>
          <ChatMessageList
            {...baseProps([carried, limited, chatter, failure, readonly], { CarriedSummaryBlock })}
          />
        </ToastProvider>,
      )
      // A boundary the operator opens, and a countdown with a click-through:
      // a toast cannot hold either, so neither follows the mode.
      expect(screen.getByTestId('carried-summary')).toBeInTheDocument()
      expect(screen.getByTestId('rate-limit')).toBeInTheDocument()
      expect(screen.getByTestId('chat-transport-status')).toHaveTextContent('AnythingLLM upstream error: invalid model')
      expect(screen.getByTestId('chat-native-history-readonly')).toHaveTextContent('Qwen history restored; continuation not verified.')
      expect(screen.queryByTestId('bubble')).toBeNull()
      // …and neither is chatter in a suppressed mode.
      if (mode === 'inline') {
        expect(screen.getByTestId('chat-status')).toHaveTextContent(
          'Started a new qwen session.',
        )
      } else {
        expect(screen.queryByTestId('chat-status')).toBeNull()
      }
      view.unmount()
    }
  })

  it('changing the pref reaches a mounted transcript without a reload', () => {
    setMode('none')
    render(<ChatMessageList {...baseProps([noticeRow('n1', 'Started a new qwen session.')])} />)
    expect(screen.queryByTestId('chat-status')).toBeNull()

    act(() => {
      setMode('inline')
      window.dispatchEvent(new CustomEvent('swarm:notification-modes-changed'))
    })
    expect(screen.getByTestId('chat-status')).toHaveTextContent('Started a new qwen session.')
  })

  it('suppressing the row does not stop the transcript from holding the turn', () => {
    // Presentation, not delivery. The message is still in `messages` and still
    // has its row key — nothing about the transcript is lost by `none`.
    setMode('none')
    const rows = [
      noticeRow('n1', 'Started a new qwen session.'),
      { key: 'u1', role: 'user', text: 'hello', ts: '2026-09-05T12:00:01Z', streaming: false },
      { key: 'a1', role: 'assistant', text: 'hi there', ts: '2026-09-05T12:00:02Z', streaming: false },
    ]
    render(<ChatMessageList {...baseProps(rows)} />)

    expect(screen.queryByTestId('chat-status')).toBeNull()
    expect(screen.getByText('hello')).toBeInTheDocument()
    expect(screen.getByText('hi there')).toBeInTheDocument()
  })

  it('a rate-limit row is not a toast even under popups', () => {
    setMode('popups')
    const opening = { key: 'u1', role: 'user', text: 'hello', ts: '2026-09-05T11:59:00Z', streaming: false }
    const view = (messages: any[]) => (
      <ToastProvider autoExpire={false}>
        <ChatMessageList {...baseProps(messages)} />
      </ToastProvider>
    )
    const { rerender } = render(view([opening]))
    // A live countdown plus a click-through to the provider's settings. Neither
    // survives being flattened into a toast, so this row never follows the mode.
    act(() => {
      rerender(
        view([
          opening,
          noticeRow('r1', 'Rate limited.', {
            rateLimit: { wait_seconds: 30, provider: 'grok', retry_after: 'later' },
          }),
          noticeRow('n1', 'Started a new qwen session.'),
        ]),
      )
    })
    expect(screen.getByTestId('rate-limit')).toBeInTheDocument()
    // Exactly one, and it is the chatter's — not the rate limit's.
    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toContain('Started a new qwen session.')
  })
})

/* The selector and the transcript read the same value, through the same store.
   Asserting the resolution once here means a change that only repoints one of
   the two would go red here rather than silently diverging in the pane. */
describe('#1874 the settings selector resolves the same store the transcript does', () => {
  beforeEach(() => localStorage.clear())

  const ModeProbe = () => <span data-testid="probe">{useNotificationMode()}</span>

  it('reports the stored mode for the live tier', () => {
    setMode('inline')
    render(<ModeProbe />)
    expect(screen.getByTestId('probe')).toHaveTextContent('inline')

    act(() => setMode('popups'))
    expect(screen.getByTestId('probe')).toHaveTextContent('popups')
  })
})

describe('group handoff navigation', () => {
  const group = { id: 'an actual group', members: [{ id: 'writer' }, { id: 'reviewer' }] }
  const message = chatMessageFromThreadRow({
    role: 'status',
    ts: '2026-11-20T16:00:00Z',
    content: JSON.stringify({
      type: 'group_handoff',
      team_id: group.id,
      text: 'handoff: Writer → Reviewer',
    }),
  }, 0)

  function LocationProbe() {
    return <output data-testid="handoff-location">{useLocation().search}</output>
  }

  it('navigates to the recorded group thread even when mechanical notices are hidden', () => {
    setMode('none')
    render(
      <MemoryRouter initialEntries={['/chat?blueprint=writer']}>
        <LocationProbe />
        <ChatMessageList {...baseProps([message], { teams: [group] })} />
      </MemoryRouter>,
    )
    const link = screen.getByRole('link', { name: 'handoff: Writer → Reviewer' })
    expect(link).toHaveAttribute('href', '/chat?team=an%20actual%20group&members=all')
    fireEvent.click(link)
    expect(screen.getByTestId('handoff-location')).toHaveTextContent('?team=an%20actual%20group')
  })

  it('keeps the notice readable when the recorded group no longer exists', () => {
    const alternate = { ...group, id: 'different-group' }
    render(
      <MemoryRouter>
        <ChatMessageList {...baseProps([message], { teams: [alternate] })} />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('link', { name: 'handoff: Writer → Reviewer' })).toBeNull()
    expect(screen.getByText('handoff: Writer → Reviewer')).toBeVisible()
  })
})

it('keeps a typed transport error literal even when the text looks like a handoff', () => {
  const literal = JSON.stringify({ type: 'group_handoff', team_id: 'example', text: 'Routed elsewhere' })
  const failure = chatMessageFromThreadRow({
    role: 'status',
    kind: 'transport_error',
    content: literal,
    transport_event_id: 'message-response-typed-error',
  }, 7)
  expect(failure).toMatchObject({
    key: 'message-response-typed-error',
    role: 'status',
    kind: 'transport_error',
    text: literal,
    responseError: true,
  })
  expect(failure.handoffTeamId).toBeUndefined()
})
