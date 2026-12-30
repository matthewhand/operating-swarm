/**
 * The transcript's head carries no divider, and nothing is left orphaned by that.
 *
 * What the operator reported
 * --------------------------
 * A freshly opened chat rendered `--Today--` above its first message. That row
 * is a boundary marker, and a boundary needs something above it to be a
 * boundary; with no preceding message it divides nothing, so it was chrome
 * announcing a stretch of transcript that did not exist yet.
 *
 * The condition implemented, and the one rejected
 * ------------------------------------------------
 * `chatTimeline` suppresses the head marker on **"no preceding message"**. It
 * does NOT suppress on "this is the initial paint", and the difference is not
 * academic:
 *
 *   - A derivation that read render history could not be re-derived. Hydration,
 *     a reload, a window widening and a re-render minutes later each re-run the
 *     walk; under an initial-paint condition the SAME conversation would render
 *     differently depending on whether it was opened empty or already loaded.
 *   - Worse, it would pop. A chat opened empty and then receives its first
 *     message would acquire a divider at the moment that message lands, under
 *     the reader — the more jarring version of the thing being removed.
 *   - "No preceding message" is a fact about the transcript, not about the
 *     moment a component happened to mount.
 *
 * The case the two disagree on, covered below rather than wished away: a chat
 * opened at 3am whose first message is from yesterday has a preceding PERIOD
 * (yesterday) but no preceding MESSAGE. Under the rejected condition it would
 * keep `Yesterday` above its first message. Under the implemented one it opens
 * with no divider — which is what was asked for, since "Yesterday" at the head
 * of a transcript is a period label with nothing behind it.
 *
 * Accessibility, and why there is nothing to migrate
 * --------------------------------------------------
 * The brief for this was that suppressing a rule must not orphan its
 * `aria-label` or leave an `aria-activedescendant` pointing at a node that is
 * not rendered. The answer here is structural rather than a transfer: a divider
 * is not rendered-then-hidden, it is never derived, so there is no orphaned
 * label and no dangling reference to fix. That holds because of two facts about
 * the derivation, both asserted below:
 *
 *   1. A long-break separator needs a MEASURED gap between two rows, so its
 *      earliest possible index is 1 — it can never be the first entry of the
 *      walk, at the top of a conversation or at the top of a mounted window.
 *      A pause is therefore never suppressed, which is why no pause label ever
 *      needs to move onto the following message: there is no case where a
 *      screen-reader user would otherwise lose one.
 *   2. The only kind of divider that CAN lead the walk is the day marker, and
 *      what it carries is VISIBLE TEXT (`<span>Today</span>`), not an accessible
 *      name. Suppressing it removes the text with the row rather than leaving a
 *      label describing chrome that is no longer drawn.
 *
 * The paused transcript is asserted end to end as well: a screen reader can
 * still find every pause by its accessible name after the change, and the rules
 * that carry them are untouched.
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
  interleaveTimelineMarkers,
  dayLabelFor,
  timelineMarkersFor,
} from '../../../lib/chatTimeline'
import {
  interleaveTranscriptRows,
  timeSeparatorsFor,
  HOUR_MS,
} from '../../../lib/chatTimeSeparators'
import {
  DEFAULT_TRANSCRIPT_SEPARATOR_PREFS,
  saveTranscriptSeparatorPrefs,
} from '../../../lib/responsivePrefs'

vi.mock('../../lib/api', () => ({
  configuredRemotes: () => [],
}))

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

/**
 * A fixture instant written as LOCAL calendar components — the reader's own wall
 * clock — returned as the ISO string a server would have sent.
 *
 * This suite is entirely about WHICH DAY a row falls on: `chatTimeline` compares
 * `getFullYear/getMonth/getDate`, and `Today`/`Yesterday` are the reader's days,
 * not UTC's. A `'…Z'` literal therefore describes a different conversation
 * depending on the zone the run starts in — `2026-09-26T13:00:00Z` is 23:00 on
 * the 26th in Sydney and 06:00 on the 26th in Los Angeles, so one fixture was a
 * same-day afternoon in one process and an overnight step in another. Under
 * `TZ=UTC` this helper returns byte-identical strings to the literals it replaces,
 * so no UTC expectation moved.
 */
function localTs(y: number, m: number, d: number, H = 0, M = 0, S = 0): string {
  return new Date(y, m, d, H, M, S, 0).toISOString().replace(/\.000Z$/, 'Z')
}

/** 21:00 on the 26th, local — the reader's clock for every fixture here. */
const NOW = new Date(2026, 8, 26, 21, 0, 0, 0)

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
    nowMs: NOW.getTime(),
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

const HOURS = DEFAULT_TRANSCRIPT_SEPARATOR_PREFS.desktop
/** One afternoon, no silence long enough to mark. */
function afternoon() {
  return [
    row('user', localTs(2026, 8, 26, 13), 'hello'),
    row('assistant', localTs(2026, 8, 26, 13, 0, 20), 'hi there'),
  ]
}

function listChildren(container: HTMLElement): Element[] {
  const list = container.querySelector('[data-testid="chat-messages-container"]')
  return Array.from(list?.children ?? [])
}

/**
 * How many pauses a screen reader can find in the rendered transcript.
 *
 * Counted over BOTH carriers on purpose. A pause is reachable as the accessible
 * NAME of the long-break rule, or as real text inside the day boundary it was
 * folded onto — and the number a reader can find must equal the number of
 * measured gaps whichever carrier holds it. Counting only one carrier is what
 * would let a folded pause silently vanish from this file's own property.
 */
function pausesFoundIn(container: HTMLElement): number {
  const names = container.querySelectorAll('[aria-label^="Conversation paused for"]').length
  const folded = Array.from(container.querySelectorAll('.sr-only')).filter((node) =>
    (node.textContent ?? '').includes('Conversation paused for'),
  ).length
  return names + folded
}

describe('a freshly opened chat has no divider above its first message', () => {
  it('renders the head divider the operator reported, before the change', () => {
    // Stated as a fact about the derivation rather than as a diff: `rowsAbove`
    // is what puts a marker back on a mounted block that has conversation above
    // it, so the pre-change shape (a marker on the first row with nothing above
    // it) is one argument away and can be read directly.
    const rows = afternoon()
    expect([...timelineMarkersFor(rows, NOW, 3).keys()]).toEqual([0])
    // With nothing above — the whole conversation — nothing is emitted.
    expect(timelineMarkersFor(rows, NOW).size).toBe(0)
  })

  it('renders no marker and no separator above the first row in the DOM', () => {
    const { container } = render(<ChatMessageList {...baseProps(afternoon())} />)
    expect(screen.queryByTestId('timeline-marker')).toBeNull()
    expect(screen.queryByTestId('time-separator')).toBeNull()
    // Not "the count is zero" — the transcript's first child is a message row,
    // so there is no chrome row of any kind above it.
    const first = listChildren(container)[0]
    expect(first?.getAttribute('data-message-key')).toBe(
      `user-${localTs(2026, 8, 26, 13)}-hello`,
    )
    expect(first?.getAttribute('data-testid')).toBeNull()
  })

  it('keeps every divider that has a message above it', () => {
    // The whole point of keying on "no preceding message" rather than on
    // position: a transcript that runs for days is still marked at every
    // boundary, and only its head is not.
    const messages = [
      row('user', localTs(2026, 8, 24, 9), 'thursday'),
      row('assistant', localTs(2026, 8, 24, 9, 0, 10), 'thursday answer'),
      row('user', localTs(2026, 8, 25, 11), 'friday'),
      row('assistant', localTs(2026, 8, 26, 13), 'saturday'),
    ]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    const markers = screen.getAllByTestId('timeline-marker')
    // Two boundaries: thursday→friday and friday→saturday. Not three — the
    // thursday row that opens the transcript is not a boundary, it is the
    // beginning of one.
    expect(markers).toHaveLength(2)
    expect(markers.map((node) => node.getAttribute('data-marker-kind'))).toEqual([
      'day',
      'day',
    ])
    // Both sit ABOVE a message that itself has a message above it, so neither is
    // the head of the transcript. Read off the rendered ORDER rather than off
    // the label text, because a day label is relative to the wall clock the
    // walk was handed and is not this test's subject. The neighbour of a marker
    // may itself be a separator — both can claim one gap's row — so the claim is
    // "a message precedes it", not "a message immediately follows it".
    const kids = listChildren(container)
    expect(kids[0].getAttribute('data-testid')).toBeNull()
    for (const marker of markers) {
      const at = kids.indexOf(marker)
      expect(at).toBeGreaterThan(0)
      expect(
        kids.slice(0, at).some((child) => child.hasAttribute('data-message-key')),
        'a marker was emitted with no message above it',
      ).toBe(true)
    }
  })

  it('renders nothing for a conversation whose only row is from a previous day', () => {
    // The case the two conditions disagree on, decided and asserted. Opened at
    // 3am with yesterday's first message: there IS a preceding period and NO
    // preceding message. The rejected "initial paint" condition would keep a
    // `Yesterday` heading here.
    const messages = [row('user', localTs(2026, 8, 25, 22), 'left this here last night')]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(screen.queryByTestId('timeline-marker')).toBeNull()
    expect(screen.queryByText(/Yesterday/)).toBeNull()
    expect(listChildren(container)[0].getAttribute('data-message-key')).toBe(
      `user-${localTs(2026, 8, 25, 22)}-left this here last night`,
    )
  })

  it('is stable across re-derivation, which an initial-paint rule could not be', () => {
    // The rejected condition, shown failing: under "initial paint" the head
    // divider's presence would depend on when the walk ran, so the same rows
    // could produce two different transcripts. Under "no preceding message" the
    // derivation is a pure function and returns the identical list every time —
    // which is the property the #1923 suites already rely on for separators.
    const messages = afternoon()
    const items = buildDisplayItems(messages, [])
    const first = interleaveTranscriptRows(items, messages, HOURS, NOW)
    const second = interleaveTranscriptRows(items, messages, HOURS, NOW)
    const underNewClock = interleaveTranscriptRows(
      items,
      messages,
      HOURS,
      new Date(2026, 8, 28, 3, 0, 0, 0),
    )
    expect(second).toEqual(first)
    expect(underNewClock).toEqual(first)
    expect(first.map((entry: any) => entry.kind)).toEqual(['message', 'message'])
  })
})

describe('a mounted block that has conversation above it is still dated', () => {
  it('keeps the marker at the head of a window, because rows are above it', () => {
    // The asymmetry with the long-break separator is deliberate and this is the
    // half that says why: a window hides rows but does not delete them, and the
    // window notice above the block already tells the reader so. Dropping the
    // marker here would leave a mounted block with no indication of when it
    // starts — the exact complaint the window's own suite raises.
    // Three days, in order, so the window lands on a genuinely later stretch.
    const messages = [
      row('user', localTs(2026, 8, 24, 9), 'thursday'),
      row('assistant', localTs(2026, 8, 24, 9, 0, 10), 'thursday answer'),
      row('user', localTs(2026, 8, 25, 11), 'friday'),
      row('assistant', localTs(2026, 8, 26, 13), 'saturday'),
    ]
    const { container } = render(
      <ChatMessageList
        {...baseProps(messages, { renderWindowStart: 3, hasEarlierMessages: true })}
      />,
    )
    // One mounted row, and it is dated: there are three real rows above it, so
    // this is a block that begins somewhere rather than a conversation that
    // begins here.
    const markers = screen.getAllByTestId('timeline-marker')
    expect(markers).toHaveLength(1)
    expect(markers[0].getAttribute('data-marker-kind')).toBe('day')
    // Above the first mounted row, and the notice about the hidden rows is above
    // THAT — so this marker has something above it, unlike the fresh-chat case.
    const kids = listChildren(container)
    const notice = kids.findIndex(
      (child) => child.getAttribute('data-testid') === 'transcript-window-status',
    )
    expect(notice).toBeGreaterThanOrEqual(0)
    expect(notice).toBeLessThan(kids.indexOf(markers[0]))
    expect(kids[kids.indexOf(markers[0]) + 1].hasAttribute('data-message-key')).toBe(true)
  })

  it('dates the block from the first mounted row, not from the first row of all', () => {
    // `rowsAbove` is the count of unmounted rows; the derivation reads it for
    // presence, and the WINDOW does the slicing, so the marker is anchored on
    // the row the reader can actually see. Asserted through the derivation
    // directly so the anchor is the claim rather than a consequence.
    const sliced = [row('user', localTs(2026, 8, 25, 11), 'first mounted'), { role: 'assistant', ts: localTs(2026, 8, 25, 11, 0, 5), key: 'a', text: '', streaming: false }]
    const markers = timelineMarkersFor(sliced, NOW, 4)
    expect([...markers.keys()]).toEqual([0])
    expect(markers.get(0)).toMatchObject({ kind: 'day', label: 'Yesterday' })
  })
})

describe('no pause is lost, and nothing is left orphaned', () => {
  it('cannot derive a separator at the head of a walk, at either head', () => {
    // The structural reason no pause label ever needs transferring. A separator
    // requires a measured gap, so its earliest index is 1 whatever the caller
    // says about rows above — asserted for both `rowsAbove` values so a future
    // window argument cannot open that door.
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
    ]
    expect([...timeSeparatorsFor(messages, HOURS).keys()]).toEqual([1])
    const items = buildDisplayItems(messages, [])
    expect(
      interleaveTranscriptRows(items, messages, HOURS, NOW, 0).map((e: any) => e.kind),
    ).toEqual(['message', 'time-separator', 'message'])
    // With rows above the window, the day marker may lead — but never a
    // separator, and never both.
    const windowed = interleaveTranscriptRows(items, messages, HOURS, NOW, 5)
    expect(windowed.map((e: any) => e.kind)).toEqual([
      'marker',
      'message',
      'time-separator',
      'message',
    ])
  })

  it('leaves the walk never starting with a separator, over a matrix of shapes', () => {
    // The invariant as a property of the function rather than of one fixture:
    // for every transcript shape the walk can be handed, the first entry is
    // never a separator. A summary anchored at the very start is included
    // because it is the one display item that can sit above index 0.
    const shapes: Array<{ name: string; rows: any[]; items: any[] }> = []
    const twoRows = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
    ]
    shapes.push({
      name: 'messages with a long gap',
      rows: twoRows,
      items: buildDisplayItems(twoRows, []),
    })
    shapes.push({
      name: 'a summary covering the first row',
      rows: twoRows,
      items: [
        { kind: 'summary', summary: { id: 1, span: { start: 0, end: 0 } } },
        { kind: 'message', message: twoRows[1] },
      ],
    })
    shapes.push({
      name: 'a status row above the first message',
      rows: [
        { key: 's', role: 'status', ts: localTs(2026, 8, 26, 8), text: 'working', streaming: false },
        ...twoRows,
      ],
      items: [
        { kind: 'message', message: { key: 's', role: 'status', ts: localTs(2026, 8, 26, 8), text: 'working', streaming: false } },
        ...buildDisplayItems(twoRows, []),
      ],
    })
    for (const shape of shapes) {
      for (const rowsAbove of [0, 3]) {
        const out = interleaveTranscriptRows(
          shape.items,
          shape.rows as any,
          HOURS,
          NOW,
          rowsAbove,
        )
        expect(
          (out[0] as any)?.kind,
          `${shape.name} with rowsAbove=${rowsAbove} starts the walk with a separator`,
        ).not.toBe('time-separator')
      }
    }
  })

it('finds every pause by its accessible name after the change', () => {
    // The end-to-end answer to "a screen reader should not lose the pause". Every
    // pause is still reachable by the name that states it, and the number of
    // pauses equals the number of measured gaps — so if suppression ever started
    // eating a pause, this count would drop and the name query would fail.
    //
    // RESTATED, not weakened. This block used to assert that all three of its
    // gaps render as `role="separator"` rows reachable by accessible name. That
    // was true while a pause got a rule of its own; the operator's report that a
    // day heading is "immediately followed by a full-width divider" made the
    // adjacent-day case ONE row instead, so a fixture made entirely of
    // adjacent-day gaps no longer has any separator to find. The property this
    // test exists to protect is unchanged — a screen reader can find every
    // pause, and the count of pauses equals the count of measured gaps — so it
    // is now asserted over BOTH carriers with each exercised at least once: the
    // same-day gap still draws the rule it always drew, and the adjacent-day gap
    // carries its pause on the day boundary.
    const sameDayGap = [
      row('user', localTs(2026, 8, 26, 8), 'morning'),
      row('assistant', localTs(2026, 8, 26, 13), 'afternoon'),
    ]
    const adjacentDayGap = [
      row('user', localTs(2026, 8, 25, 22), 'last night'),
      row('assistant', localTs(2026, 8, 26, 9), 'this morning'),
    ]
    // Same-day gaps render as the rule that carries the name as its accessible
    // name; they are the case the old fixture was reaching for, and they must
    // keep working exactly as before.
    const sameDay = render(<ChatMessageList {...baseProps(sameDayGap)} />)
    const rules = screen.getAllByTestId('time-separator')
    expect(rules).toHaveLength(1)
    for (const node of rules) {
      expect(node).toHaveAttribute('role', 'separator')
      expect(node.getAttribute('aria-label')).toMatch(/^Conversation paused for /)
      const at = listChildren(sameDay.container).indexOf(node)
      expect(at).toBeGreaterThan(0)
      expect(
        listChildren(sameDay.container)
          .slice(0, at)
          .some((child) => child.hasAttribute('data-message-key')),
        'a separator was emitted with no message above it',
      ).toBe(true)
    }
    // Reachable by name, which is how a screen reader finds a rule that draws
    // nothing and says nothing in pixels.
    const byName = (name: string) =>
      screen
        .getAllByRole('separator', { name })
        .map((node) => rules.indexOf(node as unknown as HTMLElement))
    expect(byName('Conversation paused for 5 hours')).toEqual([0])
    // Every rendered separator is found by its own name — no unnamed rule, and
    // no name that resolves to nothing.
    for (const node of rules) {
      expect(byName(node.getAttribute('aria-label') as string).length).toBeGreaterThan(0)
    }
    expect(pausesFoundIn(sameDay.container)).toBe(1)
    sameDay.unmount()

    // The adjacent-day gap: one row, and the pause is still announced. The row
    // is the day boundary (its visible text names the day), and the pause is
    // real text inside it rather than an attribute only some readers implement.
    const folded = render(<ChatMessageList {...baseProps(adjacentDayGap)} />)
    expect(screen.queryAllByTestId('time-separator')).toHaveLength(0)
    const boundary = screen.getByTestId('timeline-marker')
    expect(boundary).toHaveAttribute('data-marker-kind', 'day')
    // The day attribution is the visible half of the row and is derived by the
    // same function the list itself uses, so this does not depend on the wall
    // clock the run happened to start at.
    //
    // No `now` is passed on purpose, on BOTH sides. `ChatMessageList` hands the
    // walk `undefined` for its clock ("this list has never read a clock of its
    // own, and a day label relative to the wall clock is the existing
    // contract"), so `dayLabelFor` falls back to `new Date()` in the rendered row
    // too. Passing `NOW` here would compare the fixture against a DIFFERENT clock
    // than the component used — measured: with `NOW` supplied this assertion read
    // `'Today'` against a rendered `'Sat, Sep 26, 2026'`. Matching the contract
    // is what makes the comparison independent of the day the run happened on.
    const visible = boundary.firstElementChild as HTMLElement
    expect(visible.textContent).toBe(dayLabelFor(new Date(localTs(2026, 8, 26, 9))))
    expect(boundary).toHaveAttribute('data-pause-ms', String(11 * HOUR_MS))
    const spoken = boundary.querySelector('.sr-only')
    expect(spoken?.textContent).toBe('. Conversation paused for 11 hours')
    // Two spans, and neither is doing the other's job: the day label is visible
    // text, the pause is the clipped one. A single span holding both would mean
    // the pause had become visible chrome again.
    expect(boundary.querySelectorAll('span')).toHaveLength(2)
    expect(spoken).not.toBe(visible)
    // The pause text is in the accessibility tree and out of the visual one: it
    // is the clipped `sr-only` utility, which is the difference between a reader
    // hearing it and not. `display:none` would silence it.
    expect(spoken?.closest('.os-chat-status')).toBe(boundary)
    // One boundary, sitting above a row that has conversation above it — so it
    // still divides rather than heading.
    const children = listChildren(folded.container)
    const at = children.indexOf(boundary)
    expect(at).toBeGreaterThan(0)
    expect(
      children.slice(0, at).some((child) => child.hasAttribute('data-message-key')),
    ).toBe(true)
    // And the count of pauses a reader can find still equals the number of
    // measured gaps — one gap, one carrier, whichever it is.
    expect(pausesFoundIn(folded.container)).toBe(1)
  })

  it('points no aria-activedescendant at anything, and has nothing to orphan', () => {
    // The brief's second accessibility requirement, as a structural fact. The
    // transcript is not a composite widget, so no `aria-activedescendant` is
    // declared; and because a suppressed divider is never derived, no attribute
    // anywhere refers to a divider that is not rendered. A test that introduced
    // one on a node that could be unmounted would fail here first.
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 13), 'b'),
    ]
    const { container } = render(<ChatMessageList {...baseProps(messages)} />)
    expect(container.querySelectorAll('[aria-activedescendant]')).toHaveLength(0)
    // Every label that names a pause lives on a node that IS rendered, and
    // every rendered separator has exactly one.
    const labelled = container.querySelectorAll('[aria-label*="Conversation paused"]')
    const separators = container.querySelectorAll('[role="separator"]')
    expect(labelled).toHaveLength(separators.length)
    expect(labelled.length).toBeGreaterThan(0)
    // `aria-describedby` would be the other way to point at a node, and the
    // transcript uses it nowhere — asserted so the claim covers both.
    expect(container.querySelectorAll('[aria-describedby]')).toHaveLength(0)
  })

  it('has no label left pointing at a marker that was suppressed', () => {
    // Belt and braces on the same property from the derivation's side: the
    // #1274 interleave, handed a transcript with nothing above its head, emits
    // no marker item at all, so no `key` exists for anything to reference.
    const rows = afternoon()
    const out = interleaveTimelineMarkers(
      buildDisplayItems(rows, []),
      rows,
      NOW,
    ) as any[]
    expect(out.map((entry) => entry.kind)).toEqual(['message', 'message'])
    expect(out.some((entry) => entry.key?.startsWith?.('tl-'))).toBe(false)
  })

  it('does not disturb the separator after a window widens over it', () => {
    // The #1923 boundary contract, re-checked here because this change touched
    // the walk's arguments: one gap, one divider, before and after widening —
    // and widening does not bring a day marker back at the new head when the
    // window has closed entirely.
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 9, 0, 4), 'b'),
      row('user', localTs(2026, 8, 26, 14), 'c'),
      row('assistant', localTs(2026, 8, 26, 14, 0, 4), 'd'),
    ]
    // The four-hour gap opens INTO row 2, which is the first mounted row, so the
    // window hides the row that started it and there is nothing to measure
    // against: no divider yet.
    const narrow = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 2, hasEarlierMessages: true })} />,
    )
    expect(screen.queryAllByTestId('time-separator')).toHaveLength(0)
    narrow.unmount()
    // Widening brings the earlier row back, and with it the one divider — not
    // two. This is the #1923 boundary contract, re-checked because this change
    // added an argument to the walk.
    const wide = render(
      <ChatMessageList {...baseProps(messages, { renderWindowStart: 0 })} />,
    )
    expect(screen.getAllByTestId('time-separator')).toHaveLength(1)
    // Whole conversation now: the divider survives, and the head is still a
    // message rather than a heading, because at zero there is nothing above it.
    expect(screen.queryByTestId('timeline-marker')).toBeNull()
    wide.unmount()
  })

  it('leaves the window threshold preference in charge of where a pause starts', () => {
    // The operator's stored threshold is still what decides whether a gap is
    // marked at all — the head suppression is about position, not about the
    // duration, and must not quietly raise or lower the bar.
    // 24h is the widest break the preference will store — `coerceSeparatorThreshold`
    // clamps anything above it, so that is the ceiling this test can actually
    // raise to. The gap is 2 days, so a 24h threshold still marks it; the
    // transcript below uses a 14-hour gap so raising the bar does silence it.
    saveTranscriptSeparatorPrefs({
      mobile: { thresholdMinutes: 60 * 24 },
      tablet: { thresholdMinutes: 60 * 24 },
      desktop: { thresholdMinutes: 60 * 24 },
    })
    try {
      const messages = [
        row('user', localTs(2026, 8, 26, 9), 'a'),
        row('assistant', localTs(2026, 8, 26, 23), 'b'),
      ]
      const raised = render(<ChatMessageList {...baseProps(messages)} />)
      expect(screen.queryByTestId('time-separator')).toBeNull()
      // The 2h resumed marker is a SEPARATE tier and still fires, which is the
      // point: raising the break threshold mutes the duration rule, not the
      // whole idea that the thread was away. Asserted so a future change cannot
      // quietly couple them.
      const resumed = screen.getAllByTestId('timeline-marker')
      expect(resumed).toHaveLength(1)
      expect(resumed[0].getAttribute('data-marker-kind')).toBe('resumed')
      raised.unmount()

      saveTranscriptSeparatorPrefs({
        mobile: { thresholdMinutes: 60 },
        tablet: { thresholdMinutes: 60 },
        desktop: { thresholdMinutes: 60 },
      })
      const restored = render(<ChatMessageList {...baseProps(messages)} />)
      expect(screen.getAllByTestId('time-separator')).toHaveLength(1)
      expect(
        screen.getByRole('separator', { name: 'Conversation paused for 14 hours' }),
      ).toBeInTheDocument()
      restored.unmount()
    } finally {
      localStorage.clear()
    }
  })

  it('still shows a pause when the reader loads the rows above the window', () => {
    // The click path, because "load earlier messages" changes `rowsAbove` and
    // therefore whether a leading day marker exists. Loading must not leave a
    // transcript whose head changed shape for a reason nothing announced.
    const onLoadEarlierMessages = fn()
    const messages = [
      row('user', localTs(2026, 8, 26, 9), 'a'),
      row('assistant', localTs(2026, 8, 26, 9, 0, 4), 'b'),
      row('user', localTs(2026, 8, 26, 14), 'c'),
    ]
    const props = baseProps(messages, {
      renderWindowStart: 2,
      hasEarlierMessages: true,
      onLoadEarlierMessages,
    })
    const { rerender } = render(<ChatMessageList {...props} />)
    fireEvent.click(screen.getByTestId('load-earlier-messages'))
    rerender(
      <ChatMessageList
        {...baseProps(messages, { renderWindowStart: 0, hasEarlierMessages: true, onLoadEarlierMessages })}
      />,
    )
    // Two views, one gap: the divider above `c` survives the widening, and the
    // head is a message rather than a heading, because at zero there is nothing
    // above it.
    expect(screen.getAllByTestId('time-separator')).toHaveLength(1)
    expect(screen.queryByTestId('timeline-marker')).toBeNull()
  })
})