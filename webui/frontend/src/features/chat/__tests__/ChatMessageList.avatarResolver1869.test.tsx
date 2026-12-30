/**
 * #1869 — the transcript's own seat faces ask the one avatar resolver.
 *
 * The row face (`bubbleAvatar`) and the PR-opened card's opener face each read
 * `selectedAgent.avatar_path` / `openerAgent.avatar_path`: one field out of the
 * four `seatAvatar.ts` owns. They are the same defect as the Add Bot menu's
 * single-field read, in a different file, and they are asserted here in the same
 * shape so the invariant is one thing rather than three:
 *
 *     *whatever `seatAvatarSrc(row)` returns is what the surface draws.*
 *
 * Asserted on what the row handed the face, not on source text. The stub avatar
 * renders the `src` it received as an `<img>`, so a subset read fails with the
 * dropped spelling named in the diff of the failure — and a test that grepped
 * for `seatAvatarSrc(` would pass on the import alone, which is why none of
 * these do.
 *
 * FAIL-BEFORE: `selectedAgent?.avatar_path` and `openerAgent?.avatar_path` are
 * the pre-change reads, so every case whose only populated spelling is `avatar`
 * or `src` rendered no face, and the "several spellings" case rendered
 * `avatar_path` by luck rather than by precedence.
 */
import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '../ChatMessageList'
import { seatAvatarSrc, SEAT_AVATAR_SRC_FIELDS } from '../../../lib/seatAvatar'

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

/** The bubble, rendered so the face the row handed it is actually in the DOM. */
function BubbleStub(props: any) {
  return (
    <div data-testid="bubble">
      {props?.avatar ?? null}
      {props?.text ?? null}
      {props?.children ?? null}
    </div>
  )
}

const fn = () => vi.fn(() => undefined)

/** The face slot, rendered so the assertion can read the URL the row passed it. */
function AvatarStub(props: any) {
  return (
    <img data-testid="row-face" alt="" src={props?.src ?? undefined} draggable={false} />
  )
}

/** The PR card, rendered so the opener face URL can be read off it. */
function PrOpenedStub(props: any) {
  return <div data-testid="pr-card" data-opener-face={props?.openerAvatarSrc ?? ''} />
}

const FACE: Record<(typeof SEAT_AVATAR_SRC_FIELDS)[number], string> = {
  avatarSrc: '/media/from-avatar-src.png',
  avatar_path: '/media/from-avatar-path.png',
  avatar: '/media/from-avatar.png',
  src: '/media/from-src.png',
}

function baseProps(overrides: Record<string, any> = {}) {
  return {
    AgentAvatar: AvatarStub,
    ChatMessageActions: stub('msg-actions'),
    ChatMessageBubble: BubbleStub,
    ChatNewRule: stub('new-rule'),
    CliSessionRecoveryBanner: stub('recovery'),
    DemoTourBanner: stub('tour'),
    IrcNoticeLine: stub('irc-notice'),
    MessageRowActions: stub('row-actions'),
    PrOpenedCard: PrOpenedStub,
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
    START_CONTEXT_FROM_HHERE_LABEL: 'Context from here',
    agentIdFromBlueprint: (id: string) => id,
    extractThinkingBlock: () => ({}),
    formatGapLabel: (ms: number) => `${Math.round(ms / 1000)}s`,
    formatRateLimitNotice: () => 'rate limited',
    getBubbleTheme: () => ({
      messageLayout: 'bubble',
      actionRowPlacement: 'flow',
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
    rawOffsetForMessage: () => 0,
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
    agentKind: 'api',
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
    isApiAgent: true,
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

const turn = (index: number, text: string, role = 'assistant') => ({
  key: `turn-${index}`,
  role,
  text,
  streaming: false,
})

const withDisplayItems = (messages: any[]) =>
  messages.map((message) => ({ kind: 'message' as const, message }))

const group = { id: 'working-group', members: [{ id: 'codey' }, { id: 'engineer' }] }

function renderRow(message: any, overrides: Record<string, any> = {}) {
  const messages = [message]
  const { container } = render(
    <ChatMessageList
      {...baseProps({
        messages,
        displayItems: withDisplayItems(messages),
        teamFromUrl: group.id,
        selectedTeam: group,
        ...overrides,
      })}
    />,
  )
  return container
}

/** The URL the row's face was actually given. */
function rowFaceSrc(container: HTMLElement): string | null {
  return container.querySelector('[data-testid="row-face"]')?.getAttribute('src') ?? null
}

describe('#1869 the group transcript row face asks the one resolver', () => {
  it.each([
    { teamFromUrl: '', selectedTeam: null },
    { teamFromUrl: group.id, selectedTeam: null },
    { teamFromUrl: group.id, selectedTeam: { ...group, sequential: true } },
  ])('does not mount a transcript face without a confirmed concurrent roster', (target) => {
    const container = renderRow(turn(0, 'Ready.'), {
      selectedAgent: { id: 'codey', name: 'Codey', avatar: FACE.avatar },
      ...target,
    })
    expect(container.querySelector('[data-testid="row-face"]')).toBeNull()
    expect(container).toHaveTextContent('Ready.')
  })

  it.each(SEAT_AVATAR_SRC_FIELDS)('draws the face the selected seat carries under %s', (field) => {
    const selectedAgent = { id: 'codey', name: 'Codey', [field]: FACE[field] }
    const container = renderRow(turn(0, 'Ready.'), { selectedAgent })

    expect(rowFaceSrc(container)).toBe(seatAvatarSrc(selectedAgent))
    expect(rowFaceSrc(container)).toBe(FACE[field])
  })

  it('draws the face the resolver names when the seat carries several spellings', () => {
    const selectedAgent = {
      id: 'codey',
      name: 'Codey',
      avatar_path: FACE.avatar_path,
      avatar: FACE.avatar,
      src: FACE.src,
    }
    const container = renderRow(turn(0, 'Ready.'), { selectedAgent })

    expect(rowFaceSrc(container)).toBe(seatAvatarSrc(selectedAgent))
    expect(rowFaceSrc(container)).toBe(FACE.avatar_path)
  })

  it('draws no face when the selected seat carries none of the four', () => {
    // Nothing to resolve is not an error and not a reason to invent a URL: the
    // themed default is what an absent face means.
    const container = renderRow(turn(0, 'Ready.'), { selectedAgent: { id: 'codey', name: 'Codey' } })

    expect(rowFaceSrc(container)).toBeNull()
  })

  it('asks the same resolver for the PR-opened card\'s opener face', () => {
    // A second surface, one bug. The opener is looked up against the same two
    // rosters the row uses, so its face came from the same single-field read.
    const opener = { id: 'engineer', name: 'Engineer', avatar: FACE.avatar }
    const container = renderRow({
      ...turn(1, ''),
      prOpened: { opener: { agentId: 'engineer', name: 'Engineer' } },
    }, { blueprints: [opener], cliAgents: [] })

    expect(container.querySelector('[data-testid="pr-card"]')?.getAttribute('data-opener-face')).toBe(
      seatAvatarSrc(opener),
    )
    expect(
      container.querySelector('[data-testid="pr-card"]')?.getAttribute('data-opener-face'),
    ).toBe(FACE.avatar)
  })
})
