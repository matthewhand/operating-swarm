/**
 * One prop bag for rendering `ChatMessageList` in a test.
 *
 * The component takes every card as a prop (the #856 extraction keeps the wiring
 * in `ChatPage`), so a test has to supply twenty stubs before it can assert
 * anything about a row. Four test files in this directory were each carrying
 * their own copy of that list, and they had already drifted — one of them
 * rendered the bubble without its avatar, so a test about the face passed
 * vacuously because the face was never in the DOM.
 *
 * So the bag lives here, once, and the two stubs that decide what a test can see
 * are spelled out rather than generated:
 *
 *   - `ChatMessageBubble` renders the `avatar` node it is handed and stamps
 *     `agentName` / `seatId`, so "the row's face" is observable;
 *   - `AgentAvatar` renders the `src` and `agentId` it received, so "which face,
 *     resolved from where" is observable.
 *
 * Everything else is a `div` with a testid, because nothing in these tests is
 * about it.
 */
import { vi } from 'vitest'
import type { ReactElement } from 'react'
import { buildDisplayItems, rawOffsetForMessage } from '../../../lib/chatCompact'
import { extractThinkingBlock } from '../../../lib/messageArtifacts'
import { getBubbleTheme } from '../../../lib/bubbleTheme'
import { isStatusRole } from '../../../lib/chatStatus'
import { agentIdFromBlueprint } from '../../../lib/agentChat'
import { resolveReplyQuote } from '../../../lib/bubbleSelection'

export const CHAT_LIST_FACE_TESTID = 'row-face'
export const CHAT_LIST_BUBBLE_TESTID = 'chat-bubble'

const stub = (testid: string) =>
  function Stub(props: any) {
    return <div data-testid={testid}>{props?.message?.text ?? props?.children ?? null}</div>
  }

const fn = () => vi.fn(() => undefined)

/** The face slot: the URL and the seat id the row actually handed the face. */
export function FaceStub(props: any) {
  return (
    <img
      data-testid={CHAT_LIST_FACE_TESTID}
      alt=""
      draggable={false}
      src={props?.src ?? undefined}
      data-face-agent={props?.agentId ?? ''}
    />
  )
}

/** The bubble, rendered so the face the row handed it is in the DOM. */
export function BubbleStub(props: any) {
  return (
    <div
      data-testid={CHAT_LIST_BUBBLE_TESTID}
      data-agent-name={props?.agentName ?? ''}
      data-seat-id={props?.seatId ?? ''}
    >
      {props?.avatar ?? null}
      {props?.message?.text ?? props?.text ?? props?.children ?? null}
    </div>
  )
}

/** The PR card, rendered so an opener face URL can be read off it. */
export function PrOpenedStub(props: any) {
  return <div data-testid="pr-card" data-opener-face={props?.openerAvatarSrc ?? ''} />
}

export function chatMessageListProps(overrides: Record<string, any> = {}) {
  return {
    AgentAvatar: FaceStub,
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
    SubagentFanOutBlock: stub('fanout'),
    SuggestionChips: stub('chips'),
    SummaryBlock: stub('summary-block'),
    SystemPreloadPill: stub('preload'),
    TeammateTaskCard: stub('teammate'),
    ToolCallPopup: stub('tool-popup'),
    SHOW_MESSAGE_ACTIONS: false,
    START_CONTEXT_FROM_HERE_LABEL: 'Context from here',
    agentIdFromBlueprint,
    extractThinkingBlock,
    formatGapLabel: (ms: number) => `${Math.round(ms / 1000)}s`,
    formatRateLimitNotice: () => 'rate limited',
    getBubbleTheme,
    isStatusRole,
    personaForAgentMessage: () => null,
    rawOffsetForMessage,
    resolveReplyQuote,
    themeUsesIrcGutter: () => false,
    editedAgentLabel: ({ name }: any) => name || '',
    settingsTargetForProvider: () => ({ section: 'llm', providerId: '' }),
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
    hiddenMessageKeys: [],
    hiddenSummaryIds: [],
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
    teamChatMemberId: null,
    threadKey: 'codey',
    threadReady: true,
    voiceBind: null,
    workingTip: 'Thinking…',
    ...overrides,
  } as any
}

/** Props for a list holding exactly `messages`, with display items built to match. */
export function chatMessageListPropsFor(
  messages: any[],
  overrides: Record<string, any> = {},
) {
  return chatMessageListProps({
    messages,
    displayItems: buildDisplayItems(messages, []),
    ...overrides,
  })
}

/** A `ChatMessage`-shaped assistant row. */
export function assistantTurn(
  index: number,
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { key: `turn-${index}`, role: 'assistant', text, streaming: false, ...extra }
}

export type HarnessElement = ReactElement
