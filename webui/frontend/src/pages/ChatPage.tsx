import { activityReveal, activityContextDestination } from '../lib/activityContext'
import { resolvePiModelChoice } from '../lib/piModelChoice'
import { ensureRailPreviewScope, getRailPreviewScope, isRailPreviewOwnerRevoked, refreshRailPreviewScope, subscribeRailPreviewScope } from '../lib/railPreviewScope'
import { useDecisionAttention, type DecisionReference } from '../features/chat/useDecisionAttention'
import { openTeamComposer } from '../components/teamComposerKernel'
import type { TeamSetupChoice } from '../components/DecisionControls'
import { HermesBrowse } from '../features/chat/HermesBrowse'
import { chatFolderParams } from '../lib/agentFolder'
import { onSpaFrame } from '../lib/spaSocket'
import { isDemoMode } from '../lib/demo/mode'
import { useComposerDraft, useComposerDraftIdentity } from '../features/chat/useComposerDraft'
import {
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { fleetNavigationForSeat } from '../lib/fleetNavigation'
import {
  chatHeaderSuppressed,
  setChatHeaderSuppressed,
  shouldShowChatHeader,
  subscribeChatHeaderSurface,
  useChatHeaderSuppressed,
} from '../lib/chatHeaderSurface'
import { ChatBottomDock } from '../features/chat/ChatBottomDock'
import { newConversationId } from '../lib/chatWs'
import { fetchAgyRouteReceipt, fetchProjectConversation } from '../lib/agentSessions'
import { useDraftPrincipal, usePerAgentDraft } from '../features/chat/usePerAgentDraft'
import { ChatOverlays } from '../features/chat/ChatOverlays'
import { AvatarWork } from '../features/chat/workspace/AvatarWork'
import { OpenRigQueue } from '../features/openrig/OpenRigQueue'
import { ChatWorkspace } from '../features/chat/workspace/ChatWorkspace'
import { ChiefAssignments } from '../features/chat/workspace/ChiefAssignments'
import { ChatTranscriptShell } from '../features/chat/ChatTranscriptShell'
import { herdrTreeRows, herdrSelectedTab, readHerdrMachine, rememberHerdrMachine, rememberHerdrTabTitle, herdrBinding, rememberHerdrBinding } from '../lib/herdrNative'
import HerdrNativeTerminal from '../components/HerdrNativeTerminal'
import { VERIFIED_REMOTE_CONVERSATION_EVENT } from '../components/searchPaletteKernel'
import { apiSessionKey, cliKey, remoteKey, hydrateSessionLabel, rememberSession } from '../lib/selectedSessionLabel'
import { renderRoutingPickerImpl } from '../features/chat/renderRoutingPicker'
import { ChatHeader } from '../features/chat/ChatHeader'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, Copy, FoldVertical, Folder, Layers, Mic, PanelLeft, Paperclip, Pencil, Plug, Plus, Reply, Settings, Sparkles, Square } from 'lucide-react'
import AgentAvatar from '../components/AgentAvatar'
import GroupAvatar from '../components/GroupAvatar'
import ChatMessageInput from '../components/ChatMessageInput'
import {
  ConfirmModal,
  useToast,
} from '../components/DaisyUI'
import {
  CLOSE_SETTINGS_EVENT,
  OPEN_SETTINGS_EVENT,
  SETTINGS_SECTION_PARAM,
  openSettingsSheet,
  resolveSettingsSectionId,
  settingsDetailFromQuery,
} from '../components/settings/kernel'
import RateLimitStatusLine from '../components/RateLimitStatusLine'
import {
  REMOTE_HEALTH_CHANGED_EVENT,
  isRemoteOffline,
  startRemoteHealthPolling,
  stopRemoteHealthPolling,
} from '../lib/remoteHealth' // #1196



import {
  getScopedSelectionText,
  resolveReplyQuote,
  type CachedBubbleSelection,
} from '../lib/bubbleSelection'
import {
  copyTextToClipboard,
  COPY_EMPTY_MESSAGE,
  COPY_EMPTY_TITLE,
  COPY_FAILED_MESSAGE,
  COPY_FAILED_TITLE,
} from '../lib/clipboard'
import { applyStarterPromptToDraft, parseStarterPrompts, resolveEffectiveStarterPrompts } from '../lib/starterPrompts'
import {
  AGENT_DROPDOWNS_CHANGED_EVENT,
  AGENT_SETTINGS_CHANGED_EVENT,
  fetchAgentSettings,
  loadAgentDropdownChoice,
  loadLocalNewChatPerTask,
  loadLocalUseSuggestions,
  openAgentEditor,
  type AgentSettingsChangedDetail,
} from '../lib/agentSettings'
import {
  EMPTY_VOICE_BIND,
  applyVoiceBindToSpeechSettings,
  nextAutoSpeakText,
  parseVoiceBind,
  type AgentVoiceBind,
} from '../lib/agentVoiceBind'
import { prefetchAgentMcpTools } from '../lib/mcpTurnParams'
import { openTeamEditor } from '../components/teamEditorKernel'
import PersonaRoster from '../components/PersonaRoster'
import {
  fetchUserPrefs,
  persistAgentDropdownChoice,
  USER_PREFS_CHANGED_EVENT,
  type UserPrefs,
} from '../lib/userPrefs'
import { localMemoryProjectForSections } from '../lib/railSections'
import {
  DEFAULT_CONTEXT_STRATEGY,
  DEFAULT_CULL_TRIGGER_PCT,
  START_CONTEXT_FROM_HERE_LABEL,
  START_CONTEXT_FROM_HERE_TOOLTIP,
  parseContextStrategy,
  parseCullTriggerPct,
  type ContextMeta,
  type ContextStrategy,
} from '../lib/contextCull'
import {
  navbarSeatCapabilities,
  parallelFanOutKindFor,
  seatOffersBackground,
  seatOffersInterrupt,
  type InterruptCapability,
} from '../lib/seatCapabilities'
import { useNavbarPickerPrefs } from '../features/chat/useNavbarPickerPrefs'

import { useRailChrome } from '../components/RailChrome'
import { ComputerControlStub } from '../components/ComputerControlStub'
import { NavbarRoutingPicker } from '../components/NavbarRoutingPicker'

import {
  AGENT_BUBBLE_THEME_STORAGE_KEY,
  BUBBLE_THEME_CHANGED_EVENT,
  BUBBLE_THEME_STORAGE_KEY,
  SESSION_BUBBLE_THEME_STORAGE_KEY,
  effectiveBubbleTheme,
  getBubbleTheme,
  loadBubbleTheme,
  type BubbleTheme,
} from '../lib/bubbleTheme'
import {
  IRC_GUTTER_CHANGED_EVENT,
  loadIrcGutterPx,
  themeUsesIrcGutter,
  saveIrcGutterPx,
  IRC_GUTTER_DEFAULT_PX,
} from '../lib/ircGutter'
import ReadAloudButton from '../components/ReadAloudButton'
import MessageRowActions from '../components/MessageRowActions'

import CliSessionSwitcher from '../components/CliSessionSwitcher'
import QuickWorkspacePicker from '../components/QuickWorkspacePicker'
import ApiSessionSwitcher from '../components/ApiSessionSwitcher'
import RemoteSessionSwitcher from '../components/RemoteSessionSwitcher'
import {
  fetchRemoteThreadSessions,
  fetchTrueForgeNavbarCatalog,
  isTrueForgeKind,
  isOctopKind,
  mostRecentRemoteSession,
  remoteAgentsFromOperate,
  remoteListsAgents,
  remoteListsSessions,
} from '../lib/remoteSessions'
import type { MemberSession } from '../lib/sessionPicker'
import type { CliRailAgent } from '../lib/api/types'
import type { RemoteEntry } from '../lib/remotesCatalog'
import { emptyArray } from '../lib/stableEmpty'

// #856 slice 2: summary card tree moved verbatim to features/chat/SummaryBlock.tsx.

import { ComposerSlashPopup } from '../components/ComposerSlashPopup'
import ComposerAttachChips from '../components/ComposerAttachChips'
import {
  filesFromList,
  readyAttachmentIds,
} from '../lib/chatAttachments'
import { composeOutboundDisplayText, trimOutboundChatText } from '../lib/voiceNotes'
import { composerMenuCapabilities } from '../lib/composerMenu'
import { applyRemoteRoutingChange } from '../lib/remoteRouting'
import {
  getRecentSlashIds,
} from '../lib/slashMenu'
import { apiManualChoice, chatModelChoices } from '../lib/chatModelChoices'
import { fetchCompanyRoute, modelForCompanyRoute } from '../lib/companyRoute'
import {
  apiGet,
  EMPTY_SPEECH,
  type SkillRecord,
  fetchBlueprints,
  fetchCliAgents,
  fetchCliModels,
  fetchDesignedAgents,
  fetchLlmProfiles,
  fetchRemotes,
  fetchSpeechSettings,
  fetchSupportContext,
  isAuthError,
  isThrottleError,
  operateRemote,
} from '../lib/api'
import {
  resolveTtsPath,
  speakCustom,
  speakSystem,
  type SpeechPath,
} from '../lib/speechRuntime'
import { SPEECH_QUERY_KEY, describeSpeechPath, parseSpeechSettings } from '../lib/speechSettings'
import {
  AGENT_CONVERSATION_EVENT,
  agentIdFromBlueprint,
  conversationIdForAgent,
  registerTaskSession,
  DEFAULT_AGENT_ID,
  fetchAgentThread,
  fetchEarlierAgentThreadPage,
  peekConversationIdForAgent,
  forgetMissingAgentConversation,
  hasStoredAgentConversationCandidates,
  rememberVerifiedAgentConversation,
  RENDER_WINDOW_ROWS,
  THREAD_PAGE_SIZE,
  toggleSummaryInContext,
  type ConversationSummary,
} from '../lib/agentChat'
import { canEditAgentMessages, classifyAgentKind, isSwarmOwnedAgent, type AgentKind } from '../lib/agentKind'
import { buildOutboundReplyText } from '../lib/replyQuote'
import {
  composerInsetCustomProperty,
} from '../lib/composerInset'
import {
  currentShowProviderResolved,
  COMPOSER_SHOW_PROVIDER_TIERS_EVENT,
  COMPOSER_REWRITE_ENABLED_EVENT,
  loadRewriteEnabled,
} from '../lib/composerAffordances'
import { subscribeViewportTier } from '../lib/responsivePrefs'
import {
  COMPOSER_SHOW_PROVIDER_SET_EVENT,
  COMPOSER_SHOW_PROVIDER_STORAGE_KEY,
} from '../lib/composerShowProvider'
import {
  buildDisplayItems,
  contextTextsForMeter,
  rawOffsetForMessage,
  summariesById,
} from '../lib/chatCompact'
import {
  buildCancelFanOutLegFrame,
  buildDetachToolFrame,
  buildQuestionAnswerFrame,
  buildQuestionCancelFrame,
  buildToolDecisionFrame,
} from '../lib/chatWs'
import type { FanOutLeg } from '../lib/runningCards'
import { ContextUsageBadge } from '../components/ContextUsageBadge'
import { AuxActivityIndicator } from '../components/AuxActivityIndicator'
import {
  requestAuxCancel,
  sweepAuxTasks,
  AUX_CANCEL_EVENT,
  type AuxTask,
} from '../lib/auxTasks'
import {
  fetchContextUsage,
  publishContextUsage,
  type ContextUsage,
} from '../lib/contextUsage'
import { activeTurnFor, foregroundToolsForConversation, getTurnSnapshot, isAgentTurnActive, isConversationTurnActive, useAgentTurns, type TurnSnapshot } from '../lib/agentTurns'

import type { DecisionQuestion } from '../lib/decisionQuestion'

import { SuggestionChips } from '../components/SuggestionChips'
import ConsumerPills from '../components/ConsumerPills'
import ComposerPluginsBadge from '../components/ComposerPluginsBadge'

import {
  openerChatSearch,
  type PrOpenedOpener,
} from '../lib/prOpened'
import SubagentFanOutBlock from '../components/SubagentFanOutBlock'

import { isHerdrAgent } from '../lib/railHotkeys'
import {
  rememberAlwaysAllow,
  type ToolCallState,
} from '../lib/safety'
import {
  notifyCliRunState,
} from '../lib/cliRunState'
import { notifyApprovalWait } from '../lib/agentAttention'
import {
  ALL_MEMBERS_PARAM,
  ALL_MEMBERS_TARGET,
  MANAGE_TEAMS_HREF,
  MANAGE_TEAMS_VALUE,
  applyTeamMemberSessionParam,
  fetchTeamRosters,
  isAllMembersChoice,
  parseTeamRosters,
  memberOptionLabel,
  singleAddressedMember,
  teamHideId,
  teamThreadId,
} from '../lib/teamRosters'
import { defaultSessionForRemote, defaultSessionForTeam } from '../lib/sessionPicker'
import {
  OMB_NO_AGENTS_WARNING,
  ombBotsFromOperate,
  ombSendTarget,
} from '../lib/ombBots'
import { isOpenMousBotKind, OPENMUSE_LABEL, remoteKindLabel } from '../lib/remoteKinds'
import { fetchConfiguredRemotes, remoteDisplayName, remoteHideId } from '../lib/remotesCatalog'
import {
  ADD_REMOTE_VALUE,
  configuredRemotes,
  hermesProfileConnection,
  preferredHermesProfile,
  isSendEligible,
  isHerdrNativeEligible,
  isHerdrKind,
  remoteKinds,
  remoteOptionLabel,
  remoteSelectPlaceholder,
} from '../lib/remotes'
import { publishCurrentChatScope } from '../lib/chatScope'
import { railChatRowId } from '../lib/railChatRows'
import { publishCurrentAgent } from '../lib/currentAgent'
import {
  AGENT_REMOTE_BINDINGS_CHANGED_EVENT,
  isRemoteKindAgent,
  loadAgentRemoteBinding,
  remotesListForSelect,
  resolveAgentBindingSubject,
  resolveBoundRemoteId,
  saveAgentRemoteBinding,
} from '../lib/agentRemote'
import {
  publishChatConnection,
  type ChatConnectionStatus,
} from '../lib/chatConnection'
import {
  estimateTokensInContext,
} from '../lib/chatMeter'
// #1168: pending-send watchdog (fail lost sends fast, offer resend).
import {
  PENDING_SEND_GRACE_MS,
  failStalePendingSends,
  restorePendingSend,
} from '../lib/pendingSends'
// #1167: typing anywhere in chat focuses the composer.
import { commitCapturedChar, makeTypingFocusHandler, overlayOwnsEscape } from '../lib/typingFocus'
import {
  attachToolBadge,
  flushPendingToolBadges,
  type PendingToolBadges,
} from '../features/chat/toolBadgeHost'
import { useChatWebSocket } from '../features/chat/useChatWebSocket'
import { useChatWsDispatcher } from '../features/chat/useChatWsDispatcher'
import { NativeChat } from '../features/chat/NativeChat'
import { useRemoteHistoryReceipt, watchFocusedReplyReceipt } from '../features/chat/useRemoteHistoryReceipt'
import QuotaBanner from '../components/QuotaBanner'
import { fetchUsageSummary } from '../lib/usageApi'
import {
  buildIdentityBlocksDispatch,
  buildIdentityRemediation,
  getBuildIdentityServerSnapshot,
  getBuildIdentitySnapshot,
  startBuildIdentityWatch,
  subscribeBuildIdentity,
} from '../lib/buildIdentityGate'
import { routingPathFromSelection } from '../lib/routingPath'
import { ConnectionDetails } from '../features/chat/workspace/ConnectionDetails'
import { RemoteModelPicker, supportsRemoteModels, useRemoteModel } from '../features/chat/RemoteModelPicker'
import { useReplyThreads } from '../features/chat/useReplyThreads'
import { getActiveWebGpuSeat } from '../lib/webgpuClientSeat'
import type { ReplyOrigin, ReplyRequest } from '../lib/replyLinks'
import { useChatSend } from '../features/chat/useChatSend'
import { requestIntent, type ChatJobInput } from '../features/chat/useDurableChatJobs'
import { useComposerCommands } from '../features/chat/useComposerCommands'
import { useChatCompact } from '../features/chat/useChatCompact'
import { useChatTurnOps } from '../features/chat/useChatTurnOps'
import { useComposerControls } from '../features/chat/useComposerControls'
import { useTranscriptLayout } from '../features/chat/useTranscriptLayout'
import { useChatDerived } from '../features/chat/useChatDerived'
import { useSlashLifecycle } from '../features/chat/useSlashLifecycle'
import { useChatRouting } from '../features/chat/useChatRouting'
import { useComposerAttachments } from '../features/chat/useComposerAttachments'
import { ChatMessageList } from '../features/chat/ChatMessageList'
import { remoteThreadId } from '../features/chat/threadLoadState'
import { preferredNativeBot, readNativeBotPreference, recordNativeBotChoice, syncNativeBotPreference } from '../lib/nativeBotPreference'
import { ChatMessageActions } from '../experimental/ChatMessageActions'
import { ChatMessageBubble } from '../components/ChatMessageBubble'
import { ChatNewRule } from '../components/ChatLogMarkers'
import CliSessionRecoveryBanner from '../components/CliSessionRecoveryBanner'
import { DemoTourBanner } from '../components/DemoTourBanner'
import { IrcNoticeLine } from '../components/IrcNoticeLine'
import { PrOpenedCard } from '../components/PrOpenedCard'
import { QuestionCard } from '../components/QuestionCard'
import { SummaryBlock } from '../features/chat/SummaryBlock'
// #1694: the hop boundary marker, injected into ChatMessageList the same way
// its sibling cards are (the #856 extraction keeps card components as props).
import { CarriedSummaryBlock } from '../components/CarriedSummaryBlock'
import { SystemPreloadPill } from '../components/SystemPreloadPill'
import { TeammateTaskCard } from '../components/TeammateTaskCard'
import DelegatedActionCard from '../components/DelegatedActionCard'
import { ToolCallPopup } from '../components/ToolCallPopup'
import { extractThinkingBlock } from '../lib/messageArtifacts'
import { formatRateLimitNotice } from '../lib/statusLineText'
import { personaForAgentMessage } from '../lib/personaAvatars'
import { settingsTargetForProvider } from '../lib/providerRateLimits'
import { formatGapLabel, parseCreatedAtMs } from '../lib/chatTime'
import { isExperimentalEnabled } from '../experimental/flags'

import { RoleAgentTip } from '../components/RoleAgentTip'
import { DefaultLlmTip } from '../components/DefaultLlmTip'
import { HostCliTip } from '../components/HostCliTip'
import { VanillaSetupTip } from '../components/VanillaSetupTip'

import { lastRecoveryTarget, lastTurnNeedsRecovery } from '../lib/cliSessionRecovery'
import {
  hydrateRoleAgentTipDismissed,
  persistRoleAgentTipDismissed,
  isRoleAgentTipDismissed,
  shouldShowRoleAgentTip,
} from '../lib/roleAgentTip'
import {
  hydrateDefaultLlmTipDismissed,
  persistDefaultLlmTipDismissed,
  isDefaultLlmTipDismissed,
} from '../lib/defaultLlmTip'
import {
  hydrateHostCliTipDismissed,
  hostCliDetectedName,
  isHostCliTipDismissed,
  persistHostCliTipDismissed,
  shouldShowHostCliTip,
} from '../lib/hostCliTip'
import {
  CONFIGURE_API_TIP_ID,
  firstVanillaTip,
  hydrateVanillaTipDismissals,
  isVanillaTipDismissedLocal,
  persistVanillaTipDismissed,
} from '../lib/vanillaTips'
import { pickerSeatRows } from '../lib/blueprintSeats'
import {
  agentHasRole,
  agentRole,
  exampleRoleAgents,
  isChiefOfStaff,
  isExampleRole,
  roleBadgeLabel,
  roleCssClass,
} from '../lib/agentRoles'
import { assignedBlueprintId, AGENT_EDITS_CHANGED_EVENT, editedAgentLabel, loadAgentEdit, loadInferenceList } from '../lib/agentEdits'
import { AGENT_PROFILE_CHANGED_EVENT, fetchAgentProfile, primarySeatDisplayName } from '../lib/agentProfile'
import { cliRemoteSessionChoices, isRemoteCapableCli } from '../lib/cliRemote'
import { navbarWorkspaceSubtitleParts } from '../lib/agentWorkspace'
import { TEAM_EDITS_CHANGED_EVENT } from '../lib/teamEdits'
import {
  defaultBlueprintId,
  isSupportAgent,
  SUPPORT_AGENT_ID,
} from '../lib/supportAgent'
import { isStatusRole } from '../lib/chatStatus'

import {
  countableChatCount,
  effectiveUnreadWatermark,
  firstUnreadMessageKey,
} from '../lib/chatLog'
import { loadLastRead } from '../lib/chatLastRead'
import {
  isAgentUnread,
  loadUnreadAgentIds,
} from '../lib/unreadAgents'
// #1729: clearing the Herdr status indicator when its chat is opened.
import { useClearHerdrSeatOnOpen } from '../components/HerdrStatusDot'
import {
  isSupportJourneyConsumer,
} from '../lib/supportJourney'
import {
  missingSessionNotice,
  restoreKindForAgent,
  restoredSessionNotice,
  switchedSessionNotice,
} from '../lib/sessionRestore'
import {
  CLI_SESSION_SWITCHED_EVENT,
  readQuickWorkspace,
} from '../lib/cliSessions'
import {
  CLI_SESSION_HOPPED_EVENT,
  restoreCliHandoffSource,
} from '../lib/cliSessionHop'
// #636: CLI-seat compact orchestration (summary + fresh session carrying it).
import {
  generationIsInFlight,
  nextDrainableQueuedSend,
  newQueuedSendId,
  queuedPaneMaxHeightPx,
  queueStorageId,
  savedRemoteQueueEntries,
  teamQueueTargetReady,
  type QueuedSendRow,
  useQueuedSends,
} from '../lib/chatQueue'
import { QueuedSendPane } from '../components/QueuedSendPane'
import { SavedRemoteQueueNotice } from '../components/SavedRemoteQueueNotice'
import {
  apiModelOptionsFromProfiles,
  discoverChatClis,
  honestChatCliModels,
  isApiBlueprintId,
  isAgyProjectSeatId,
  isCliAgentContext,
  isCliBlueprintId,
  preferredChatCli,
  resolveCurrentCli,
  designedCliSeat,
  MANAGE_CLI_VALUE,
} from '../lib/cliAgentContext'
import {
  effortBindingForSeat,
  effortRouteChange,
  type EffortToken,
  type RoutingSeatKind,
} from '../lib/routingPath'
import {
  activeHeaderSeatKey,
  canonicalSeatTargetId,
  applySeatParamPatch,
  seatParamsForPick,
  headerSeatKey,
  seatPickKindForTarget,
  providerScopeForAgent,
  providerScopeKey,
  fetchSeatCapabilities,
} from '../lib/seatRouting'
// #1692: one avatar-URL precedence for every seat surface (rail, header, pickers).
import { seatAvatarSrc } from '../lib/seatAvatar'
import { filterCliModels } from '../lib/composerPicker'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'

// #856 slice 1: module-scope message/session types and helpers moved verbatim to
// features/chat/chatMessages.ts; re-imported here so the component body and the
// '../ChatPage' import surface are unchanged.
import {
  chatLoginHref,
  hydrateThreadRowsAndRegister,
  latestConversationRowIndex,
  type ChatMessage,
} from '../features/chat/chatMessages'
import {
  conversationTurnIsActive,
  mergeLiveThreadRows,
} from '../features/chat/liveThreadMerge'
import {
  attachQuestionRow,
  openSlotKey,
} from '../features/chat/responseSlots'

const SessionPicker = lazy(() => import('../components/SessionPicker'))
const GenerationsPanel = lazy(() => import('../components/GenerationsPanel'))
const TokenDiagnosticsModal = lazy(() =>
  import('../components/TokenDiagnosticsModal').then((mod) => ({ default: mod.TokenDiagnosticsModal })),
)
const SkillPopup = lazy(() =>
  import('../components/SkillPopup').then((mod) => ({ default: mod.SkillPopup })),
)
const RawResponseModal = lazy(() =>
  import('../components/RawResponseModal').then((mod) => ({ default: mod.RawResponseModal })),
)

/** #494: machine-readable remedy the backend stamps on classified failures. */
interface RemoteAction {
  kind: 'settings'
  section: 'remotes'
  remote?: string
  field?: string
}

function isRemoteAction(value: unknown): value is RemoteAction {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  return rec.kind === 'settings' && rec.section === 'remotes'
}
export { chatLoginHref, chatLoginNext } from '../features/chat/chatMessages'

/** EXPERIMENTAL flags are read once per module load; see experimental/flags.ts. */
const SHOW_MESSAGE_ACTIONS = isExperimentalEnabled('chat_message_actions')

type ConnectionStatus = ChatConnectionStatus

export {
  estimateTokensInContext,
  formatElapsed,
  formatTokenCount,
} from '../lib/chatMeter'

interface ReplyTarget {
  origin?: ReplyOrigin
  key: string
  role: string
  speaker: string
  text: string
}

/**
 * The bucket the transcript is filed under — ONE derivation, called by both the
 * render that reads the rows and the hydrate effect that writes them.
 *
 * They have to agree, and under `newChatPerTask` they cannot simply both read
 * the conversation id they can see. The hydrate effect is what *commits* the
 * new id (it calls `setConversationId`), so for one render the value on screen is
 * the id of the seat being left. A key captured at render time is therefore one
 * commit behind by construction: the hydrate lands in a bucket the next render
 * never looks at, which reads as an empty transcript. The effect passes the id
 * it is about to set, and gets the key the following render will use.
 */
function seatThreadKey(args: {
  teamFromUrl: string
  remoteThreadKey: string
  sessionFromUrl: string
  newChatPerTask: boolean
  blueprint: string
  conversationId: string
}): string {
  if (args.teamFromUrl) return teamThreadId(args.teamFromUrl)
  if (args.remoteThreadKey) return args.remoteThreadKey
  if (args.sessionFromUrl) return `${args.blueprint}::${args.sessionFromUrl}`
  return args.newChatPerTask ? args.conversationId : args.blueprint
}

interface MessageContextMenuState {
  x: number
  y: number
  message: ChatMessage
  selectedText?: string | null
}

/**
 * Keys for an older page fetched on its own and prepended to the transcript.
 *
 * A hydrated row's key is `hist-<index>-<role>`, where the index is the row's
 * position in the page it arrived in. `hydrateThreadRows` numbers a page from
 * zero, so a page fetched by itself restates the keys of rows already held —
 * and a reply target, a cached text selection and a reaction all address a row
 * BY that key, so a collision silently attributes one turn's quote to another.
 * The older page therefore counts backwards from zero, which cannot collide
 * with any non-negative index in the store, and it leaves every existing row's
 * key byte-identical so a prepend never re-addresses a row the user was already
 * pointing at.
 */
function rebaseOlderPageKeys(rows: ChatMessage[]): ChatMessage[] {
  return rows.map((row, i) => ({ ...row, key: `hist-${i - rows.length}-${row.role}` }))
}

/**
 * Commit one hydrate into one conversation's bucket.
 *
 * The database is canonical for HISTORY and silent about work in flight: an
 * assistant row is persisted when the turn finalises, so a hydrate taken while a
 * turn is streaming has nothing to say about that turn. Overwriting the bucket
 * with it therefore deletes the live row — the streaming bubble, its tool cards
 * and the pending user echo — and with it every indicator mounted off them. That
 * is the operator's report: click away from an active chat, come back, and the
 * in-progress response indicators are gone.
 *
 * So a hydrate MERGES. `liveThreadMerge` holds the rule and its conditions; this
 * function exists so all seven commit sites ask it identically rather than seven
 * of them each remembering to. `hydrated` may legitimately be `[]` — a
 * conversation the server has no rows for is still a hydrate, and a first turn in
 * flight in a brand-new chat is exactly the case where "no rows persisted yet" and
 * "a turn is running" are both true.
 *
 * `conversationId` is the SERVER-minted conversation this bucket projects, which
 * is deliberately not `key`: under `?session=` and `newChatPerTask` the bucket key
 * is a composite (`<blueprint>::<session>`, or the id itself) and the socket only
 * ever sees the conversation. Passing the wrong one of the two is not a cosmetic
 * slip — it asks the registry about a conversation nothing was ever recorded
 * against, and every live row is dropped. `faceAgentId` is the seat whose face
 * this conversation speaks with, which is the id the chat header already resolves
 * "is this seat working" from — so the hydrate and the header cannot disagree
 * about whose turn is meant.
 */
function commitHydratedRows(
  prev: Record<string, ChatMessage[]>,
  key: string,
  hydrated: ChatMessage[],
  conversationId: string,
  faceAgentId: string,
): Record<string, ChatMessage[]> {
  return {
    ...prev,
    [key]: mergeLiveThreadRows(
      hydrated,
      prev[key],
      conversationTurnIsActive(prev[key], conversationId, faceAgentId),
    ),
  }
}

/** One thread's older-page position: the server said how much is left, and where. */
interface OlderPage {
  hasMore: boolean
  cursor: string
}

const NO_OLDER_PAGE: OlderPage = { hasMore: false, cursor: '' }

// Resolve the conversation and its CLI together before mounting the chat.
function ProjectChatEntry({ seatId, requestedId }: { seatId: string; requestedId: string }) {
  const { key: locationKey } = useLocation()
  const [, setSearchParams] = useSearchParams()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    void fetchProjectConversation(seatId, requestedId, controller.signal)
      .then(({ conversationId, cli }) => {
        if (controller.signal.aborted) return
        setSearchParams((prev) => {
          const next = new URLSearchParams(prev)
          next.set('session', conversationId)
          if (!next.get('cli')?.trim()) next.set('cli', cli)
          return next
        }, { replace: true })
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return
        setError(reason instanceof Error ? reason.message : 'Could not load the project conversation.')
      })
    return () => controller.abort()
  }, [attempt, locationKey, requestedId, seatId, setSearchParams])

  return error ? (
    <div className="p-4">
      <p role="alert">{error}</p>
      <button className="btn btn-sm mt-2" onClick={() => setAttempt((value) => value + 1)} type="button">
        Retry
      </button>
    </div>
  ) : (
    <p className="p-4" role="status">Loading project conversation…</p>
  )
}

const ChatPage = () => {
  const [params] = useSearchParams()
  const [ownerChecked, setOwnerChecked] = useState(() => Boolean(getRailPreviewScope()) || !hasStoredAgentConversationCandidates())
  useEffect(() => {
    ensureRailPreviewScope()
    if (ownerChecked) return
    let active = true
    void refreshRailPreviewScope().finally(() => { if (active) setOwnerChecked(true) })
    return () => { active = false }
  }, [ownerChecked])
  if (!ownerChecked) return <p className="p-4" role="status">Checking chat account…</p>
  const seatId = params.get('blueprint')?.trim() ?? ''
  const requestedId = params.get('session')?.trim() ?? ''
  if (
    isAgyProjectSeatId(seatId) &&
    !params.has('team') &&
    !params.has('remote') &&
    (!requestedId || !params.get('cli')?.trim())
  ) {
    return <ProjectChatEntry key={seatId} seatId={seatId} requestedId={requestedId} />
  }
  return <ChatPageContent />
}

const ChatPageContent = () => {
  const [searchParams, setSearchParams] = useSearchParams()
  const { pathname, key: locationKey, state: navigationState } = useLocation()
  // #1445: header controls are chat-only. Settings suppresses them in the
  // same render that opens the sheet. The nodes stay mounted (hidden) so the
  // gear can take focus back on close. Non-chat routes never qualify.
  const headerSuppressed = useSyncExternalStore(
    subscribeChatHeaderSurface,
    chatHeaderSuppressed,
    () => false,
  )
  const contextSuppressed = useChatHeaderSuppressed()
  const { addToast, dismissByKind, error: toastError } = useToast()
  const buildIdentity = useSyncExternalStore(
    subscribeBuildIdentity,
    getBuildIdentitySnapshot,
    getBuildIdentityServerSnapshot,
  )
  useEffect(() => startBuildIdentityWatch(), [])
  const { narrow, railOpen, railSide, openRail } = useRailChrome()
  const teamFromUrl = searchParams.get('team') ?? ''
  const remoteFromUrl = searchParams.get('remote') ?? ''
  const sessionFromUrl = searchParams.get('session') ?? ''
  const browseSeat = searchParams.get('seatView') === 'browse' && !sessionFromUrl && !teamFromUrl
  // #288: an explicit "All members" pick rides `?members=all` so a reload keeps it
  // instead of re-defaulting to the team's nominated seat.
  const allMembersFromUrl = isAllMembersChoice(searchParams.get(ALL_MEMBERS_PARAM))
  const settingsQuery = searchParams.get('settings')
  const cliFromUrl = (searchParams.get('cli') ?? '').trim()
  const explicitBlueprint = (searchParams.get('blueprint') ?? '').trim()
  // URL seat only. The Support default is not a seat until the effect below
  // writes `?blueprint=support`. `api:` (no id) stays hidden.
  const headerGateSeat = activeHeaderSeatKey({
    teamId: teamFromUrl,
    remoteId: remoteFromUrl,
    cliId: cliFromUrl,
    blueprintId: teamFromUrl || remoteFromUrl ? '' : explicitBlueprint,
  })
  // #1445: `/chat?settings=true` must hide AnythingLLM/team chrome on the
  // first paint. The sheet itself opens one macrotask later (#674).
  const settingsDeepLink = settingsDetailFromQuery(settingsQuery) != null
  const showChatHeader = shouldShowChatHeader(
    pathname,
    headerSuppressed || contextSuppressed || settingsDeepLink,
    headerGateSeat,
  )
  // #1445: while suppressed the header is dropped from the DOM entirely — a
  // `hidden` wrapper still matches queryBy* and leaks the stale identity.
  // Exception: when the header currently holds focus (the gear that opened
  // the sheet), it stays mounted-but-hidden so Modal can restore focus to
  // that exact node on close. Checked during the suppress render, while the
  // previous commit (header still present) is in the DOM.
  const [preferenceHost, setPreferenceHost] = useState<HTMLDivElement | null>(null)
  const [navigationHost, setNavigationHost] = useState<HTMLDivElement | null>(null)
  const headerWrapRef = useRef<HTMLDivElement | null>(null)
  const headerHoldsFocus =
    !showChatHeader &&
    headerWrapRef.current != null &&
    headerWrapRef.current.contains(document.activeElement)
  const renderChatHeader = showChatHeader || headerHoldsFocus
  const settingsQueryOpenedRef = useRef(false)
  useEffect(() => {
    if (settingsQueryOpenedRef.current) return
    const detail = settingsDetailFromQuery(settingsQuery)
    if (detail == null) return
    settingsQueryOpenedRef.current = true
    // #674: this effect runs on the CHILD before App (the sheet owner and
    // OPEN_SETTINGS_EVENT listener) has subscribed on a cold load, so an
    // immediate dispatch is dropped. Defer to the next macrotask so the
    // parent's listener exists first. Suppress before that open so the
    // header cannot return in the render that strips `?settings=`.
    const timer = window.setTimeout(() => {
      setChatHeaderSuppressed(true)
      openSettingsSheet(detail)
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev)
        next.delete('settings')
        return next
      }, { replace: true })
    }, 0)
    return () => {
      window.clearTimeout(timer)
    }
  }, [settingsQuery, setSearchParams])

  // #2190 — the deep link, the refresh and the Back button, all from one reader.
  //
  // `SettingsSheet` is the single *writer* of `?settings-section=<id>`; this is
  // the single reader, and it is here rather than in `SettingsSheet` because the
  // sheet cannot receive the value that opens it — on a cold load or a Back the
  // component does not exist yet. Three cases, one effect:
  //
  //   1. cold load / reload with `?settings-section=roles` → open on Roles.
  //      Resolved through the rename table, so a link with a retired id lands on
  //      its replacement rather than silently becoming a bare sheet open.
  //   2. the parameter changes to another section → re-target the open sheet.
  //   3. the parameter disappears → close it. That is the browser Back button
  //      doing exactly what the operator expects, and it is also what stops a
  //      pasted `/chat?blueprint=…` link from leaving a sheet floating over a
  //      chat it has nothing to do with.
  //
  // A *section* change arrives one render late relative to the sheet's own write
  // (it writes on its own effect), which is why the applied value is remembered
  // and compared rather than dispatched on every render.
  const settingsSectionFromUrl = searchParams.get(SETTINGS_SECTION_PARAM)
  const appliedSettingsSectionRef = useRef<string | null>(null)
  useEffect(() => {
    const resolved = resolveSettingsSectionId(settingsSectionFromUrl)
    if (appliedSettingsSectionRef.current === resolved) return
    appliedSettingsSectionRef.current = resolved
    if (resolved == null) {
      // #2194's scope note: this is the Back/URL path, not a section switch, so
      // it is not routed through the sheet's unsaved-edit refusal. The sheet
      // unmounts with `App`'s `settingsOpen`, and every draft it holds is
      // pane-local state that unmounts with it — there is nothing to preserve
      // across a close, and refusing to close would trap the operator.
      window.dispatchEvent(new CustomEvent(CLOSE_SETTINGS_EVENT))
      return
    }
    // Same macrotask deferral as the `?settings=` effect above: on a cold load
    // this child runs before `App` has subscribed to `OPEN_SETTINGS_EVENT`, so an
    // immediate dispatch is dropped.
    const timer = window.setTimeout(() => openSettingsSheet({ section: resolved }), 0)
    return () => window.clearTimeout(timer)
  }, [settingsSectionFromUrl])

  const selectedBlueprint = teamFromUrl || remoteFromUrl
    ? ''
    : searchParams.get('blueprint')?.trim()
      ? defaultBlueprintId(searchParams.get('blueprint'))
      : cliFromUrl
        ? 'cli_agent'
        : defaultBlueprintId(null)
  // Rail row and turn lock for one host CLI (`codex_agent`). The socket still
  // writes the transcript under the blueprint `cli_agent`. Using the rail id
  // as that owner makes a reload read as a different seat and come back empty.
  const effectiveSeatId =
    selectedBlueprint === 'cli_agent' && cliFromUrl
      ? `${(searchParams.get('cli_origin') || cliFromUrl)}_agent`
      : selectedBlueprint
  const activeChatAgentId = useMemo(
    () =>
      teamFromUrl
        ? teamHideId(teamFromUrl)
        : remoteFromUrl
        ? remoteHideId(remoteFromUrl)
        : effectiveSeatId,
    [teamFromUrl, remoteFromUrl, effectiveSeatId],
  )
  const onOpenSubagentRun = useCallback((id: string) => {
    const agentId = String(selectedBlueprint || activeChatAgentId || '').trim()
    const runId = String(id || '').trim()
    if (!agentId || !runId) return
    openAgentEditor({ agentId, section: 'subagents', runId })
  }, [selectedBlueprint, activeChatAgentId])
  useEffect(() => {
    // Tool grants are stored on the blueprint the send frame names. The rail
    // id is a different key, so prefetching it never fills the map Send reads.
    const toolAgentId = selectedBlueprint || activeChatAgentId
    if (!toolAgentId) return
    void prefetchAgentMcpTools(toolAgentId)
  }, [selectedBlueprint, activeChatAgentId])
  const [newChatPerTask, setNewChatPerTask] = useState(() =>
    teamFromUrl || remoteFromUrl ? false : loadLocalNewChatPerTask(selectedBlueprint),
  )
  const [useSuggestions, setUseSuggestions] = useState(() =>
    teamFromUrl ? false : loadLocalUseSuggestions(selectedBlueprint),
  )
  /** #878: show/hide the provider routing picker in the message input bar.
   * #1219: now resolved per viewport tier (mobile ships hidden); the legacy
   * #878 boolean migrates into the tiered store inside the prefs module. */
  const [composerShowProvider, setComposerShowProvider] = useState<boolean>(
    () => currentShowProviderResolved(),
  )
  const [composerRewriteEnabled, setComposerRewriteEnabled] = useState<boolean>(
    () => loadRewriteEnabled(),
  )
  const [voiceBind, setVoiceBind] = useState<AgentVoiceBind>(EMPTY_VOICE_BIND)
  const [starterPrompts, setStarterPrompts] = useState<string[]>([])
  const [starterPromptsSet, setStarterPromptsSet] = useState<boolean>(false)
  const [starterPromptNotice, setStarterPromptNotice] = useState<string | null>(null)
  const [suggestionChips, setSuggestionChips] = useState<string[]>([])
  const [threadReady, setThreadReady] = useState(false)
  /** Honest hydrate miss — not a blank new chat (REQ-171A-4 / #604). */
  const ownerRevoked = useSyncExternalStore(subscribeRailPreviewScope, isRailPreviewOwnerRevoked, () => false)
  const ownerOnEntry = useRef(getRailPreviewScope())
  const [missingAddress, setMissingAddress] = useState<{ route: string; id: string }>()
  const [hydrateFailure, setHydrateFailure] = useState<{ message: string; requiresSignIn: boolean } | null>(null)
  const hydrateError = hydrateFailure?.message ?? null

  const [threads, setThreads] = useState<Record<string, ChatMessage[]>>({})
  const remoteConversationId = remoteFromUrl ? remoteThreadId(remoteFromUrl, sessionFromUrl) : ''
  const conversationRoute = teamFromUrl
    ? JSON.stringify(['team', teamFromUrl])
    : JSON.stringify([effectiveSeatId, remoteFromUrl, sessionFromUrl, browseSeat])
  // Hold one provisional address per seat. Do not register a task just
  // because its conversation was mounted or hydrated a second time.
  const pendingTasks = useRef(new Map<string, string>())
  const taskAddress = useCallback((seat: string) => {
    const existing = pendingTasks.current.get(seat)
    if (existing) return existing
    const key = ownerOnEntry.current ? 'oswarm.pendingTask.' + ownerOnEntry.current + '.' + seat : ''
    let id = newConversationId()
    try {
      if (key) {
        id = sessionStorage.getItem(key) || id
        sessionStorage.setItem(key, id)
      }
    } catch { /* tab storage is optional */ }
    pendingTasks.current.set(seat, id)
    return id
  }, [])
  const [reloadConversation] = useState(() => {
    try {
      if (!ownerOnEntry.current) return ''
      const hint = JSON.parse(sessionStorage.getItem('oswarm.reloadChat.' + ownerOnEntry.current) ?? 'null')
      return hint?.route === conversationRoute && typeof hint.id === 'string' ? hint.id : ''
    } catch { return '' }
  })
  useEffect(() => {
    try {
      if (ownerOnEntry.current) sessionStorage.removeItem('oswarm.reloadChat.' + ownerOnEntry.current)
    } catch { /* tab storage is optional */ }
  }, [])
  const reloadConversationRef = useRef({ route: conversationRoute, id: reloadConversation })
  const [conversation, setConversation] = useState(() => ({
    route: conversationRoute,
    id: browseSeat ? '' : teamFromUrl
      ? teamThreadId(teamFromUrl)
      : remoteFromUrl
        ? remoteThreadId(remoteFromUrl, sessionFromUrl)
        : sessionFromUrl || reloadConversation ||
          peekConversationIdForAgent(effectiveSeatId) ||
          (loadLocalNewChatPerTask(selectedBlueprint)
            ? taskAddress(agentIdFromBlueprint(effectiveSeatId))
            : conversationIdForAgent(agentIdFromBlueprint(effectiveSeatId))),
  }))
  const conversationId = browseSeat ? '' : conversation.id
  const setConversationId = useCallback((id: string) => {
    setConversation((previous) =>
      previous.route === conversationRoute && previous.id === id
        ? previous
        : { route: conversationRoute, id },
    )
  }, [conversationRoute])
  // Route changes render before the hydration effects select their conversation.
  // Until both agree, the queue still belongs to the previous socket.
  const queueRouteReady = !browseSeat && conversation.route === conversationRoute
  const conversationMissing = missingAddress?.route === conversationRoute && missingAddress.id === conversationId
  const [verifiedLocalAddress, setVerifiedLocalAddress] = useState<{ route: string; id: string }>()
  const [provisionalAddress, setProvisionalAddress] = useState<{ route: string; id: string }>()
  const markConversationCommitted = useCallback((id: string) => {
    setProvisionalAddress(previous => previous?.route === conversationRoute && previous.id === id ? undefined : previous)
  }, [conversationRoute])
  const localSelectionPending = !remoteFromUrl && !teamFromUrl &&
    Boolean(sessionFromUrl || reloadConversation || peekConversationIdForAgent(effectiveSeatId)) &&
    (verifiedLocalAddress?.route !== conversationRoute || verifiedLocalAddress.id !== conversationId)
  const sessionDispatchBlocked = ownerRevoked || conversationMissing || localSelectionPending
  const threadKey = seatThreadKey({
    teamFromUrl,
    remoteThreadKey: remoteConversationId,
    sessionFromUrl,
    newChatPerTask,
    blueprint: effectiveSeatId,
    conversationId,
  })
  const messages = useMemo(() => threads[threadKey] ?? [], [threads, threadKey])
  useEffect(() => {
    const seat = agentIdFromBlueprint(effectiveSeatId)
    if (conversation.route === conversationRoute && pendingTasks.current.get(seat) === conversationId &&
        messages.some(row => row.role === 'user' && !row.pending && !row.sendFailed)) {
      registerTaskSession(seat, conversationId)
      pendingTasks.current.delete(seat)
      try {
        if (ownerOnEntry.current) sessionStorage.removeItem('oswarm.pendingTask.' + ownerOnEntry.current + '.' + seat)
      } catch { /* optional */ }
    }
  }, [conversation.route, conversationRoute, conversationId, effectiveSeatId, messages])
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null)

  // Older-turn paging. Every hydrate already comes back with `has_more` and the
  // `before` cursor for the page above it; recording it per thread is what gives
  // the transcript a way back past the newest page instead of a silent edge.
  const [olderPageByThread, setOlderPageByThread] = useState<Record<string, OlderPage>>({})
  // The render window, counted back from the newest row. It widens by one page
  // per press of "Load earlier messages" and never shrinks on its own, so a
  // conversation the user has scrolled back through stays scrolled back.
  const [visibleRowCount, setVisibleRowCount] = useState(RENDER_WINDOW_ROWS)
  const [loadingEarlierTurns, setLoadingEarlierTurns] = useState(false)
  const [summariesByThread, setSummariesByThread] = useState<
    Record<string, ConversationSummary[]>
  >({})
  const [contextStrategy, setContextStrategy] = useState<ContextStrategy>(DEFAULT_CONTEXT_STRATEGY)
  const [cullTriggerPct, setCullTriggerPct] = useState(DEFAULT_CULL_TRIGGER_PCT)
  const [localMemoryProject, setLocalMemoryProject] = useState('')
  const [contextMeta, setContextMeta] = useState<ContextMeta>({ start_offset: 0, last_event: null })
  // Only the selected route may publish a snapshot. A request finishing
  // after a seat, thread or model switch cannot replace the active meter.
  const usageAgent = teamFromUrl || agentIdFromBlueprint(selectedBlueprint)
  const usageScope = JSON.stringify([conversationRoute, conversationId, usageAgent, searchParams.get('model')])
  const [tokenScope, setTokenScope] = useState('')
  const liveUsageScope = useRef(usageScope)
  const [snapshot, setSnapshot] = useState<{scope: string; value: ContextUsage | null} | null>(null)
  const contextUsage = queueRouteReady && snapshot?.scope === usageScope ? snapshot.value : null
  useEffect(() => {
    setTokenScope('')
    liveUsageScope.current = usageScope
    return () => { liveUsageScope.current = '' }
  }, [usageScope])
  const setContextUsage = useCallback((next: React.SetStateAction<ContextUsage | null>) => {
    if (liveUsageScope.current !== usageScope || !queueRouteReady) return
    setSnapshot(previous => {
      const value = typeof next === 'function' ? next(previous?.scope === usageScope ? previous.value : null) : next
      if (value && (value.conversation_id !== conversationId || value.agent_id !== usageAgent)) return previous
      return { scope: usageScope, value }
    })
  }, [usageScope, queueRouteReady, conversationId, usageAgent])
  // ADR-017 PR-2: SPA-side registry of the server's per-turn bookends
  // (turn_started/turn_finished), so the row stop cancels the exact turn.
  const [agentTurns, setAgentTurns] = useState<TurnSnapshot>({})
  const focusedSubmission = useRef<{ conversation: string; id: string }>()
  // #1374: legs of the roster fan-out currently in this thread.
  const [fanOutLegs, setFanOutLegs] = useState<FanOutLeg[]>([])
  // #818: background (auxiliary) LLM inference visibility. Frames arrive on
  // the chat socket; the kill switch rides the same socket back.
  const [auxTasks, setAuxTasks] = useState<AuxTask[]>([])
  useEffect(() => {
    const onCancel = (e: Event) => {
      const taskId = (e as CustomEvent<string>).detail
      if (typeof taskId === 'string' && taskId) {
        wsRef.current?.send(JSON.stringify({ type: 'cancel_auxiliary', task_id: taskId }))
      }
    }
    window.addEventListener(AUX_CANCEL_EVENT, onCancel)
    const sweeper = setInterval(() => {
      setAuxTasks((prev) => {
        const next = sweepAuxTasks(prev)
        return next.length === prev.length ? prev : next
      })
    }, 1_000)
    return () => {
      window.removeEventListener(AUX_CANCEL_EVENT, onCancel)
      clearInterval(sweeper)
    }
  }, [])
  const [startFromHereWarning, setStartFromHereWarning] = useState<{
    message: ChatMessage
    copy: string
    startOffset: number
  } | null>(null)
  const replyPrincipal = useDraftPrincipal()
  const durableDraftSeat = !isDemoMode() && !remoteFromUrl && !teamFromUrl && !searchParams.get('cli') &&
    (selectedBlueprint === 'api_agent' || selectedBlueprint === 'chatbot' || isSupportJourneyConsumer(selectedBlueprint))
  const draftIdentity = useComposerDraftIdentity(replyPrincipal, durableDraftSeat)
  const [legacyInput, setLegacyInput] = usePerAgentDraft(activeChatAgentId, conversationId, { adoptLegacy: draftIdentity.compatibility })
  const draftBinding = JSON.stringify([
    activeChatAgentId, conversationId, sessionFromUrl, remoteFromUrl, teamFromUrl,
    searchParams.get('model'), searchParams.get('cli'), searchParams.get('target'),
    loadAgentDropdownChoice(remoteFromUrl || (teamFromUrl ? `team-${teamFromUrl}` : selectedBlueprint || DEFAULT_AGENT_ID)),
    chatFolderParams(assignedBlueprintId(selectedBlueprint) || activeChatAgentId),
    loadInferenceList(assignedBlueprintId(selectedBlueprint) || activeChatAgentId).map(({ kind, id }) => [kind, id]),
  ])
  const composerDraft = useComposerDraft({
    ...draftIdentity, binding: draftBinding, conversation: queueRouteReady ? conversationId : '',
    seat: selectedBlueprint, legacy: legacyInput, legacyPrincipal: replyPrincipal,
    onConversationCommitted: markConversationCommitted,
  })
  const input = draftIdentity.compatibility ? legacyInput : composerDraft.text
  const setInput = draftIdentity.compatibility ? setLegacyInput : composerDraft.setText
  const [suggestionDraft, setSuggestionDraft] = useState<{ seat: string; conversation: string; text: string } | null>(null)
  const suppressSuggestionAutocomplete = suggestionDraft?.seat === activeChatAgentId &&
    suggestionDraft.conversation === conversationId && suggestionDraft.text === input
  useEffect(() => {
    if (suggestionDraft && !suppressSuggestionAutocomplete) setSuggestionDraft(null)
  }, [suggestionDraft, suppressSuggestionAutocomplete])
  const [sttListening, setSttListening] = useState(false)
  const [sttPathUsed, setSttPathUsed] = useState<SpeechPath | null>(null)
  const sttStopRef = useRef<(() => void) | null>(null)
  // #2235: readable voice transcription history modal
  const [voiceHistoryOpen, setVoiceHistoryOpen] = useState(false)
  const openVoiceHistory = useCallback(() => setVoiceHistoryOpen(true), [])
  const closeVoiceHistory = useCallback(() => setVoiceHistoryOpen(false), [])
  const spokenReplyKeysRef = useRef<Set<string>>(new Set())
  const autoSpeakHydratedRef = useRef(false)
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null)
  const [contextMenu, setContextMenu] = useState<MessageContextMenuState | null>(null)
  // #1121: the transcript renders the *effective* theme — the agent's own
  // override (rail menu → theme, os.bubbleThemeByAgent) wins over the global
  // default. Both layers re-resolve on the change event / storage so a rail
  // or Settings write restyles the mounted transcript immediately; the tick
  // forces recomputation even when the global value is unchanged.
  const [globalBubbleTheme, setGlobalBubbleTheme] = useState<BubbleTheme>(() => loadBubbleTheme())
  const [bubbleThemeTick, setBubbleThemeTick] = useState(0)
  // The effective theme is resolved BELOW, from `transcriptOwnerId` — the
  // session-isolation lane's answer to "what is this conversation called",
  // which is already the chat's own id.
  // #675: resizable IRC gutter — per-row dividers persist through the shared
  // store; the transcript only mirrors the store via the change event.
  const [ircGutterPx, setIrcGutterPx] = useState(() => loadIrcGutterPx())
  // #721: the universal divider is ONE transcript-level rail (not per-row
  // segments) — drag persists through the shared store, double-click resets.
  const ircDragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const [ircGutterDragging, setIrcGutterDragging] = useState(false)
  const onIrcRailPointerDown = useCallback(
    (event: React.PointerEvent<HTMLSpanElement>) => {
      event.preventDefault()
      event.currentTarget.setPointerCapture?.(event.pointerId)
      ircDragRef.current = { startX: event.clientX, startWidth: loadIrcGutterPx() }
      setIrcGutterDragging(true)
    },
    [],
  )
  const onIrcRailPointerMove = useCallback((event: React.PointerEvent<HTMLSpanElement>) => {
    const drag = ircDragRef.current
    if (!drag) return
    saveIrcGutterPx(drag.startWidth + (event.clientX - drag.startX))
  }, [])
  const onIrcRailPointerUp = useCallback((event: React.PointerEvent<HTMLSpanElement>) => {
    event.currentTarget.releasePointerCapture?.(event.pointerId)
    ircDragRef.current = null
    setIrcGutterDragging(false)
  }, [])
  const onIrcRailDoubleClick = useCallback(() => {
    saveIrcGutterPx(IRC_GUTTER_DEFAULT_PX)
  }, [])
  useEffect(() => {
    const sync = () => setIrcGutterPx(loadIrcGutterPx())
    window.addEventListener(IRC_GUTTER_CHANGED_EVENT, sync)
    return () => window.removeEventListener(IRC_GUTTER_CHANGED_EVENT, sync)
  }, [])
  // #506: Settings is a second bubble-theme writer — keep an already-mounted
  // transcript in sync instead of going stale until reload.
  useEffect(() => {
    // #506/#1121: Settings and the rail agent menu are both theme writers —
    // re-resolve the effective theme (global + per-agent override) instead of
    // trusting the event detail, so either surface keeps a mounted
    // transcript in sync.
    const onThemeChanged = () => {
      setGlobalBubbleTheme(loadBubbleTheme())
      setBubbleThemeTick((t) => t + 1)
    }
    const onStorage = (event: StorageEvent) => {
      if (
        event.key === BUBBLE_THEME_STORAGE_KEY ||
        event.key === AGENT_BUBBLE_THEME_STORAGE_KEY ||
        event.key === SESSION_BUBBLE_THEME_STORAGE_KEY ||
        event.key === null
      ) {
        setGlobalBubbleTheme(loadBubbleTheme())
        setBubbleThemeTick((t) => t + 1)
      }
      if (
        event.key === COMPOSER_SHOW_PROVIDER_STORAGE_KEY ||
        event.key === null
      ) {
        setComposerShowProvider(currentShowProviderResolved())
      }
    }
    const onComposerShowProviderChanged = (event: Event) => {
      const detail = (event as CustomEvent<boolean>).detail
      setComposerShowProvider(typeof detail === 'boolean' ? detail : currentShowProviderResolved())
    }
    // #1220: the rewrite opt-in reacts live so the + menu updates without a
    // reload (and an opt-OUT removes the affordance immediately).
    const onRewriteEnabledChanged = () => setComposerRewriteEnabled(loadRewriteEnabled())
    // #1219: the tiered provider-dropdown pref + live viewport-tier changes
    // both re-resolve visibility without a remount.
    const onShowProviderTiersChanged = () => setComposerShowProvider(currentShowProviderResolved())
    const unsubscribeTier = subscribeViewportTier(() =>
      setComposerShowProvider(currentShowProviderResolved()),
    )
    window.addEventListener(BUBBLE_THEME_CHANGED_EVENT, onThemeChanged)
    window.addEventListener('storage', onStorage)
    window.addEventListener(
      COMPOSER_SHOW_PROVIDER_SET_EVENT,
      onComposerShowProviderChanged,
    )
    window.addEventListener(COMPOSER_SHOW_PROVIDER_TIERS_EVENT, onShowProviderTiersChanged)
    window.addEventListener(COMPOSER_REWRITE_ENABLED_EVENT, onRewriteEnabledChanged)
    return () => {
      unsubscribeTier()
      window.removeEventListener(COMPOSER_SHOW_PROVIDER_TIERS_EVENT, onShowProviderTiersChanged)
      window.removeEventListener(COMPOSER_REWRITE_ENABLED_EVENT, onRewriteEnabledChanged)
      window.removeEventListener(BUBBLE_THEME_CHANGED_EVENT, onThemeChanged)
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(
        COMPOSER_SHOW_PROVIDER_SET_EVENT,
        onComposerShowProviderChanged,
      )
    }
  }, [])
  /** REQ-213: view-only hide. Raw transcript / summary tree on disk stay. */
  const [hiddenSummaryIds, setHiddenSummaryIds] = useState<number[]>([])
  const [hiddenMessageKeys, setHiddenMessageKeys] = useState<string[]>([])
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashSelectedIndex, setSlashSelectedIndex] = useState(0)
  const [recentSlashIds, setRecentSlashIds] = useState<string[]>(() => getRecentSlashIds())
  const [roleTipDismissed, setRoleTipDismissed] = useState(isRoleAgentTipDismissed)
  const [defaultLlmTipDismissed, setDefaultLlmTipDismissed] = useState(isDefaultLlmTipDismissed)
  // #1703: persisted opt-out is the "Don't show this again" flag; the separate
  // session flag backs the X / Esc dismiss so a reload can re-offer the tip.
  const [hostCliTipNeverDismissed, setHostCliTipNeverDismissed] =
    useState(isHostCliTipDismissed)
  const [hostCliTipHidden, setHostCliTipHidden] = useState(false)
  /** #1700 (3): this tip's dismissal, persisted through `/v1/preferences/` on
   *  dismiss and rehydrated on mount, so it survives a reload instead of
   *  coming back every session. Distinct from the #1703 host-CLI flag above —
   *  two conditions, two dismissals. */
  const [vanillaTipDismissed, setVanillaTipDismissed] = useState(() =>
    isVanillaTipDismissedLocal(CONFIGURE_API_TIP_ID),
  )
  const [dynamicSkills, setDynamicSkills] = useState<{ name: string; description?: string }[]>([])
  const [skillCatalog, setSkillCatalog] = useState<SkillRecord[]>([])
  const [openSkillName, setOpenSkillName] = useState<string | null>(null)
  const [status, setStatus] = useState<ConnectionStatus>('connecting')
  const [memberTarget, setMemberTarget] = useState(ALL_MEMBERS_TARGET)
  const [connectAttempt, setConnectAttempt] = useState(0)
  const [authRejected, setAuthRejected] = useState(false)
  const [plusOpen, setPlusOpen] = useState(false)
  // #516: the Plugins panel is a second face of the `+` menu — same anchor,
  // same Escape/outside-close behavior — so the menu cannot show both at once.
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [agentKind, setAgentKind] = useState<AgentKind>(() =>
    classifyAgentKind(searchParams.get('remote') ? `remote:${searchParams.get('remote')}` : searchParams.get('blueprint')),
  )
  const [messagesEditable, setMessagesEditable] = useState(() =>
    canEditAgentMessages(searchParams.get('blueprint')) &&
    !searchParams.get('team') &&
    !searchParams.get('remote'),
  )
  const [editsTick, setEditsTick] = useState(0)
  const [dropdownTick, setDropdownTick] = useState(0)
  const [selectedRemoteId, setSelectedRemoteId] = useState('')
  const [remoteThreadPicker, setRemoteThreadPicker] = useState<MemberSession[] | null>(null)
  // #1729: opening a Herdr seat IS the operator saying "I have seen it", so the
  // chat is where the status indicator and the unread dot are cleared. A Herdr
  // seat's row id is `herdr:<pane>` and the pane is the `session` param — the
  // same pair the backend's `seat_id_for` builds, so no second id spelling.
  const herdrSeatId = isHerdrKind(remoteFromUrl) && sessionFromUrl && !sessionFromUrl.startsWith('[')
    ? `herdr:${sessionFromUrl}`
    : ''
  useClearHerdrSeatOnOpen(herdrSeatId, Boolean(herdrSeatId))
  const [unreadIds, setUnreadIds] = useState<string[]>(() => loadUnreadAgentIds())
  const seatUnread = Boolean(activeChatAgentId && isAgentUnread(activeChatAgentId, unreadIds))
  const newBeforeKey = useMemo(() => {
    if (!seatUnread || !activeChatAgentId) return null
    const stored = loadLastRead(activeChatAgentId, conversationId)
    const watermark = effectiveUnreadWatermark(
      true,
      stored?.messageCount ?? null,
      countableChatCount(messages),
    )
    return firstUnreadMessageKey(messages, watermark)
  }, [seatUnread, activeChatAgentId, conversationId, messages])
  const hasRateLimitWait = messages.some((row) => row.rateLimit)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [expandedThinkingKeys, setExpandedThinkingKeys] = useState<Set<string>>(new Set())
  const [rawResponseModalText, setRawResponseModalText] = useState<string | null>(null)
  const toggleThinking = useCallback((key: string) => {
    setExpandedThinkingKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  useEffect(() => {
    if (!hasRateLimitWait) return
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [hasRateLimitWait])
  const threadsRef = useRef(threads)
  threadsRef.current = threads
  const summaries = useMemo(
    () => summariesByThread[threadKey] ?? [],
    [summariesByThread, threadKey],
  )
  const displayItems = useMemo(
    () => buildDisplayItems(messages, summaries),
    [messages, summaries],
  )
  const summaryMap = useMemo(() => summariesById(summaries), [summaries])

  const olderPage = olderPageByThread[threadKey] ?? NO_OLDER_PAGE
  // The render window. `messages` keeps every row it holds — this only says how
  // far back the list may mount — so the token meter, the compaction span and
  // everything else that reads the transcript as data still sees all of it. The
  // rows above the window are reachable rather than dropped, which is what makes
  // this a window and not a truncation.
  const renderWindowStart = Math.max(0, messages.length - visibleRowCount)
  const hasEarlierMessages = renderWindowStart > 0 || olderPage.hasMore

  // Where an older page has to be fetched FROM. Spelled the same way each of the
  // three hydrate effects spells its own request, so the older page can never
  // land on a different conversation than the newest one it is prepended to.
  const olderPageTarget = useMemo(() => {
    if (teamFromUrl) return { agent: threadKey, conversationId: threadKey }
    if (remoteFromUrl) {
      return { agent: `remote:${remoteFromUrl}`, conversationId: remoteConversationId }
    }
    return {
      agent: agentIdFromBlueprint(selectedBlueprint),
      conversationId,
    }
  }, [teamFromUrl, remoteFromUrl, remoteConversationId, threadKey, selectedBlueprint, conversationId])

  const loadOlderTurns = useCallback(async () => {
    const page = olderPageByThread[threadKey]
    if (!page?.hasMore || !page.cursor) return
    setLoadingEarlierTurns(true)
    try {
      const older = await fetchEarlierAgentThreadPage(
        olderPageTarget.agent,
        olderPageTarget.conversationId,
        page.cursor,
      )
      setOlderPageByThread((prev) => ({
        ...prev,
        [threadKey]: {
          hasMore: older.has_more === true,
          cursor: older.cursor || '',
        },
      }))
      const rows = rebaseOlderPageKeys(
        hydrateThreadRowsAndRegister(older.messages, headerFaceAgentId),
      )
      // Prepend rather than replace: the rows already on screen are the ones the
      // user is looking at, and only the server knows whether anything precedes
      // them in this conversation.
      setThreads((prev) => {
        const current = prev[threadKey] ?? []
        return { ...prev, [threadKey]: [...rows, ...current] }
      })
    } catch (err) {
      // The cursor is left where it was and the store is untouched, so pressing
      // the control again re-asks the same page. It is said out loud, though: a
      // page that silently fails to load is indistinguishable from a
      // conversation that has no history left.
      const detail = err instanceof Error ? err.message.trim() : ''
      addToast({
        type: 'error',
        title: 'Could not load earlier messages',
        message: detail || 'The older page did not come back. Try again.',
      })
    } finally {
      setLoadingEarlierTurns(false)
    }
  }, [olderPageByThread, threadKey, olderPageTarget, addToast])

  const handleLoadEarlierMessages = useCallback(() => {
    // One press, one page of progress — and the two routes are not the same cost.
    // Rows the page already holds widen the window for free, so they are revealed
    // first and cost nothing; only a store with nothing left above the window is
    // worth a round trip, and that fetch is a `before` page read in SQL rather
    // than a client-side slice of the whole transcript, which would cost exactly
    // what the full read cost.
    setVisibleRowCount((prev) => prev + THREAD_PAGE_SIZE)
    if (renderWindowStart === 0 && olderPage.hasMore) void loadOlderTurns()
  }, [renderWindowStart, olderPage.hasMore, loadOlderTurns])

  // A seat or session switch re-clamps the window to the cap. The thread's store
  // is untouched, so the rows stay held and the control reappears for them.
  useEffect(() => {
    setVisibleRowCount(RENDER_WINDOW_ROWS)
    setLoadingEarlierTurns(false)
  }, [threadKey])

  // #214: persist the include-in-context tick; optimistic update, honest revert.
  const handleToggleSummaryContext = useCallback(
    async (summaryId: number, include: boolean) => {
      const threadSummaries = summariesByThread[threadKey] ?? []
      setSummariesByThread((prev) => ({
        ...prev,
        [threadKey]: (prev[threadKey] ?? []).map((row) =>
          row.id === summaryId ? { ...row, include_in_context: include } : row,
        ),
      }))
      try {
        const result = await toggleSummaryInContext({ summaryId, includeInContext: include })
        if (result.usage) {
          publishContextUsage(result.usage)
          setContextUsage(result.usage)
        }
      } catch {
        setSummariesByThread((prev) => ({ ...prev, [threadKey]: threadSummaries }))
      }
    },
    [summariesByThread, threadKey, setContextUsage],
  )

  const handleSaveSummary = useCallback(
    (summaryId: number, nextText: string) => {
      if (!messagesEditable) return
      setSummariesByThread((prev) => ({
        ...prev,
        [threadKey]: (prev[threadKey] ?? []).map((row) =>
          row.id === summaryId ? { ...row, body: nextText } : row,
        ),
      }))
    },
    [messagesEditable, threadKey],
  )

  const wsRef = useRef<WebSocket | null>(null)
  const settingsOpener = useRef<() => void>(null)
  const memberInspector = useRef<(id: string) => void>(null)
  const conversationIdRef = useRef(conversationId)
  conversationIdRef.current = conversationId
  const contextMaxRef = useRef<number | null>(null)
  const listEndRef = useRef<HTMLDivElement | null>(null)
  const scrollBoxRef = useRef<HTMLDivElement | null>(null)
  const bottomDockRef = useRef<HTMLDivElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const plusRef = useRef<HTMLDivElement | null>(null)
  const composerWrapRef = useRef<HTMLDivElement | null>(null)
  const [composerInsetPx, setComposerInsetPx] = useState(0)
  const [transcriptHeightPx, setTranscriptHeightPx] = useState(0)
  const [editingQueueIds, setQueuedHoldIds] = useState<string[]>([])
  const [awaitingAssistant, setAwaitingAssistant] = useState(false)
  // #229: a seat/session switch starts with clean working chrome — the old
  // seat's in-flight turn must never leak into the new seat's UI. The old
  // socket's close resets its own thread's streaming flag; this covers the
  // awaiting side. Stale closes from a replaced socket are harmless because
  // isWorking also derives from the (per-thread) streaming flag.
  useEffect(() => {
    setAwaitingAssistant(false)
  }, [threadKey, conversationId])
  // The pre-first-token window this boolean cannot cover — Send, then navigate
  // away before any server frame — is closed by the RESPONSE SLOT `submitUserText`
  // opens, not by reading the turn registry here. The slot is a live row, so
  // `generationIsInFlight` and `liveThreadMerge` both see it on exactly the rule
  // they already use for any live row: this thread's own bucket AND a running turn
  // in `lib/agentTurns`. Deriving an "awaiting" flag from the registry as well
  // would be a second answer to a question the slot already answers.
  // #885: track whether the current thread incarnation has actually streamed.
  // The drain hold uses this to tell the #229 reset race (awaiting cleared,
  // harness has streamed nothing yet) apart from a genuine turn completion.
  const streamSeenRef = useRef(false)
  useEffect(() => {
    streamSeenRef.current = false
  }, [threadKey, conversationId])
  useEffect(() => {
    if (messages.some((row) => row.streaming === true)) streamSeenRef.current = true
  }, [messages])
  // #229: when the seat changes or the page unmounts, clear the working
  // state published for the departed seat so its rail avatar stops animating
  // (the working set is cross-seat; nothing else would clear the old id).
  const runStateSeatRef = useRef<string | null>(null)
  useEffect(() => {
    runStateSeatRef.current = activeChatAgentId
    return () => {
      if (runStateSeatRef.current) notifyCliRunState(runStateSeatRef.current, false)
    }
  }, [activeChatAgentId])
  // #224: agent-first — workings live in the on-demand panel, not the transcript.
  const [generationsOpen, setGenerationsOpen] = useState(false)
  const queueConversationId = queueStorageId(conversationId, teamFromUrl, remoteFromUrl, sessionFromUrl)
  // A background refusal cannot release or strand the next session's drain.
  const drainLockRef = useMemo(() => ({ current: false }), [queueConversationId])
  const queued = useQueuedSends(queueConversationId)
  const savedRemoteQueues = !teamFromUrl && remoteFromUrl
    ? savedRemoteQueueEntries(remoteFromUrl, sessionFromUrl)
    : []
  const queueTurns = useAgentTurns()
  const queueSessionKey = JSON.stringify([conversationRoute, sessionFromUrl, conversationId, teamFromUrl && memberTarget])
  const [priorityQueue, setPriorityQueue] = useState<Record<string, QueuedSendRow>>({})
  const reservationKey = JSON.stringify([replyPrincipal, teamFromUrl ? queueConversationId : queueSessionKey])
  const reservedQueueRow = priorityQueue[reservationKey]
  const pendingQueueSend = reservedQueueRow && queued.rows.find((row) =>
    row.id === reservedQueueRow.id && row.createdAt === reservedQueueRow.createdAt &&
    row.text === reservedQueueRow.text && row.manualOnly === reservedQueueRow.manualOnly)
  /** Monotonic counter for collision-free user-echo keys. */
  const userKeyCounterRef = useRef(0)
  /** Consecutive auto-reconnect attempts since last successful open. */
  const lastUserTextRef = useRef('')
  // #1149: keys for optimistic user rows (upgraded in place by user_echo).
  const optimisticEchoCounterRef = useRef(0)
  /* Keys for the response slot opened at Send, before the server names the
   * container it will adopt (see `submitUserText`). A counter, not a timestamp
   * alone, so two sends inside the same millisecond still get distinct keys — a
   * collision would silently merge two turns' slots into one row. */
  const openSlotCounterRef = useRef(0)
  // #1168: grace timer ref — fails still-pending echoes when the server never
  // confirms (dead socket race, restart). Cleared on user_echo/turn bookends.
  const pendingSendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  /** #1168: any server confirmation (user_echo / turn bookend) cancels the watchdog. */
  const disarmPendingSendWatchdog = useCallback(() => {
    if (pendingSendTimerRef.current) {
      clearTimeout(pendingSendTimerRef.current)
      pendingSendTimerRef.current = null
    }
  }, [])
  // The grace window outlived the page: leaving /chat inside those six seconds
  // used to leave the timer armed on a component that was gone, so it fired
  // into a dead tree — a wasted render's worth of retained state in the app,
  // and an unhandled update in any test that unmounts mid-window. Unmount is
  // a cancellation like any other; there is nothing left to fail.
  useEffect(() => disarmPendingSendWatchdog, [disarmPendingSendWatchdog])
  /** #1168: socket-close path disarms via ref (the hook runs before this decl). */
  const disarmPendingSendWatchdogRef = useRef<(() => void) | null>(null)
  disarmPendingSendWatchdogRef.current = disarmPendingSendWatchdog
  /** Last hydrated agent or team thread; used to detect switch vs remount. */
  const lastHydratedAgentRef = useRef<string | null>(null)

  /**
   * The id this transcript is PUBLISHED under — the name the reader will ask
   * for it by.
   *
   * A rail chat row is asked for by its own id (`chat:<seat>:<session>`) and
   * the seat row by the seat id, and `getRowLastMessage` reads the preview
   * cache by exactly that id. Publishing under `activeChatAgentId` — which is
   * derived from `?blueprint=` alone — therefore filed every session of a seat
   * under the seat: a reply sent in a new session surfaced on the ORIGINAL
   * agent's row, and the new session's own row could never show anything,
   * because nothing had ever written its key.
   *
   * This is a different failure from a misfiled reply and it does not replace
   * one: the hydrate target, the conversation the send frame names, and the
   * mux subscription all already resolve seat + session. The transcript
   * reaches the right conversation; this is the copy of it the rail shows.
   *
   * Only a blueprint seat has chat rows — the rail drops a chat whose seat it
   * cannot find, and remote/team rows are not in that map — so `?session=`
   * mints a chat identity for the seat kinds alone. A team's member target and
   * a remote harness pane are not sessions, and both keep the seat id.
   */
  const transcriptOwnerId = useMemo(() => {
    if (!activeChatAgentId) return ''
    if (teamFromUrl || remoteFromUrl || !sessionFromUrl) return activeChatAgentId
    return railChatRowId(activeChatAgentId, sessionFromUrl) || activeChatAgentId
  }, [activeChatAgentId, sessionFromUrl, teamFromUrl, remoteFromUrl])

  /**
   * The effective theme, resolved by the ONE chain in `lib/bubbleTheme`:
   * this conversation's own override → its seat's → the global default.
   *
   * The session layer is what makes a chat its own target: two sessions of one
   * seat can now differ, and a session that never chose anything still falls
   * through to the seat and renders exactly as it did before.
   *
   * There is NO second identity resolution here. `transcriptOwnerId` above is
   * already "the chat's own id when this URL names a chat, else the seat id",
   * and it is the same `railChatRowId` the rail itself uses — so the theme map
   * keys on exactly the id the preview cache is filed under, and the two can
   * never disagree about which conversation is on screen. A seatless pane, a
   * team member target and a remote harness pane all fall to the seat layer,
   * where they resolved before.
   */
  const bubbleThemeTarget = useMemo(
    () => ({
      // Equal to the seat ⇒ no chat identity ⇒ resolve at the seat layer.
      sessionId: transcriptOwnerId !== activeChatAgentId ? transcriptOwnerId : '',
      agentId: activeChatAgentId,
    }),
    [transcriptOwnerId, activeChatAgentId],
  )
  const bubbleTheme = useMemo<BubbleTheme>(
    () => effectiveBubbleTheme(bubbleThemeTarget),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bubbleThemeTarget, globalBubbleTheme, bubbleThemeTick],
  )

  useEffect(() => {
    publishCurrentChatScope(conversationId)
  }, [conversationId])

  // REQ-912 / REQ-914 / REQ-917: the rail and the routines calendar are siblings
  // of this page, not descendants, so the selected seat is published rather than
  // re-derived per surface. Published next to the chat scope so the two cannot
  // drift, but kept a separate signal — see lib/currentAgent.ts.
  useEffect(() => {
    publishCurrentAgent(activeChatAgentId ? { id: activeChatAgentId, kind: agentKind } : null)
  }, [activeChatAgentId, agentKind])

  useEffect(() => {
    setReplyTarget(null)
    setContextMenu(null)
    setHiddenSummaryIds([])
    setHiddenMessageKeys([])
  }, [threadKey])

  // #1167: typing anywhere in chat focuses the composer. Printable typing
  // with no editable control focused (body focus after clicking around) is
  // captured: the composer is focused and the character lands in it, so no
  // keystroke vanishes. Modifier combos, named keys, IME, and real inputs
  // are never captured (see lib/typingFocus.ts).
  useEffect(() => {
    const handler = makeTypingFocusHandler(
      () => {
        const el = composerRef.current
        if (!el || el.disabled || el.readOnly || el.closest('[hidden], [inert], [aria-hidden="true"]')) {
          return null
        }
        return el
      },
      (el, ch) => {
        commitCapturedChar(el, ch, setInput)
      },
    )
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])

  useEffect(() => {
    if (!contextMenu) {
      return
    }
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [contextMenu])

  // #846: a right-click's mousedown collapses the DOM selection before
  // `contextmenu` fires (Chromium/WebKit), so the live read can be empty even
  // when the user has a highlight. Cache the last selection seen per row on
  // mouseup, and block the collapse on right-button mousedown long enough for
  // the context menu to read it.
  const activeSelectionRef = useRef<CachedBubbleSelection | null>(null)
  const cacheRowSelection = useCallback((messageKey: string, row: Element | null) => {
    const text = getScopedSelectionText(row)
    activeSelectionRef.current = text ? { messageKey, text } : null
  }, [])

  const handleBubbleContextMenu = useCallback(
    (event: React.MouseEvent<HTMLDivElement>, message: ChatMessage) => {
      if (message.streaming) return
      event.preventDefault()
      const selectedText = resolveReplyQuote({
        targetElement: event.currentTarget,
        cached: activeSelectionRef.current,
        messageKey: message.key,
      })
      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        message,
        selectedText,
      })
    },
    [],
  )

  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    // #1867: declared, not inherited. The client default is 30s, and this is
    // the most-mounted key in the SPA — an omitted option here means a
    // refetch the operator never asked for, on every rail and seat-list
    // remount. `lib/blueprintsCatalog` says why 60s is the value.
    staleTime: BLUEPRINTS_STALE_TIME_MS,
  })
  const cliQuery = useQuery({
    queryKey: ['cli-agents'],
    queryFn: fetchCliAgents,
    // #726: CLI agents rarely change — 60s keeps the list fresh enough
    staleTime: 60_000,
  })
  // #1324: declared seat capabilities for the engine-switch warning.
  const seatCapabilitiesQuery = useQuery({
    queryKey: ['seat-capabilities'],
    queryFn: fetchSeatCapabilities,
    staleTime: 60_000,
  })
  const teamsQuery = useQuery({
    queryKey: ['team-rosters'],
    queryFn: fetchTeamRosters,
    staleTime: 60_000,
  })
  const remotesQuery = useQuery({
    queryKey: ['configured-remotes'],
    queryFn: fetchConfiguredRemotes,
    staleTime: 60_000,
  })
  const llmProfilesQuery = useQuery({
    queryKey: ['llm-profiles'],
    queryFn: fetchLlmProfiles,
    // #726: LLM profiles are user-configured and rarely change
    staleTime: 120_000,
  })
  // #1700 (3) / #1725: the *first* consumer of GET /v1/support/context/ in the
  // SPA. `inference.configured` is the server's own answer to "can this host
  // run an API seat at all", and until now nothing in the UI asked — the fact
  // was emitted, serialised, and read by nobody. `retry: false` so a failed
  // read yields no tip rather than a speculative one.
  const supportContextQuery = useQuery({
    queryKey: ['support-context'],
    queryFn: fetchSupportContext,
    staleTime: 120_000,
    retry: false,
  })
  // #1317: Company model for this signed-in principal. Advisory on the
  // composer pill; the active blueprint stays whatever the seat already is.
  const companyRouteQuery = useQuery({
    queryKey: ['company-route'],
    queryFn: fetchCompanyRoute,
    staleTime: 60_000,
    retry: false,
  })
  const remotesListQuery = useQuery({
    queryKey: ['remotes-list'],
    // #581: coalesced GET /v1/remotes/ — same network call as the
    // 'configured-remotes' query, no duplicate volley on seat selection.
    queryFn: fetchRemotes,
    staleTime: 60_000,
  })
  const speechQuery = useQuery({
    queryKey: SPEECH_QUERY_KEY,
    queryFn: () => fetchSpeechSettings(false),
    // #726: speech probe result is stable — 2 min is fine
    staleTime: 120_000,
  })
  // #1699 / #1700: the agent picker is the one place a "seat" actually becomes a
  // chat target, so the server's admission verdict is applied here. Withheld
  // rows are dropped (a Remote-kind recipe on a host with no remote); listed-but-
  // unrunnable rows stay and carry their reason + repair label in the
  // description. `lib/blueprintSeats.ts` owns both rules.
  //
  // Keyed on the query data, not on `exampleRoleAgents`'s result: that call
  // returns a fresh array every render, so a memo over it would never hit.
  const blueprints = useMemo(
    () => pickerSeatRows(exampleRoleAgents(blueprintsQuery.data?.data ?? [])),
    [blueprintsQuery.data],
  )
  // `?? []` would allocate a fresh array every render while the query is empty
  // and these three sit in the same dep list, so the memo that owns the picker
  // rows (and every health poll that keys on `remotes`) would miss on every
  // render. `parseTeamRosters` also returns fresh objects, so it is memoized on
  // the query data rather than given a constant.
  const cliAgents = useMemo(
    () => cliQuery.data?.rail ?? emptyArray<CliRailAgent>(),
    [cliQuery.data],
  )
  const teams = useMemo(() => parseTeamRosters(teamsQuery.data), [teamsQuery.data])
  const remotes = useMemo(
    () => remotesQuery.data ?? emptyArray<RemoteEntry>(),
    [remotesQuery.data],
  )
  const selectedTeam = teams.find((team) => team.id === teamFromUrl) ?? null
  const selectedRemote = remotes.find((remote) => remote.id === remoteFromUrl) ?? null
  const remoteSeat = teamFromUrl ? '' : remoteFromUrl
  const configuredRemote = remotesListQuery.data?.configured?.find((row) => row.id === remoteSeat)
  // A catalog ID can also be an alias for another provider. Read the declared
  // kind even when the entry has no configured agent in the sidebar.
  const catalogKind = remotesListQuery.data?.data?.find((row) => row.id === remoteSeat)?.kind
  const remoteKind = configuredRemote?.kind || selectedRemote?.kind || catalogKind || remoteSeat
  const hermesBrowse = browseSeat && remoteKind === 'hermes' && Boolean(configuredRemote)
  const hermesHistoryQuery = useQuery({
    queryKey: ['hermes-browse-history', remoteSeat],
    enabled: hermesBrowse,
    queryFn: ({ signal }) => fetchRemoteThreadSessions({ id: remoteSeat, kind: remoteKind, title: remoteSeat }, '', { signal }),
    retry: false,
  })
  const herdrRoute = Boolean(remoteSeat && (isHerdrKind(remoteSeat) || isHerdrKind(remoteKind)))
  const configuredHerdr = Boolean(herdrRoute && configuredRemote && isHerdrNativeEligible(configuredRemote))
  const herdrMachine = searchParams.get('machine') || readHerdrMachine(replyPrincipal,remoteSeat)
  const workspaceQuery = useQuery({
    queryKey: ['herdr-native-tree', replyPrincipal, remoteSeat, herdrMachine],
    enabled: configuredHerdr && Boolean(replyPrincipal),
    queryFn: () => operateRemote(remoteSeat, { op: 'herdr-native-catalog', machine_id:herdrMachine }, { timeoutMs: 20000 }),
    retry: false, staleTime: 0,
  })
  const herdrTree = configuredHerdr && workspaceQuery.isSuccess && !workspaceQuery.isError
    ? herdrTreeRows(remoteSeat,workspaceQuery.data,herdrMachine) : null
  const herdrTab = herdrSelectedTab(herdrTree,sessionFromUrl)
  const [herdrBindingVersion,setHerdrBindingVersion] = useState(0)
  const chooseHerdrTab = (id:string) => {
    const tab=herdrSelectedTab(herdrTree,id)
    if(!tab||!replyPrincipal)return
    if(tab.panes.length===1)rememberHerdrBinding(replyPrincipal,remoteSeat,herdrBinding(herdrMachine,tab,tab.panes[0]))
    setHerdrBindingVersion(v=>v+1)
    setSearchParams(prev=>{
      if(prev.get('remote')!==remoteSeat)return prev
      const next=new URLSearchParams(prev);next.set('machine',herdrMachine);next.set('session',id);return next
    },{replace:true})
  }

  useEffect(()=>{if(herdrTab&&replyPrincipal)rememberHerdrTabTitle(replyPrincipal,remoteSeat,herdrMachine,herdrTab.workspace_id,herdrTab.id,herdrTab.label)},[replyPrincipal,remoteSeat,herdrMachine,herdrTab?.id,herdrTab?.label])
  const workspaces = herdrTree?.workspaces || []
  const herdrUnavailable = herdrRoute && !herdrTab
  const chooseHerdrMachine = (machine:string) => {
    if(!herdrTree?.machines.some(row=>row.id===machine))return
    rememberHerdrMachine(replyPrincipal,remoteSeat,machine)
    setSearchParams(prev=>{
      if(prev.get('remote')!==remoteSeat)return prev
      const next=new URLSearchParams(prev);next.set('machine',machine);next.delete('session');return next
    },{replace:true})
  }
  // #2763: never infer a task-only seat while the capability query is pending.
  const remoteCaps = (configuredRemote?.capabilities ?? selectedRemote?.capabilities) as
    { agents?: boolean; tasks?: boolean; sessions?: boolean; native_queue?: boolean } | undefined
  // OpenRig has native queue receipts, not a generic chat or Paperclip issue board.
  const openRigRoute = Boolean(remoteSeat && remoteKind === "openrig" && remoteCaps?.native_queue === true)
  const taskOnly = Boolean(openRigRoute || (remoteSeat && remoteCaps?.tasks === true && remoteCaps.sessions === false))
  const taskCapabilitiesPending = Boolean(remoteSeat && remoteCaps?.tasks === true && typeof remoteCaps.sessions !== 'boolean')
  const remotePending = herdrUnavailable || Boolean(remoteSeat && !configuredRemote && !selectedRemote)
  const holdRemoteChat = Boolean(remoteSeat && (herdrRoute || remotePending || taskOnly || taskCapabilitiesPending || !remoteCaps))
  const remoteModel = useRemoteModel(taskOnly ? '' : remoteSeat, remoteKind, sessionFromUrl)
  const usageSummaryQuery = useQuery({
    queryKey: ['usage-summary', conversationId],
    queryFn: () => fetchUsageSummary(conversationId),
    refetchInterval: 30_000,
    staleTime: 30_000,
    retry: false,
  })
  const modelPending = remotePending || (remoteModel.enabled && !remoteModel.snapshot)
  // #1196: the active chat's remote is polled (shared store) and its health
  // state re-read on every probe completion so the banner flips live.
  // `startRemoteHealthPolling` probes only ids this owner has just ADDED, so
  // re-running on a `remotes` identity change with the same selection costs
  // nothing — only an actual remote switch spends a request. The cleanup
  // releases this owner's demand, so leaving a remote (or unmounting) stops
  // re-probing it; the store keeps the interval alive for the rail.
  const [remoteHealthTick, setRemoteHealthTick] = useState(0)
  useEffect(() => {
    if (!selectedRemote || openRigRoute) return
    startRemoteHealthPolling([selectedRemote.id], 'chat')
    const onHealth = () => setRemoteHealthTick((n) => n + 1)
    window.addEventListener(REMOTE_HEALTH_CHANGED_EVENT, onHealth)
    return () => {
      window.removeEventListener(REMOTE_HEALTH_CHANGED_EVENT, onHealth)
      stopRemoteHealthPolling('chat')
    }
  }, [selectedRemote?.id, openRigRoute])
  const activeRemoteOffline =
    !openRigRoute && remoteHealthTick >= 0 && selectedRemote ? isRemoteOffline(selectedRemote.id) : false
  // #528: a team selection loses the navbar avatar that single agents get. The
  // member to show is "the one you are talking to": the navbar's explicit member
  // when one is targeted, else `defaultSessionForTeam`'s rule (chief_of_staff_id,
  // else CoS role, else first) — the same rule the rail's team row reads, so the
  // two surfaces cannot disagree about which face represents the team.
  const selectedRemoteSession = selectedRemote?.agents.find((agent) => agent.id === sessionFromUrl)
  const defaultRemoteSession = selectedRemote ? defaultSessionForRemote(selectedRemote) : null
  const remoteChatMemberId =
    selectedRemoteSession?.id ||
    sessionFromUrl ||
    defaultRemoteSession?.memberId ||
    remoteFromUrl
  const openMuseRemote = Boolean(remoteFromUrl && remoteKindLabel(remoteKind) === OPENMUSE_LABEL)
  const selectedTeamSession = selectedTeam?.members.find((member) => member.id === sessionFromUrl)
  const defaultTeamSession = selectedTeam ? defaultSessionForTeam(selectedTeam) : null
  // The picker is initialised by an effect. Never drain an all-members row
  // during the render before a deep link selects its actual member.
  const routeTarget = sessionFromUrl || (allMembersFromUrl ? ALL_MEMBERS_TARGET : defaultTeamSession?.memberId)
  const teamTargetReady = teamQueueTargetReady(selectedTeam, memberTarget, routeTarget) &&
    (memberTarget !== ALL_MEMBERS_TARGET || (allMembersFromUrl && !sessionFromUrl))
  const addressedMember = singleAddressedMember(memberTarget)
  const teamChatMemberId =
    teamFromUrl && selectedTeam
      ? addressedMember || (defaultTeamSession?.memberId ?? '')
      : ''
  const activeTeamMember = selectedTeamSession || defaultTeamSession
  const headerFaceAgentId = teamFromUrl
    ? teamChatMemberId || teamFromUrl
    : remoteFromUrl
    ? (openMuseRemote ? remoteHideId(remoteFromUrl) : remoteChatMemberId)
    : agentIdFromBlueprint(effectiveSeatId) || effectiveSeatId || ''
  // Actual composer send target, distinct from the header's representative face.
  // In team chat, an explicitly addressed member tints that member; All members/no
  // single target resolves to an empty string so normal theme text is used.
  const composerTargetAgentId = teamFromUrl
    ? addressedMember
    : remoteFromUrl
    ? remoteChatMemberId
    : agentIdFromBlueprint(effectiveSeatId) || effectiveSeatId || ''
  // #1244: the header face must animate whenever its seat owns a live turn in
  // the shared registry — not only while the active thread streams. Without
  // this, sending a prompt then switching seats left the header idle (the
  // per-thread streaming flag belongs to the seat just left). `isWorking` is
  // still OR'd in by ChatHeader for the in-seat case.
  const headerWorking = isAgentTurnActive(
    openMuseRemote ? remoteChatMemberId : headerFaceAgentId, agentTurns,
  )
  // #108: only rail rows whose kind is actually 'cli' may drive the CLI
  // picker. api_agent is a rail row too (kind 'api') and must never match.
  // Designer-created CLI seats (`router_designs.json`, e.g. `antigravity` →
  // `agy`, `hass-eng` → `opencode`) are not in the `/v1/cli-agents/` rail.
  // Share AgentSidebar's `router-designs` cache and honour the seat's declared
  // `cli` so it renders as a CLI seat with that CLI's models — never an API
  // seat on the system default profile.
  const designsQuery = useQuery({
    queryKey: ['router-designs'],
    queryFn: fetchDesignedAgents,
    retry: 1,
    staleTime: 60_000,
  })
  const selectedCli = useMemo(() => {
    // `?cli=` names the host for the shared cli_agent blueprint. On any other
    // blueprint it is a leftover param and must not replace that seat's row,
    // and a name the catalog has not confirmed is not an installed binary.
    const onSharedCliBlueprint = selectedBlueprint === 'cli_agent'
    if (onSharedCliBlueprint && cliFromUrl) {
      const match = cliAgents.find(
        (row) => (row.cli === cliFromUrl || row.id === `${cliFromUrl}_agent` || row.id === cliFromUrl) && row.kind !== 'api',
      )
      if (match) return match
    }
    const rail = cliAgents.find(
      (row) => row.id === selectedBlueprint && row.kind !== 'api',
    )
    if (rail) return rail
    const design =
      designedCliSeat(selectedBlueprint, designsQuery.data?.data) ||
      (onSharedCliBlueprint && cliFromUrl
        ? designedCliSeat(`${cliFromUrl}_agent`, designsQuery.data?.data)
        : null)
    if (!design) {
      if (onSharedCliBlueprint && cliFromUrl) {
        return {
          id: `${cliFromUrl}_agent`,
          object: 'cli.agent' as const,
          name: cliFromUrl,
          cli: cliFromUrl,
          kind: 'cli' as const,
          description: `Host CLI — ${cliFromUrl}`,
          installed: false,
        }
      }
      return undefined
    }
    return {
      id: design.id,
      object: 'cli.agent' as const,
      name: design.name,
      cli: design.cli,
      kind: 'cli' as const,
      description: design.description,
      installed: true,
    }
  }, [cliAgents, selectedBlueprint, cliFromUrl, designsQuery.data])
  const selectedAgent = blueprints.find((bp) => bp.id === selectedBlueprint)
  const isSharedCliSeat = selectedBlueprint === 'cli_agent' && effectiveSeatId !== selectedBlueprint
  const presentedAgentId = isSharedCliSeat ? effectiveSeatId : selectedBlueprint
  // #1692: every seat avatar URL goes through `seatAvatarSrc` so the chat
  // header, the rail row and the pickers cannot each invent their own
  // precedence over the four accumulated field names. Each branch still picks
  // its own seat (member → session → remote → agent/CLI); only the "which
  // field is the face" question is shared.
  const headerFaceAvatarSrc = teamFromUrl
    ? seatAvatarSrc(activeTeamMember) ?? undefined
    : remoteFromUrl
    ? openMuseRemote
      ? seatAvatarSrc(selectedRemote) ?? undefined
      : seatAvatarSrc(selectedRemoteSession) ??
      seatAvatarSrc(defaultRemoteSession) ??
      seatAvatarSrc(selectedRemote) ??
      undefined
    : isSharedCliSeat
    ? seatAvatarSrc(selectedCli) ?? undefined
    : seatAvatarSrc(selectedAgent) ?? seatAvatarSrc(selectedCli) ?? undefined
  const runtimeBlueprint = teamFromUrl ? '' : assignedBlueprintId(selectedBlueprint)
  const fallbackAgentName = isSharedCliSeat
    ? (selectedCli?.name === 'cli_agent' ? cliFromUrl : selectedCli?.name) || presentedAgentId
    : selectedAgent?.name || selectedCli?.name ||
      (selectedBlueprint === SUPPORT_AGENT_ID ? 'Support' : selectedBlueprint)
  const selectedAgentName = teamFromUrl
    ? selectedTeamSession?.name || selectedTeam?.name || teamFromUrl
    : remoteFromUrl
          ? herdrRoute ? 'herdr' : selectedRemote?.title || remoteFromUrl
          : editedAgentLabel({
              id: presentedAgentId,
              name: fallbackAgentName,
            })
  const selectedAgentDisplayName = selectedBlueprint === SUPPORT_AGENT_ID
    ? primarySeatDisplayName(selectedAgentName, 'primary')
    : selectedAgentName
  const workspaceSubtitleParts =
    teamFromUrl || remoteFromUrl
      ? { full: '', display: '', accessible: '' }
      : navbarWorkspaceSubtitleParts(presentedAgentId)
  /* #1900 — three forms of one read: `display` is the only thing painted (and is
     already bounded so truncation never fights the badge's other content),
     `full` is the tooltip, and `accessible` is the name a screen reader gets —
     which carries repo + branch + the full folder, because a repo name alone
     does not say which of two checkouts this is. */
  const workspaceSubtitle = workspaceSubtitleParts.full
  const workspaceSubtitleDisplay = workspaceSubtitleParts.display
  const workspaceSubtitleAccessible = workspaceSubtitleParts.accessible
  // #69: the top bar shows the agent NAME; an assigned role rides beside it as
  // its own badge so a role seat can never look like it renamed the agent.
  const headerRole = agentRole({
    id: selectedBlueprint,
    name: selectedAgentName,
    role: selectedAgent?.role,
  })
  const headerRoleLabel = roleBadgeLabel(headerRole)
  const showHeaderRole =
    !teamFromUrl &&
    !remoteFromUrl &&
    agentHasRole({ id: selectedBlueprint, name: selectedAgentName, role: selectedAgent?.role })
  // Whether the SEAT carries a role, with no badge policy folded in. This is a
  // different question from `showHeaderRole`, which is false for team and
  // remote seats because a role *badge* there would be misleading. A role seat's
  // working folder is part of its role definition rather than a per-session
  // pointer, so the header's "Select folder" affordance is suppressed on the
  // uncollapsed fact — including a team seat whose members carry roles.
  const seatHasRole = agentHasRole({
    id: selectedBlueprint,
    name: selectedAgentName,
    role: selectedAgent?.role,
  })
  const showRoleTip = shouldShowRoleAgentTip({
    teamId: teamFromUrl,
    remoteId: remoteFromUrl,
    dismissed: roleTipDismissed,
    agent: {
      id: selectedBlueprint,
      name: selectedAgentName,
      role: selectedAgent?.role,
    },
  })
  const dismissRoleTip = useCallback(() => {
    void persistRoleAgentTipDismissed()
    setRoleTipDismissed(true)
  }, [])
  const dismissDefaultLlmTip = useCallback(() => {
    void persistDefaultLlmTipDismissed()
    setDefaultLlmTipDismissed(true)
  }, [])
  // #1703: reuse the `/v1/cli-agents/` PATH seed the chat already fetches —
  // a detected-but-unconfigured CLI is the whole trigger.
  const showHostCliTip = shouldShowHostCliTip({
    info: cliQuery.data,
    dismissed: hostCliTipNeverDismissed || hostCliTipHidden,
  })
  const hostCliTipName = !remoteFromUrl && !isSharedCliSeat && showHostCliTip ? hostCliDetectedName(cliQuery.data) : ''
  const dismissHostCliTip = useCallback(() => {
    setHostCliTipHidden(true)
  }, [])
  const neverShowHostCliTip = useCallback(() => {
    void persistHostCliTipDismissed()
    setHostCliTipNeverDismissed(true)
    setHostCliTipHidden(true)
  }, [])
  /** #1700 (3): persist first, then update state — a dismissal that only lived
   *  in component state would reappear on reload, the same defect class as the
   *  rest of this batch. */
  const dismissVanillaTip = useCallback(() => {
    void persistVanillaTipDismissed(CONFIGURE_API_TIP_ID)
    setVanillaTipDismissed(true)
  }, [])
  useEffect(() => {
    if (!showRoleTip) return
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || overlayOwnsEscape()) return
      e.preventDefault()
      dismissRoleTip()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [showRoleTip, dismissRoleTip])
  // #1703: Esc dismisses the host-CLI tip for this session, same guards as the
  // role tip so it never steals Esc from the composer or an open overlay.
  useEffect(() => {
    if (!showHostCliTip) return
    const handleKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || overlayOwnsEscape()) return
      e.preventDefault()
      dismissHostCliTip()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [showHostCliTip, dismissHostCliTip])
  const notifyCtxRef = useRef({
    agentId: activeChatAgentId,
    agentName: selectedAgentName,
    agentKind,
    blueprintId: selectedBlueprint,
  })
  notifyCtxRef.current = {
    agentId: activeChatAgentId,
    agentName: remoteFromUrl
      ? remoteDisplayName(selectedRemote || { id: remoteFromUrl, title: selectedAgentName })
      : selectedAgentName,
    agentKind,
    blueprintId: selectedBlueprint,
  }
  const signInHref = chatLoginHref(searchParams)
  // Presentation only: the client already certifies HTTP 401 (including its
  // known login redirect), and the socket marks its explicit session close.
  // The broader ApiAuthError type also covers 403; that is not proof of sign-out.
  const signInRequired = hydrateFailure?.requiresSignIn === true ||
    (authRejected && (status === 'failed' || status === 'closed'))

  // A member must have its own published direct seat. A channel roster or a
  // provider listing alone cannot grant a route to a different bot.
  const headerGroupMembers = teamFromUrl && !selectedTeam?.exampleOnly ? (selectedTeam?.members ?? []).map((member) => {
    const api = (!member.kind || member.kind === 'agent' || member.kind === 'api') &&
      blueprints.find(row => row.id === member.id && row.rail === true && row.seat_listed === true &&
        row.chat_ready === true && row.seat_kind === 'api' && !row.webui)
    const cli = (!member.kind || member.kind === 'agent' || member.kind === 'cli') &&
      cliAgents.find(row => row.id === member.id && row.kind === 'cli' && row.installed)
    const kind: 'api' | 'cli' | undefined = api ? 'api' : cli ? 'cli' : undefined
    const direct = !signInRequired && kind && canonicalSeatTargetId(kind, member.id) === member.id ? kind : undefined
    return {
      id: member.id, name: member.name || member.id, agentId: member.id,
      role: member.role ?? (api ? api.role : undefined), src: seatAvatarSrc(member), direct,
      working: member.kind !== 'remote' && member.kind !== 'team' &&
        isConversationTurnActive(conversationId, member.id, agentTurns),
    }
  }) : []
  const openFleetMember = (id: string) => {
    const member = headerGroupMembers.find(row => row.id === id)
    if (!teamFromUrl || !member?.direct) return
    const params = applySeatParamPatch(new URLSearchParams(), seatParamsForPick(member.direct, member.id))
    setSearchParams(params, { state: { fleetNavigation: {
      seatId: member.id, parentTeam: teamFromUrl, parentQuery: searchParams.toString(),
    } } })
  }
  const fleetOrigin = !teamFromUrl && !remoteFromUrl
    ? fleetNavigationForSeat(navigationState, presentedAgentId)
    : null
  const parentFleet = fleetOrigin && teams.find(team => team.id === fleetOrigin.parentTeam)
  const returnToFleet = fleetOrigin && parentFleet ? () => {
    setSearchParams(new URLSearchParams(fleetOrigin.parentQuery), { state: null })
  } : undefined

  const isRemoteBackedTeam = Boolean(
    selectedTeam && (
      (selectedTeam as { kind?: string }).kind === 'remote' ||
      Boolean((selectedTeam as { remote?: string }).remote) ||
      selectedTeam.members?.some(
        (m) =>
          m.kind === 'remote' ||
          (m as { role?: string }).role === 'remote' ||
          Boolean((m as { remote?: string }).remote),
      )
    ),
  )

  // #1445: leftover `agentKind === 'remote'` from an AnythingLLM visit must
  // not keep remotes chrome (or a remote send path) after the URL is a team
  // or a named API/CLI seat. Kind state is only authoritative while `?remote=`
  // is the seat; otherwise the selected agent's declared kind wins.
  const headerKindForRemote = remoteFromUrl
    ? agentKind
    : teamFromUrl
      ? undefined
      : (selectedAgent as { kind?: string } | undefined)?.kind ||
        classifyAgentKind(selectedBlueprint)
  const isRemoteAgent = isRemoteKindAgent({
    remoteFromUrl,
    agentKind: headerKindForRemote,
    blueprintId: selectedBlueprint,
    selectedKind: (selectedAgent as { kind?: string } | undefined)?.kind,
    agentType: (selectedAgent as { agent_type?: string })?.agent_type,
    remote: (selectedAgent as { remote?: string })?.remote,
    tags: (selectedAgent as { tags?: string[] })?.tags,
  }) || Boolean(selectedRemote)

  const isHerdrSeat =
    isHerdrKind(remoteFromUrl) ||
    isHerdrKind(selectedRemote?.kind) ||
    isHerdrKind(selectedRemoteId) ||
    isHerdrAgent(selectedAgent as { id?: string; kind?: string }) ||
    Boolean(selectedBlueprint && isHerdrAgent({ id: selectedBlueprint }))

  /* #736: product-modes gating is retired — surfaces are always-on if
     configured. The remote control shows for any remote-backed seat. */
  const showRemotesControl =
    Boolean(remoteFromUrl) ||
    Boolean(isRemoteBackedTeam) ||
    (!teamFromUrl && Boolean(isRemoteAgent))
  const headerSeat = headerSeatKey({
    teamId: teamFromUrl,
    remoteId: remoteFromUrl,
    blueprintId: selectedBlueprint,
  })
  // REQ-904 / #502: the binding subject is the agent — never the provider.
  // With `?remote=X` in the URL the user is viewing a remote *seat*; there is
  // no named agent in context, so nothing may be written under X itself.
  const bindingAgentId = resolveAgentBindingSubject({ remoteFromUrl, selectedBlueprint })
  const persistedRemote = bindingAgentId ? loadAgentRemoteBinding(bindingAgentId) : null
  const remotesCatalog = remotesListForSelect(
    remotesListQuery.data,
    remotes,
    remoteFromUrl
      ? {
          id: remoteFromUrl,
          kind: selectedRemote?.kind || persistedRemote?.kind || remoteFromUrl,
          title: selectedRemote?.title,
        }
      : persistedRemote,
  )
  const configuredRemoteRows = configuredRemotes(remotesCatalog).filter(isSendEligible)
  const remotesCatalogReady = !remotesListQuery.isPending && !remotesQuery.isPending
  const showEmptyRemoteChrome =
    showRemotesControl && remotesCatalogReady && configuredRemoteRows.length === 0 && !configuredHerdr
  // #504: the cross-kind union the routing palette's "show all" reveals. Each
  // row declares its kind so a pick outside the current scope navigates (#502)
  // instead of rebinding the current seat.
  // #1352/#1353: each row also declares its **provider** (from Edit agent's
  // configured inference list, falling back to the row's own kind) so the
  // navbar Agent / Session pickers can scope to the selected agent's provider.
  // The default inference profile is never consulted here.
  //
  // `paletteScopeKey` is the single owner of that stamp, hoisted out of the
  // rows memo so the ACTIVE SEAT's scope is computed by the very function that
  // stamped the rows. Two derivations of one key is how a picker and its rows
  // come to disagree, and the operator gets an empty list with no explanation.
  const paletteScopeKey = useCallback(
    (
      id: string,
      kind: 'api' | 'cli' | 'remote' | 'team',
      providerId: string,
    ): string => {
      // Edit agent (REQ-69) always wins over the row's declared kind.
      const scope = providerScopeForAgent({
        id,
        kind,
        providerId,
        inference: loadInferenceList(id)[0] ?? null,
      })
      return scope ? providerScopeKey(scope) : `${kind}:${providerId || id}`
    },
    [],
  )
  const allPaletteAgents = useMemo(() => {
    const rows: Array<{
      id: string
      label: string
      kind: 'api' | 'cli' | 'remote' | 'team'
      provider: string
      role?: string | null
    }> = []
    const cliById = new Map(cliAgents.map((row) => [row.id, row]))
    const urlCli = (searchParams.get('cli') ?? '').trim()
    const scopeKey = paletteScopeKey
    for (const bp of blueprints) {
      const railCli = cliById.get(bp.id)
      const kind: 'api' | 'cli' = railCli
        ? 'cli'
        : isApiBlueprintId(bp.id)
          ? 'api'
          : isCliBlueprintId(bp.id)
            ? 'cli'
            : 'api'
      const providerId =
        kind === 'cli' ? railCli?.cli || bp.cli || urlCli || bp.id : 'api'
      rows.push({
        id: bp.id,
        label: bp.name || bp.id,
        role: bp.role,
        kind,
        provider: scopeKey(bp.id, kind, providerId),
      })
    }
    for (const cli of cliAgents) {
      rows.push({
        id: cli.id,
        label: cli.name || cli.id,
        kind: 'cli',
        provider: scopeKey(cli.id, 'cli', cli.cli || cli.id),
      })
    }
    for (const remote of remotes) {
      rows.push({
        id: remote.id,
        label: remote.title || remote.id,
        kind: 'remote',
        provider: scopeKey(remote.id, 'remote', remote.id),
      })
    }
    for (const team of teams) {
      rows.push({
        id: team.id,
        label: team.name || team.id,
        kind: 'team',
        provider: scopeKey(team.id, 'team', team.id),
      })
    }
    return rows
  }, [blueprints, cliAgents, remotes, teams, searchParams, editsTick, paletteScopeKey])

  // #502 doctrine: choosing an out-of-scope agent navigates to it — it never
  // rewrites the current seat's provider/model binding.
  // #804: the destination kind decides which seat param gets written —
  // ?blueprint= for api, ?cli= for cli (the param the CLI resolution chain
  // actually consumes), ?remote=/ ?team= as before — and every other kind's
  // marker plus per-seat state (?session=, ?model=) is dropped so nothing
  // bleeds across. The old code wrote a dead ?agent= that nothing read.
  const navigateToPaletteAgent = useCallback(
    (
      targetId: string,
      kind?: RoutingSeatKind | 'team',
      detail?: { apiModel?: string },
    ) => {
      const pickKind = seatPickKindForTarget(kind, targetId)
      const seatId = canonicalSeatTargetId(pickKind, targetId)
      const patch = seatParamsForPick(pickKind, seatId, { apiModel: detail?.apiModel })
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev)
        for (const key of patch.delete) next.delete(key)
        for (const [key, value] of Object.entries(patch.set)) next.set(key, value)
        return next
      })
    },
    [setSearchParams],
  )
  const activeRemoteId = (selectedRemoteId || remoteFromUrl || '').trim()
  const activeRemote = configuredRemoteRows.find((row) => row.id === activeRemoteId) ??
    remotes.find((row) => row.id === activeRemoteId)
  const activeRemoteKind = activeRemoteId === remoteSeat ? remoteKind : activeRemote?.kind || activeRemoteId
  const activeRemoteCaps = activeRemote?.capabilities ?? (activeRemoteId === remoteSeat ? remoteCaps : undefined)
  const canDiscoverRemote = Boolean(activeRemoteCaps &&
    (activeRemoteCaps.tasks !== true || activeRemoteCaps.sessions === true))
  const ombRemoteId = isOpenMousBotKind(activeRemoteKind) ? activeRemoteId : ''
  /* A sessions-only harness has no roster to offer, so nothing downstream may
     read its list rows as agents. The backend publishes `capabilities.agents`
     and the kind mirror covers the window before `/v1/remotes/` answers; either
     way the composer routing picker gets an empty model slot instead of a list
     of session titles. */
  const activeRemoteListsAgents = useMemo(() => {
    if (!activeRemoteId) return false
    const row = (configuredRemoteRows || []).find((r: any) => r?.id === activeRemoteId) ?? null
    return remoteListsAgents({
      id: activeRemoteId,
      kind: row?.kind || selectedRemote?.kind || activeRemoteId,
      capabilities: (row?.capabilities ?? selectedRemote?.capabilities) as
        | { agents?: boolean }
        | undefined,
    })
  }, [activeRemoteId, configuredRemoteRows, selectedRemote])
  // TrueForge lists agents + sessions from the dedicated TrueForge endpoint —
  // the source is TrueForge only, never the generic operate path and never the
  // default inference profile.
  const isTrueForgeSeat = isTrueForgeKind(selectedRemote?.kind || activeRemoteId)
  const remoteAgentsQuery = useQuery({
    queryKey: ['remote-operate-list', activeRemoteId, isTrueForgeSeat ? 'trueforge' : 'operate'],
    queryFn: () =>
      isTrueForgeSeat
        ? fetchTrueForgeNavbarCatalog(activeRemoteId)
        : operateRemote(activeRemoteId, { op: 'list' }, { timeoutMs: 12000 }),
    enabled: !browseSeat && !holdRemoteChat && canDiscoverRemote && showRemotesControl && Boolean(activeRemoteId) && !herdrRoute && !isHerdrKind(activeRemoteKind),
    retry: 1,
  })
  const remoteNavbarAgents = useMemo(
    () => {
      if (!activeRemoteId || !activeRemoteListsAgents) return []
      const data = remoteAgentsQuery.data?.data
      // Keep actual agent rows. Gateway model IDs cannot identify a session.
      if (supportsRemoteModels(activeRemoteKind) && data && typeof data === 'object') {
        const roster = data as { agents?: unknown; bots?: unknown }
        return remoteAgentsFromOperate({ agents: roster.agents, bots: roster.bots })
      }
      return remoteAgentsFromOperate(data, activeRemoteKind)
    },
    [activeRemoteId, activeRemoteListsAgents, remoteAgentsQuery.data, activeRemoteKind],
  )
  // A provider's models and task rows are never native bot choices.
  const nativeBotMode = !teamFromUrl && activeRemoteId === remoteFromUrl && activeRemoteCaps?.agents === true
    ? (isOpenMousBotKind(activeRemoteKind) || activeRemoteKind === 'rakazo')
      ? 'target'
      : (isTrueForgeSeat || isOctopKind(activeRemoteKind))
        ? 'sessions'
        : undefined
    : undefined
  const nativeBotList = remoteAgentsQuery.data
  const nativeBotData = nativeBotList?.ok && nativeBotList.remote === activeRemoteId && !remoteAgentsQuery.isError
    && nativeBotList.data && typeof nativeBotList.data === 'object'
    ? nativeBotList.data as { bots?: unknown; json?: unknown; agents?: unknown; rows_are?: unknown }
    : null
  const ombBots = useMemo(() => ombRemoteId && Array.isArray(nativeBotData?.bots)
    ? ombBotsFromOperate({ bots: nativeBotData.bots })
    : [], [ombRemoteId, nativeBotData])
  const nativeBotOptions = isOpenMousBotKind(activeRemoteKind)
    ? ombBots.map(bot => ({ id: bot.id, label: bot.name }))
    : activeRemoteKind === 'rakazo' && Array.isArray(nativeBotData?.json)
      ? remoteAgentsFromOperate(nativeBotData, activeRemoteKind)
      : nativeBotMode === 'sessions' && nativeBotData?.rows_are === 'agents' && Array.isArray(nativeBotData.agents)
        ? remoteAgentsFromOperate({ agents: nativeBotData.agents }, activeRemoteKind)
        : []
  const hermesProfiles = !teamFromUrl && activeRemoteId === remoteFromUrl
    ? hermesProfileConnection(configuredRemoteRows, activeRemoteId) : undefined
  const nativeBotCatalogue = hermesProfiles ? {
    remoteId:activeRemoteId,mode:'hermes-profiles',options:hermesProfiles.options,state:'ready',
  } : herdrRoute && configuredHerdr ? {remoteId:remoteSeat,mode:'herdr-machines',options:herdrTree?.machines??[], state:workspaceQuery.isPending?'loading':herdrTree?'ready':'error'} : nativeBotMode ? {
    remoteId: activeRemoteId,
    mode: nativeBotMode,
    options: nativeBotOptions,
    state: remoteAgentsQuery.isPending ? 'loading'
      : !nativeBotData ? 'error'
      : nativeBotOptions.length ? 'ready' : 'empty',
  } : undefined
  // The direct-target providers do not have conversation IDs independent
  // of their bot IDs. Resolve only a fresh, unbound route; a historic or
  // explicitly addressed path is never redirected automatically.
  const nativeBotOwner = useSyncExternalStore(subscribeRailPreviewScope, getRailPreviewScope, () => null)
  const preferenceRemoteId=hermesProfiles?.anchor||activeRemoteId
  const preferenceOptions=hermesProfiles?.options||nativeBotOptions
  const nativeBotPreferenceQuery = useQuery({
    queryKey: ['remote-native-bot-preference', nativeBotOwner, preferenceRemoteId],
    queryFn: () => syncNativeBotPreference(nativeBotOwner!, preferenceRemoteId, preferenceOptions),
    enabled: Boolean((nativeBotMode||hermesProfiles) && nativeBotOwner && !ownerRevoked && nativeBotCatalogue?.state === 'ready'),
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnReconnect: 'always',
  })
  const nativeBotRememberedId = readNativeBotPreference(nativeBotOwner, preferenceRemoteId)?.id ?? ''
  // Only the connection launch affordance requests preference restoration.
  // Explicit profile deep links and historic sessions are canonical addresses.
  useEffect(()=>{
    if(!hermesProfiles || !nativeBotOwner || ownerRevoked || nativeBotPreferenceQuery.isPending ||
      searchParams.get('hermesConnection')!=='1' || sessionFromUrl || messages.length) return
    const id=preferredHermesProfile(hermesProfiles,'',readNativeBotPreference(nativeBotOwner,preferenceRemoteId)?.id||'')
    setSearchParams(previous=>{
      if(previous.get('remote')!==activeRemoteId || previous.get('hermesConnection')!=='1' || previous.has('session') || previous.has('team'))return previous
      return new URLSearchParams({remote:id,seatView:'browse'})
    },{replace:true})
  },[hermesProfiles,nativeBotOwner,ownerRevoked,nativeBotPreferenceQuery.isPending,searchParams,sessionFromUrl,messages.length,activeRemoteId,preferenceRemoteId,setSearchParams])

  const rememberNativeBotSelection = (id: string) => {
    if (!nativeBotOwner || ownerRevoked || activeRemoteId !== remoteFromUrl
        || nativeBotCatalogue?.state !== 'ready') return
    if (recordNativeBotChoice(nativeBotOwner, preferenceRemoteId, id, preferenceOptions)) {
      // Persist the actual click even if the initial read was still pending.
      // Navigation remains responsive; a failed network write leaves the
      // account-scoped local choice pending, never retries it with a stale CAS.
      void syncNativeBotPreference(nativeBotOwner, preferenceRemoteId, preferenceOptions, id)
        .then(() => nativeBotPreferenceQuery.refetch()).catch(() => undefined)
    }
  }
  const validNativeTarget = nativeBotCatalogue?.state === 'ready' &&
    nativeBotOptions.some(bot => bot.id === sessionFromUrl)
  const nativeBotDispatchBlocked = nativeBotMode === 'target' && !validNativeTarget
  const nativeBotNotice = useRef('')
  useEffect(() => {
    if (!nativeBotCatalogue || hermesProfiles || nativeBotCatalogue.remoteId !== remoteFromUrl || ownerRevoked || browseSeat) return
    if (nativeBotCatalogue.state === 'loading') return
    const remote = nativeBotCatalogue.remoteId
    const kind = 'native-bot-catalogue:' + remote
    if (nativeBotCatalogue.state !== 'ready') {
      const notice = kind + ':' + nativeBotCatalogue.state
      if (nativeBotNotice.current !== notice) {
        nativeBotNotice.current = notice
        addToast({ type: 'warning', title: 'Bots unavailable', kind,
          message: <span>Could not find any usable bots on this connection. <button type="button"
            onClick={() => openSettingsSheet({ section: 'remotes' })}>Open provider settings</button></span> })
      }
      return
    }
    if (nativeBotMode !== 'target') return
    if (validNativeTarget) {
      nativeBotNotice.current = ''
      return
    }
    if (!queueRouteReady || !threadReady || hydrateFailure || !nativeBotOwner || nativeBotPreferenceQuery.isPending) return
    const next = preferredNativeBot(nativeBotOwner, remote, nativeBotOptions)
    if (!next) return
    const active = (previous: URLSearchParams) => previous.get('remote') === remote &&
      !previous.has('team') && (previous.get('session') ?? '') === sessionFromUrl
    const bind = () => setSearchParams(previous => {
      if (!active(previous)) return previous
      const params = new URLSearchParams(previous)
      params.set('session', next)
      return params
    }, { replace: true })
    if (!sessionFromUrl && messages.length === 0) {
      bind()
    } else {
      // The old address may have historical messages or a deleted bot; give
      // the operator an explicit way to open a different bot, preserving
      // the old conversation rather than assigning its messages to a new one.
      const notice = kind + ':bound:' + sessionFromUrl
      if (nativeBotNotice.current !== notice) {
        nativeBotNotice.current = notice
        addToast({ type: 'warning', title: 'Choose a current bot', kind,
          message: <span>This conversation has no verified bot target. Its history stays here.
            <button type="button" onClick={bind}>Open {nativeBotOptions.find(bot => bot.id === next)?.label || 'available bot'} conversation</button></span> })
      }
    }
  }, [nativeBotCatalogue, nativeBotMode, nativeBotOwner, validNativeTarget, remoteFromUrl,
    sessionFromUrl, ownerRevoked, browseSeat, queueRouteReady, threadReady, hydrateFailure,
    nativeBotOptions, hermesProfiles, nativeBotPreferenceQuery.isPending, messages.length, addToast, setSearchParams])
  const remoteAgentWarning = !activeRemoteId
    ? null
    : remoteAgentsQuery.isError
      ? remoteAgentsQuery.error instanceof Error
        ? // #581: throttle errors get a friendly toast (see effect below) and
          // never raw throttler prose in the picker warning.
          isThrottleError(remoteAgentsQuery.error)
          ? ''
          : remoteAgentsQuery.error.message
        : 'Remote agent list failed'
      : remoteAgentsQuery.isSuccess && remoteAgentsQuery.data?.ok === false
        ? remoteAgentsQuery.data.detail || 'No agents listed on this remote'
        : remoteAgentsQuery.isSuccess && remoteNavbarAgents.length === 0 && ombRemoteId
          ? OMB_NO_AGENTS_WARNING
          : null
  const ombSelectedBotId = ombSendTarget(sessionFromUrl, ombRemoteId || remoteFromUrl, ombBots)
  // #581: any failed remote query that trips the throttle shows one friendly
  // retry toast with the countdown — never the raw DRF line.
  const throttleToastRef = useRef(0)
  useEffect(() => {
    const err = remoteAgentsQuery.error
    if (!isThrottleError(err)) return
    const now = Date.now()
    if (now - throttleToastRef.current < 10_000) return
    throttleToastRef.current = now
    addToast({
      type: 'error',
      title: 'Slow down a moment',
      message: err.message,
    })
  }, [remoteAgentsQuery.error, addToast])

  const isCliAgent = Boolean(
    !teamFromUrl &&
      !remoteFromUrl &&
      !isRemoteBackedTeam &&
      !isRemoteAgent &&
      !isApiBlueprintId(selectedBlueprint) &&
      (selectedCli ||
        agentKind === 'cli' ||
        isAgyProjectSeatId(selectedBlueprint) ||
        isCliBlueprintId(selectedBlueprint) ||
        isCliAgentContext({
          blueprintId: selectedBlueprint,
          searchParams,
        })),
  )

  const supportSelected = Boolean(
    !teamFromUrl &&
      !remoteFromUrl &&
      (isSupportJourneyConsumer(selectedBlueprint) ||
        isSupportAgent({
          id: selectedBlueprint || SUPPORT_AGENT_ID,
          name: selectedAgentName,
        })),
  )

  const isApiAgent = Boolean(
    !teamFromUrl &&
      !remoteFromUrl &&
      !isRemoteBackedTeam &&
      !isRemoteAgent &&
      !isCliAgent,
  )
  const dockRoutineSeat = isApiAgent ? selectedBlueprint : ''
  const dockRoutineCapability = useQuery({
    queryKey: ['profile-routine-capability', replyPrincipal, dockRoutineSeat],
    enabled: Boolean(dockRoutineSeat),
    queryFn: ({ signal }) => apiGet<{ supported: boolean; saved_seat_routines?: boolean }>(
      '/v1/agents/' + encodeURIComponent(dockRoutineSeat) + '/profile-routines/',
      { signal, credential: 'session' },
    ),
    retry: false,
  })
  const dockActivityCapability=useQuery({
    queryKey:['profile-activity-capability',replyPrincipal,dockRoutineSeat],
    enabled:Boolean(dockRoutineSeat),
    queryFn:({signal})=>apiGet<{supported:boolean;computer_supported:boolean}>(
      '/v1/agents/'+encodeURIComponent(dockRoutineSeat)+'/activity/?capability=1',
      {signal,credential:'session'}),
    retry:false,staleTime:60000,
  })
  const showContextUsage = isApiAgent || agentKind === 'blueprint'
  const apiStarterPrompts = useMemo(
    () => (isApiAgent ? resolveEffectiveStarterPrompts(starterPrompts, starterPromptsSet) : []),
    [isApiAgent, starterPrompts, starterPromptsSet],
  )
  // #1257: folder picker applies to local-bound seats only — remote bridges
  // own a different filesystem and must not offer it.
  //
  // #1713 split this in two, because the two consumers CANNOT share one gate.
  // `workspaceFolderEditable` feeds `AgentConfigSidepane`, which renders a real
  // free-text "Working folder" input for any local-bound seat — including an API
  // agent, whose folder the navbar subtitle reads back. Narrowing that gate to
  // CLI would delete working behaviour.
  //
  // The second consumer is the pill's `os-navbar-workspace-subtitle-unset`
  // control, whose destination is the full `AgentEditor`. That editor routes its
  // Workspace section through `AgentWorkspaceBinding`, which offers a folder
  // input and the server directory picker for `kind === 'cli'` ONLY and renders
  // an explicit "Coming soon" stub otherwise. So an API seat was offered a
  // "Select folder" affordance whose destination had no folder control at all.
  //
  // `workspaceFolderPickerSeat` is the one-line gate #1713 asks for, and it is
  // derived from the seat the EDITOR will see rather than from a hand-kept list,
  // so the offer and the destination cannot drift apart.
  const workspaceFolderEditable = Boolean(
    !teamFromUrl && !remoteFromUrl && (isCliAgent || isApiAgent),
  )
  // What `AgentEditor` maps to `kind`, and what `AgentWorkspaceBinding` keys its
  // folder control on. `AgentEditor.tsx` maps anything that is not cli/remote to
  // 'api', and the binding renders the picker for `kind === 'cli'` only — so
  // this is the exact set of seats whose editor destination has the control.
  const workspaceFolderPickerSeat = Boolean(
    !teamFromUrl && !remoteFromUrl && isCliAgent,
  )

  useEffect(() => {
    if (!showContextUsage || !conversationId) {
      setContextUsage(null)
      return
    }
    let cancelled = false
    const agent = teamFromUrl || agentIdFromBlueprint(selectedBlueprint)
    const modelId = (searchParams.get('model') ?? '').trim() || undefined
    void fetchContextUsage({ agentId: agent, conversationId, modelId })
      .then((usage) => {
        if (cancelled) return
        publishContextUsage(usage)
        setContextUsage(usage)
      })
      .catch(() => {
        if (!cancelled) setContextUsage(null)
      })
    return () => {
      cancelled = true
    }
  }, [showContextUsage, conversationId, teamFromUrl, selectedBlueprint, searchParams, setContextUsage])

  const dropdownAgentId = teamFromUrl
    ? `team-${teamFromUrl}`
    : remoteFromUrl || selectedBlueprint || DEFAULT_AGENT_ID
  const storedDropdown = useMemo(
    () => loadAgentDropdownChoice(dropdownAgentId),
    [dropdownAgentId, dropdownTick],
  )

  const discoveredClis = useMemo(
    () =>
      discoverChatClis(
        cliQuery.data,
        searchParams.get('cli') || storedDropdown.cli || selectedCli?.cli,
      ),
    [cliQuery.data, searchParams, storedDropdown.cli, selectedCli],
  )
  // #566: one resolution chain, shared with the audit log. `cliSource` says
  // where the value came from — an `inferred` pick is a fallback guess and must
  // never be presented as the seat's own choice; a non-CLI seat resolves no CLI
  // at all, so a remote agent can no longer end up labelled with a CLI it does
  // not use.
  const namedAgy = selectedBlueprint === 'agy_agent' || selectedBlueprint === 'agy'
  const requestedSwitchId = searchParams.get('cli_switch') || ''
  const agyReceipt = useQuery({
    queryKey: ['agy-route-receipt', transcriptOwnerId, selectedBlueprint, sessionFromUrl, requestedSwitchId],
    enabled: namedAgy && Boolean(sessionFromUrl) && !ownerRevoked && !remoteFromUrl && !teamFromUrl,
    queryFn: ({signal}) => fetchAgyRouteReceipt(selectedBlueprint, sessionFromUrl, signal),
    retry: false,
  })
  const checkedAgyRoute = agyReceipt.data?.route && agyReceipt.data.conversation_id === sessionFromUrl &&
    agyReceipt.data.agent_id === selectedBlueprint && !ownerRevoked
    ? {...agyReceipt.data.route, conversationId: sessionFromUrl, agentId: selectedBlueprint} : null
  const cliResolution = useMemo(
    () =>
      resolveCurrentCli({
        isCliSeat: isCliAgent,
        param: searchParams.get('cli') ?? '',
        persisted: storedDropdown.cli ?? '',
        declared: selectedCli?.cli ?? (isAgyProjectSeatId(selectedBlueprint) ? 'agy' : ''),
        namedSeatCli: namedAgy ? 'agy' : '',
        approvedSwitch: checkedAgyRoute,
        switchId: requestedSwitchId,
        conversationId: sessionFromUrl,
        seatId: selectedBlueprint,
        discovered: discoveredClis,
        preferred: (clis) => preferredChatCli(clis, cliQuery.data?.default_cli ?? ''),
      }),
    [isCliAgent, searchParams, storedDropdown.cli, selectedCli, selectedBlueprint, discoveredClis,
      namedAgy, checkedAgyRoute, requestedSwitchId, sessionFromUrl, cliQuery.data?.default_cli],
  )
  const currentCli = cliResolution.cli
  const importedNativeHistory = isCliAgent && !remoteSeat && !teamFromUrl &&
    queueRouteReady && threadReady && !hydrateFailure &&
    messages.some(row => row.kind === 'native_history_readonly')
  const nativeResumeHeld = importedNativeHistory
  const nativeResumeNotice = nativeResumeHeld
    ? 'This history is read-only. Open History and start a new session to send.'
    : ''
  const folderScope = JSON.stringify([selectedBlueprint, currentCli, workspaceFolderPickerSeat])
  const folderRoute = JSON.stringify([folderScope, conversationId])
  const quickWorkspaceContext = useQuery({
    queryKey: ['quick-workspace-context', selectedBlueprint, currentCli, conversationId],
    enabled: workspaceFolderPickerSeat && (currentCli === 'agy' || currentCli === 'grok') && Boolean(conversationId),
    queryFn: () => readQuickWorkspace(selectedBlueprint, currentCli, conversationId),
    retry: false,
  })
  const actualWorkspaceSubtitle = quickWorkspaceContext.data?.available
    ? quickWorkspaceContext.data.current?.path || '' : undefined
  const [folderMenu, setFolderMenu] = useState<{ route: string; anchor: HTMLElement }>()
  const [workspaceChoices, setWorkspaceChoices] = useState<Record<string, { selected: string; recent: string[]; host: string }>>({})
  const workspaceChoice = workspaceChoices[folderScope]
  const activeFolderMenu = folderMenu?.route === folderRoute ? folderMenu : undefined
  useEffect(() => { setFolderMenu(undefined) }, [folderRoute])
  const closeFolderMenu = useCallback(() => {
    activeFolderMenu?.anchor.focus()
    setFolderMenu(undefined)
  }, [activeFolderMenu])

  const persistedDropdown = useMemo(() => {
    // Project conversations can use different CLIs on the same seat.
    // A model or effort saved for another CLI cannot follow the seat.
    if ((isAgyProjectSeatId(selectedBlueprint) || selectedBlueprint === 'agy_agent' || selectedBlueprint === 'agy') && (storedDropdown.cli || 'agy') !== currentCli) {
      return { ...storedDropdown, model: undefined, effort: undefined }
    }
    return storedDropdown
  }, [currentCli, selectedBlueprint, storedDropdown])

  /* The ACTIVE SEAT's provider scope key, for the navbar Agent picker to filter
     on. The rows in `allPaletteAgents` are the *available* seats; the scope is
     the seat you are ON. Reading the scope off the picker's selected OPTION
     instead asked the highlight to already be a member of the list it is meant
     to constrain, and for a `?cli=` seat it was a member of the WRONG KIND:
     `selectedBlueprint` falls back to `defaultBlueprintId(null)` — the Support
     seat — so the picker read `api:api` off a synthetic blueprint row and
     offered every API seat while sitting on a CLI one.

     The seat's own palette row is the authority when there is one: it carries
     the stamp `paletteScopeKey` gave it, Edit-agent inference override
     included, so the key cannot come out differently from the stamp it is
     compared against. Which row is "the seat" is therefore resolved by
     precedence, never by asking `selectedBlueprint` alone:

       - a remote seat names none, because `?remote=` hands the picker the
         remote's OWN roster rather than the cross-kind palette. That list is
         already scoped; asserting a key for it would be a claim nothing checks.
       - a CLI seat is `selectedCli`, the rail row behind `?blueprint=` or the
         `?cli=` host. `selectedBlueprint` would answer "Support" instead.
       - a team seat is the `?team=` param.
       - everything else — API seats and remote-BOUND agents — is the
         `?blueprint=` param, which for those is not a fallback.

     The two trailing branches are seat params with no palette row of their
     own, each resolved through `providerScopeKey` exactly as the rows are, so
     they land on the same key a row would have carried. */
  const activeSeatProviderScope = useMemo(() => {
    if (remoteFromUrl) return ''
    const seatId = teamFromUrl
      ? teamFromUrl
      : isCliAgent
        ? (selectedCli?.id ?? '')
        : selectedBlueprint
    const seatRow = seatId ? allPaletteAgents.find((row) => row.id === seatId) : undefined
    if (seatRow) return seatRow.provider
    if (teamFromUrl) return providerScopeKey({ kind: 'team', id: teamFromUrl })
    if (isCliAgent && currentCli) return providerScopeKey({ kind: 'cli', id: currentCli })
    return ''
  }, [
    allPaletteAgents,
    remoteFromUrl,
    teamFromUrl,
    isCliAgent,
    selectedCli,
    selectedBlueprint,
    currentCli,
  ])

  // #550: the composer `+` menu's contents are derived from the seat rather than
  // hardcoded per item, so an item cannot be added ungated. See lib/composerMenu.
  // #1230: Compact is API-only — no CLI/remote opt-in lights it up any more.
  // #551: the kind base's published declarations (GET /v1/cli-agents/), when
  // the backend publishes them. The seat's own kind row wins; older payloads
  // leave this undefined and the menu falls back to the kind-derived gates.
  const declaredCapabilities = useMemo(() => {
    const payload = cliQuery.data as { seat_capabilities?: Record<string, Record<string, { enabled: boolean; reason: string }>> } | undefined
    const published = payload?.seat_capabilities
    if (!published) return undefined
    const kindKey = isCliAgent ? 'cli' : isRemoteAgent || isRemoteBackedTeam ? 'remote' : 'api'
    return published[kindKey]
  }, [cliQuery.data, isCliAgent, isRemoteAgent, isRemoteBackedTeam])

  /* #2169 — what the Stop control may claim on this seat, read from the SAME
     published declarations rather than from a second kind inference. The row is
     chosen with `parallelFanOutKindFor` because that is already this repo's one
     answer to "which published kind row describes the seat on screen" (a team
     is its own row; a remote-backed team stays on the remote row, because the
     turn belongs to the remote provider). `declaredCapabilities` above keeps its
     own three-way key on purpose: the composer menu and the navbar pickers were
     measured against it, and re-deriving it here would move a gate that is not
     this leaf's to move. */
  const interruptCapability = useMemo<InterruptCapability>(() => {
    const payload = cliQuery.data as { seat_capabilities?: Record<string, Record<string, { enabled: boolean; reason: string }>> } | undefined
    const published = payload?.seat_capabilities
    if (!published) {
      return seatOffersInterrupt({ kind: agentKind })
    }
    const kindKey = parallelFanOutKindFor({
      teamId: teamFromUrl,
      isCli: isCliAgent,
      isRemote: Boolean(isRemoteAgent || remoteFromUrl),
      isRemoteBackedTeam,
    })
    return seatOffersInterrupt({
      kind: kindKey,
      declared: published[kindKey],
    })
  }, [
    cliQuery.data,
    agentKind,
    teamFromUrl,
    isCliAgent,
    isRemoteAgent,
    remoteFromUrl,
    isRemoteBackedTeam,
  ])

  const composerMenu = composerMenuCapabilities({
    isApi: isApiAgent,
    isCli: isCliAgent,
    isRemote: isRemoteAgent || isRemoteBackedTeam,
    // #1220: the operator's rewrite opt-in gates the + menu item.
    rewriteEnabled: composerRewriteEnabled,
    // #516: the same swarm-owned reading the rail's Plugins entry gates on,
    // using the exact seat pair ChatPage publishes (id + kind) so the composer
    // menu cannot disagree with the badge.
    pluginsSwarmOwned: isSwarmOwnedAgent(activeChatAgentId || '', agentKind),
    // #551: declarations outrank kind-derived gates (one channel, ADR-005).
    declaredCapabilities,
  })

  // #1202: the navbar Agent / Session pickers consume ONE declared predicate
  // (never a re-derived per-surface kind identity) plus the operator's
  // hide-unsupported toggles. The Agent control never switches the seat.
  const navbarCapabilities = useMemo(
    () =>
      navbarSeatCapabilities({
        kind: teamFromUrl
          ? 'team'
          : remoteFromUrl
            ? 'remote'
            : isCliAgent
              ? 'cli'
              : 'api',
        isCli: isCliAgent,
        remoteSessions:
          (configuredRemoteRows.find((row) => row.id === activeRemoteId)?.capabilities as
            | { sessions?: boolean }
            | undefined)?.sessions ??
          (selectedRemote?.capabilities as { sessions?: boolean } | undefined)?.sessions,
        // Same declared row, read only so a task harness's disabled Sessions
        // control explains "tasks, not chats" instead of "stateless".
        remoteTasks:
          (configuredRemoteRows.find((row) => row.id === activeRemoteId)?.capabilities as
            | { tasks?: boolean }
            | undefined)?.tasks ??
          (selectedRemote?.capabilities as { tasks?: boolean } | undefined)?.tasks ??
          false,
        declared: declaredCapabilities,
        providerName: selectedRemote
          ? remoteDisplayName(selectedRemote)
          : isCliAgent
            ? currentCli || 'CLI host'
            : selectedAgentName,
      }),
    [
      teamFromUrl,
      remoteFromUrl,
      isCliAgent,
      selectedRemote,
      configuredRemoteRows,
      activeRemoteId,
      declaredCapabilities,
      currentCli,
      selectedAgentName,
    ],
  )
  const navbarPickerPrefs = useNavbarPickerPrefs()

  /** The agent's own configured remote endpoint, if any. */
  const agentRemote = useMemo(
    () => loadAgentEdit(selectedBlueprint).remote,
    [selectedBlueprint],
  )

  /**
   * #570: choices for the CLI session's remote box.
   *
   * There is deliberately **no `Local` row**. An empty value means "follow the
   * agent's own endpoint", which is also the state the select falls back to, so a
   * `Local` row duplicated the agent's endpoint in the common case — and was the
   * *only* row when the agent has no remote, i.e. a control offering a choice of
   * one. Instead:
   *
   *  - the agent's own endpoint is the default row (labelled with the endpoint, or
   *    `This host` when the agent has none), so the default is named by what it
   *    actually is rather than by a synonym for "not remote";
   *  - the listed boxes exclude that endpoint, so nothing is offered twice;
   *  - the picker is only rendered when at least one *other* box is discovered,
   *    because otherwise there is nothing to choose.
   *
   * This also fixes a silent misreport: the previous option value was
   * `remote.box || remoteEndpointLabel(remote)` while the select's value was
   * `remote.box || ''`, so an agent with `remote.host` and no `remote.box` had a
   * value matching no option and the browser displayed the first row (`Local`).
   */
  const cliRemoteSession = useMemo(
    () => cliRemoteSessionChoices(agentRemote, cliQuery.data?.remote_boxes),
    [agentRemote, cliQuery.data],
  )

  const cliModelsQuery = useQuery({
    queryKey: ['cli-models', currentCli],
    queryFn: () => fetchCliModels(currentCli),
    enabled: Boolean(isCliAgent && currentCli),
    retry: 1,
  })
  const cliModelProbe = useMemo(
    () => honestChatCliModels(cliModelsQuery.data),
    [cliModelsQuery.data],
  )
  // #1356: the set of API / LiteLLM profile ids. They are a *different*
  // namespace from CLI model ids — a CLI seat must never offer one (it would
  // fail at `<cli> --model`).
  const apiProfileModelIds = useMemo(
    () =>
      new Set(
        apiModelOptionsFromProfiles(
          llmProfilesQuery.data?.profiles,
          llmProfilesQuery.data?.default_llm_profile
            ? [llmProfilesQuery.data.default_llm_profile]
            : [],
        ).map((opt) => opt.id),
      ),
    [llmProfilesQuery.data],
  )
  const availableCliModels = useMemo(() => {
    // #1356: keep only the CLI's own probed models; a stale saved model that
    // is an API profile id (leaked from a previous API seat or `?model=`) is
    // foreign and must not be listed.
    const models = filterCliModels(cliModelProbe.models, apiProfileModelIds)
    if (!namedAgy || currentCli !== 'agy') return models
    // An explicit per-AGY pin remains visible even during catalogue outages.
    // The backend verifies an exact pin rather than silently substituting.
    const saved = storedDropdown.cli === 'agy' ? (storedDropdown.model || '').trim() : ''
    const requested = searchParams.get('cli') === 'agy' ? (searchParams.get('model') || '').trim() : ''
    return [...new Set(['default', ...models, ...(saved ? [saved] : []), ...(requested ? [requested] : [])])]
  }, [cliModelProbe.models, apiProfileModelIds, namedAgy, currentCli, storedDropdown.cli, storedDropdown.model, searchParams])
  const cliModelWarning = useMemo(() => {
    if (availableCliModels.length > 0) return cliModelProbe.warning
    if (cliModelsQuery.isFetching || cliModelsQuery.isLoading) return null
    if (cliModelProbe.warning) return cliModelProbe.warning
    if (cliModelsQuery.isError) return 'Model probe failed'
    if (cliModelsQuery.isFetched && currentCli) return 'No models discovered'
    return null
  }, [
    availableCliModels.length,
    cliModelProbe.warning,
    cliModelsQuery.isError,
    cliModelsQuery.isFetched,
    cliModelsQuery.isFetching,
    cliModelsQuery.isLoading,
    currentCli,
  ])

  const storedSwitch = [...messages].reverse().find(row => row.kind === 'provider_switch' && row.providerSwitch)?.providerSwitch
  const providerSwitchId = namedAgy ? (checkedAgyRoute?.id === requestedSwitchId && checkedAgyRoute.target === currentCli ? requestedSwitchId : '') : requestedSwitchId
  const currentCliModel = useMemo(() => {
    if (namedAgy && providerSwitchId && checkedAgyRoute?.model) return checkedAgyRoute.model
    if (!namedAgy && storedSwitch?.id === providerSwitchId && storedSwitch?.destination_model) return storedSwitch.destination_model
    const fromParam = (searchParams.get('model') ?? '').trim()
    const saved = (persistedDropdown.model || '').trim()
    if (currentCli === 'pi') return resolvePiModelChoice(fromParam, saved)
    if (fromParam && availableCliModels.includes(fromParam) && (!namedAgy || !searchParams.get('cli') || searchParams.get('cli') === currentCli)) return fromParam
    if (saved && availableCliModels.includes(saved)) return saved
    return namedAgy && currentCli === 'agy' ? 'default' : availableCliModels[0] || ''
  }, [searchParams, availableCliModels, persistedDropdown.model, storedSwitch, providerSwitchId, namedAgy, checkedAgyRoute, currentCli])
  // #856: routing/dropdown plumbing moved verbatim to features/chat/useChatRouting.ts.
  const routingHook = useChatRouting({
    threadKey,
    setThreads,
    teamFromUrl,
    remoteFromUrl,
    selectedBlueprint,
    conversationIdRef,
    isRemoteAgent,
    isRemoteBackedTeam,
    isCliAgent,
    activeChatAgentId,
    currentCli,
    cliFromUrl,
    providerSwitchId,
    activeRemoteId,
    dropdownAgentId,
    setSearchParams,
    addToast,
  })
  const {
    recordDropdownChange,
    reconfigureProviderForSeat,
    applyCliRoutingChange,
    applyApiRoutingChange,
    warnBeforeEngineSwitch,
    isProjectCliHopPending,
    projectCliHopPending,
  } = routingHook

  // Effort's UI home is agent config, because the composer control is
  // provider-only. The options come from the same discovered model ids the
  // routing chip resolves from, so the config control and the chip offer one
  // answer, and `null` means this seat has no effort dimension at all.
  const seatEffortBinding = useMemo(
    () =>
      isCliAgent
        ? effortBindingForSeat(availableCliModels, currentCliModel, persistedDropdown.effort)
        : null,
    [availableCliModels, currentCliModel, isCliAgent, persistedDropdown.effort],
  )
  // One binding path: an effort pick from config emits exactly the change a
  // sibling model variant emits, so the persisted dropdown record, the `?model=`
  // channel and the status line are written by the same code either way.
  const setSeatEffort = useCallback(
    (effort: EffortToken) => {
      if (!seatEffortBinding) return
      applyCliRoutingChange(
        effortRouteChange({
          agent: currentCli,
          binding: seatEffortBinding,
          effort,
          boundModel: currentCliModel,
        }),
      )
    },
    [applyCliRoutingChange, currentCli, currentCliModel, seatEffortBinding],
  )

  useEffect(() => {
    // REQ-28: a selected composition team uses ?team=; do not clobber it
    // with the Support default (REQ-23 owns send-to-all). Merge blueprint
    // onto the existing query so ?cli= / ?model= / ?session= survive.
    if (searchParams.get('team') || searchParams.get('remote') || searchParams.get('blueprint')) {
      return
    }
    // A bare `?cli=` is a CLI seat, and the shared CLI blueprint is what makes
    // `?cli=` name a host at all: `selectedBlueprint` would otherwise fall back
    // to `support`, an API row, and `isCliAgent` would read false — the picked
    // CLI host, its models and its conversation silently ignored. The rail's
    // own links already write `?blueprint=cli_agent&cli=<cli>`; this keeps a
    // hand-written or history-restored `?cli=<cli>` on the same seat.
    setSearchParams(
      (prev) => {
        if (prev.get('team') || prev.get('remote') || prev.get('blueprint')) return prev
        const next = new URLSearchParams(prev)
        const cli = (prev.get('cli') || '').trim()
        next.set('blueprint', cli ? 'cli_agent' : SUPPORT_AGENT_ID)
        return next
      },
      { replace: true },
    )
  }, [searchParams, setSearchParams])

  // #169: remember which team already got the seat default, so roster
  // re-renders never clobber an explicit later pick (All members / a member).
  const teamDefaultedRef = useRef<string | null>(null)

  useEffect(() => {
    if (teamFromUrl && sessionFromUrl) {
      setMemberTarget(sessionFromUrl)
      teamDefaultedRef.current = teamFromUrl
      return
    }
    if (!teamFromUrl) {
      teamDefaultedRef.current = null
      setMemberTarget(ALL_MEMBERS_TARGET)
      return
    }
    // #169: default the send-target to the chat pane's nominated seat — the
    // configured Chief of Staff, else the first roster member ("First") — the
    // same REQ-130 policy the sidebar picker uses. An explicit pick wins.
    if (teamDefaultedRef.current === teamFromUrl) return
    // An explicit All members pick outranks the nominated-seat default (#288).
    if (allMembersFromUrl) {
      teamDefaultedRef.current = teamFromUrl
      setMemberTarget(ALL_MEMBERS_TARGET)
      return
    }
    if (!selectedTeam) return
    teamDefaultedRef.current = teamFromUrl
    setMemberTarget(defaultSessionForTeam(selectedTeam)?.memberId ?? ALL_MEMBERS_TARGET)
  }, [teamFromUrl, sessionFromUrl, allMembersFromUrl, selectedTeam])

  useEffect(() => {
    const onSwitched = (event: Event) => {
      const detail = (event as CustomEvent<{ agentId?: string; conversationId?: string }>).detail
      const agent = agentIdFromBlueprint(effectiveSeatId)
      if (!detail?.conversationId || teamFromUrl || remoteFromUrl) return
      if (detail.agentId && agentIdFromBlueprint(detail.agentId) !== agent) return
      setConversationId(detail.conversationId)
    }
    const onHopped = (event: Event) => {
      const detail = (event as CustomEvent<{ agentId?: string; status?: string }>).detail
      const agent = agentIdFromBlueprint(effectiveSeatId)
      if (!detail?.status?.trim() || teamFromUrl || remoteFromUrl) return
      if (detail.agentId && agentIdFromBlueprint(detail.agentId) !== agent) return
      const statusMsg: ChatMessage = {
        key: `hop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'status',
        text: detail.status,
        streaming: false,
        ts: new Date().toISOString(),
      }
      setThreads((prev) => ({
        ...prev,
        [threadKey]: [...(prev[threadKey] ?? []), statusMsg],
      }))
    }
    window.addEventListener(CLI_SESSION_SWITCHED_EVENT, onSwitched)
    window.addEventListener(AGENT_CONVERSATION_EVENT, onSwitched)
    window.addEventListener(CLI_SESSION_HOPPED_EVENT, onHopped)
    return () => {
      window.removeEventListener(CLI_SESSION_SWITCHED_EVENT, onSwitched)
      window.removeEventListener(AGENT_CONVERSATION_EVENT, onSwitched)
      window.removeEventListener(CLI_SESSION_HOPPED_EVENT, onHopped)
    }
  }, [effectiveSeatId, teamFromUrl, remoteFromUrl, threadKey, setConversationId])

  useEffect(() => {
    const onEdits = () => setEditsTick((tick) => tick + 1)
    const onDropdowns = () => setDropdownTick((tick) => tick + 1)
    window.addEventListener(AGENT_EDITS_CHANGED_EVENT, onEdits)
    window.addEventListener(AGENT_PROFILE_CHANGED_EVENT, onEdits)
    window.addEventListener(TEAM_EDITS_CHANGED_EVENT, onEdits)
    window.addEventListener(AGENT_REMOTE_BINDINGS_CHANGED_EVENT, onEdits)
    window.addEventListener(AGENT_DROPDOWNS_CHANGED_EVENT, onDropdowns)
    return () => {
      window.removeEventListener(AGENT_EDITS_CHANGED_EVENT, onEdits)
      window.removeEventListener(AGENT_PROFILE_CHANGED_EVENT, onEdits)
      window.removeEventListener(TEAM_EDITS_CHANGED_EVENT, onEdits)
      window.removeEventListener(AGENT_REMOTE_BINDINGS_CHANGED_EVENT, onEdits)
      window.removeEventListener(AGENT_DROPDOWNS_CHANGED_EVENT, onDropdowns)
    }
  }, [])

  useEffect(() => {
    if (!showRemotesControl) {
      // #1445: leaving AnythingLLM / a remote seat must drop the bound id so
      // the header session switcher cannot keep showing that remote.
      setSelectedRemoteId('')
      return
    }
    setSelectedRemoteId(
      resolveBoundRemoteId({
        remoteFromUrl,
        persisted: persistedRemote,
        agentRemoteId: (selectedAgent as { remote_id?: string })?.remote_id,
        configuredIds: configuredRemoteRows.map((row) => row.id),
      }),
    )
  }, [
    showRemotesControl,
    remoteFromUrl,
    bindingAgentId,
    persistedRemote,
    selectedAgent,
    remotesCatalog,
  ])

  useEffect(() => {
    if (browseSeat || !remoteSeat || remotePending || taskOnly || herdrRoute) {
      setRemoteThreadPicker(null)
      return
    }
    if (sessionFromUrl) {
      setRemoteThreadPicker(null)
      return
    }
    if (!remoteListsSessions({ id: remoteFromUrl, kind: remoteKind })) return
    let cancelled = false
    void fetchRemoteThreadSessions({
      id: remoteFromUrl,
      kind: remoteKind,
      title: remoteFromUrl,
    })
      .then((sessions) => {
        if (cancelled) return
        // #852: landing on a session-capable remote without a session in the
        // URL goes to the most recent conversation directly — the picker is
        // an explicit navbar action, never an automatic modal on click.
        const latest = mostRecentRemoteSession(sessions)
        if (latest) {
          rememberSession(remoteKey(remoteFromUrl, latest.memberId || latest.id), latest)
          setSearchParams(
            (prev) => {
              const next = new URLSearchParams(prev)
              next.set('remote', remoteFromUrl)
              next.set('session', String(latest.memberId || latest.id))
              return next
            },
            { replace: true },
          )
          return
        }
        setRemoteThreadPicker(null)
      })
      .catch(() => {
        if (!cancelled) setRemoteThreadPicker(null)
      })
    return () => {
      cancelled = true
    }
  }, [remoteFromUrl, sessionFromUrl, remoteKind, remoteSeat, remotePending, browseSeat, taskOnly])


  useEffect(() => {
    if (teamFromUrl) {
      setNewChatPerTask(false)
      setUseSuggestions(false)
      setVoiceBind(EMPTY_VOICE_BIND)
      setStarterPrompts([])
      setStarterPromptsSet(false)
      setStarterPromptNotice(null)
      return
    }
    const agent = agentIdFromBlueprint(selectedBlueprint)
    setNewChatPerTask(loadLocalNewChatPerTask(agent))
    setUseSuggestions(loadLocalUseSuggestions(agent))
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<AgentSettingsChangedDetail>).detail
      if (detail?.agentId && detail.agentId === agent) {
        if (typeof detail.new_chat_per_task === 'boolean') {
          setNewChatPerTask(detail.new_chat_per_task)
        }
        if (typeof detail.use_suggestions === 'boolean') {
          setUseSuggestions(detail.use_suggestions)
        }
        setVoiceBind((prev) => parseVoiceBind({ ...prev, ...detail }))
        if (detail.starter_prompts === null) {
          setStarterPrompts([])
          setStarterPromptsSet(false)
        } else if (Array.isArray(detail.starter_prompts)) {
          setStarterPrompts(parseStarterPrompts(detail.starter_prompts))
        }
        if (typeof detail.starter_prompts_set === 'boolean') {
          setStarterPromptsSet(detail.starter_prompts_set)
        }
      }
    }
    window.addEventListener(AGENT_SETTINGS_CHANGED_EVENT, onChange)
    let cancelled = false
    void fetchAgentSettings(agent).then((settings) => {
      if (cancelled) return
      if (settings.agent_id && settings.agent_id !== agent) return
      setNewChatPerTask(settings.new_chat_per_task)
      setUseSuggestions(settings.use_suggestions)
      setVoiceBind(parseVoiceBind(settings))
      setStarterPrompts(settings.starter_prompts)
      setStarterPromptsSet(settings.starter_prompts_set)
    })
    void fetchAgentProfile(agent)
    return () => {
      cancelled = true
      window.removeEventListener(AGENT_SETTINGS_CHANGED_EVENT, onChange)
    }
  }, [selectedBlueprint, teamFromUrl])

  useEffect(() => {
    spokenReplyKeysRef.current = new Set()
    autoSpeakHydratedRef.current = false
  }, [activeChatAgentId, conversationId])

  useEffect(() => {
    if (!autoSpeakHydratedRef.current) {
      for (const message of messages) {
        if (message.role === 'assistant' && !message.streaming) {
          spokenReplyKeysRef.current.add(message.key)
        }
      }
      if (threadReady) autoSpeakHydratedRef.current = true
      return
    }
    const next = nextAutoSpeakText({
      autoSpeak: voiceBind.auto_speak_replies,
      messages,
      alreadySpoken: spokenReplyKeysRef.current,
      hydrated: true,
    })
    if (!next) return
    spokenReplyKeysRef.current.add(next.key)
    const seatSpeech = applyVoiceBindToSpeechSettings(
      parseSpeechSettings(speechQuery.data ?? EMPTY_SPEECH),
      voiceBind,
    )
    const path = resolveTtsPath(seatSpeech)
    if (!path) return
    void (async () => {
      try {
        if (path === 'system') {
          speakSystem(next.text)
          return
        }
        await speakCustom(next.text, {
          voice: voiceBind.speech_mode === 'inherit' ? undefined : voiceBind.tts_voice || undefined,
          instruction:
            voiceBind.speech_mode === 'inherit'
              ? undefined
              : voiceBind.tts_voice_instruction || undefined,
          agentId: activeChatAgentId,
        })
      } catch {
        /* auto-speak is best-effort */
      }
    })()
  }, [
    messages,
    voiceBind,
    threadReady,
    speechQuery.data,
    activeChatAgentId,
  ])

  useEffect(() => {
    let cancelled = false
    const applyPrefs = (server: UserPrefs | null | undefined) => {
      if (cancelled) return
      // Never promote localStorage or an unsaved folder edit into a memory scope.
      // This is a server-returned hint; local-memory API grants remain authoritative.
      setLocalMemoryProject(localMemoryProjectForSections(server?.rail_sections))
      if (!server) return
      setContextStrategy(parseContextStrategy(server.context_strategy))
      setCullTriggerPct(parseCullTriggerPct(server.context_cull_trigger_pct))
    }
    void fetchUserPrefs().then(applyPrefs)
    const onPrefs = (event: Event) => {
      applyPrefs((event as CustomEvent<UserPrefs>).detail)
    }
    window.addEventListener(USER_PREFS_CHANGED_EVENT, onPrefs)
    return () => {
      cancelled = true
      window.removeEventListener(USER_PREFS_CHANGED_EVENT, onPrefs)
    }
  }, [])

  useEffect(() => {
    void hydrateRoleAgentTipDismissed().then((dismissed) => {
      if (dismissed) setRoleTipDismissed(true)
    })
  }, [])

  useEffect(() => {
    void hydrateDefaultLlmTipDismissed().then((dismissed) => {
      if (dismissed) setDefaultLlmTipDismissed(true)
    })
  }, [])

  useEffect(() => {
    void hydrateHostCliTipDismissed().then((dismissed) => {
      if (dismissed) setHostCliTipNeverDismissed(true)
    })
  }, [])

  // #1700 (3): pull the server-persisted dismissal in on mount. A tip dismissed
  // yesterday must not greet the operator again today.
  useEffect(() => {
    let cancelled = false
    void hydrateVanillaTipDismissals([CONFIGURE_API_TIP_ID]).then((ids) => {
      if (cancelled || ids.length === 0) return
      setVanillaTipDismissed(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const noteHydrateFailure = useCallback((bucketKey: string, err: unknown) => {
    setRestoreNotice(null)
    const hadMessages = (threadsRef.current[bucketKey] ?? []).length > 0
    const detail = err instanceof Error ? err.message.trim() : ''
    const fallback = 'The transcript could not be fetched.'
    // #581: a 429 shows the friendly retry toast (with countdown), never
    // raw throttler prose — the typed message from lib/api is already clean.
    if (isThrottleError(err)) {
      addToast({
        type: 'error',
        title: 'Slow down a moment',
        message: err.message,
      })
      setThreadReady(true)
      return
    }
    const requiresSignIn = isAuthError(err) && err.status === 401
    if (!requiresSignIn) {
      addToast({
        type: 'error',
        title: 'Could not load chat',
        message: hadMessages
          ? 'The transcript could not be fetched. Existing messages were kept.'
          : detail || fallback,
      })
    }
    // #1793: a failed load says so EVEN WHEN a previous copy is on screen.
    // Recording it unconditionally lets the transcript label the rows it is
    // showing as the kept copy rather than live data; the empty-thread error
    // block still requires an empty transcript to render.
    setHydrateFailure({ message: detail || fallback, requiresSignIn })
    if (!hadMessages) {
      setRestoreNotice(null)
    }
    setThreadReady(true)
  }, [addToast])

  // Per-agent thread: stable conversation id + hydrate from disk/DB.
  // Team threads use a stable team-* conversation id and do not use agent JSON.
  // No history chrome — messages just come back after reload / agent switch.
  //
  // Team hydrate is isolated from ?session= (member target). Writing the
  // header dropdown into the URL must not refetch or wipe the in-memory
  // team thread (REQ-171A-1 / #601).
  useEffect(() => {
    if (!teamFromUrl) return
    setThreadReady(false)
    setRestoreNotice(null)
    setHydrateFailure(null)
    setSuggestionChips([])
    const key = teamThreadId(teamFromUrl)
    const switched =
      lastHydratedAgentRef.current !== null && lastHydratedAgentRef.current !== key
    lastHydratedAgentRef.current = key
    // #604/REQ-171A-4: never pre-wipe the destination rows before the hydrate
    // fetch — a failed fetch must keep the previous messages on screen with
    // the keep-toast, not an empty transcript. Freshness comes from flush=1.
    setConversationId(key)
    setEditingKey(null)
    setAgentKind('api')
    setMessagesEditable(false)
    userKeyCounterRef.current = 0
    let cancelled = false
    // Same reason as the seat hydrate below: the pane is the only reason to
    // keep this conversation's GET open.
    const controller = new AbortController()
    ;(async () => {
      try {
        const thread = await fetchAgentThread(key, key, { flush: switched, signal: controller.signal, railOwnerId: teamHideId(teamFromUrl) })
        if (cancelled) return
        setHydrateFailure(null)
        setOlderPageByThread((prev) => ({
          ...prev,
          [key]: { hasMore: thread.has_more === true, cursor: thread.cursor || '' },
        }))
        setSummariesByThread((prev) => ({
          ...prev,
          [key]: thread.summaries,
        }))
        if (thread.context_meta) setContextMeta(thread.context_meta)
        if (thread.messages.length === 0) {
          setRestoreNotice(null)
          if (switched) {
            setThreads((prev) => commitHydratedRows(prev, key, [], key, headerFaceAgentId))
          }
          setThreadReady(true)
          return
        }
        setRestoreNotice(restoredSessionNotice(thread.messages, 'team'))
        setThreads((prev) =>
          commitHydratedRows(
            prev,
            key,
            hydrateThreadRowsAndRegister(thread.messages, headerFaceAgentId),
            key,
            headerFaceAgentId,
          ),
        )
        setThreadReady(true)
      } catch (err) {
        if (cancelled) return
        noteHydrateFailure(key, err)
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [teamFromUrl, noteHydrateFailure, setConversationId])

  useEffect(() => {
    if (teamFromUrl || browseSeat || ownerRevoked || herdrRoute) return
    setThreadReady(false)
    setVerifiedLocalAddress(undefined)
    setProvisionalAddress(undefined)
    setRestoreNotice(null)
    setHydrateFailure(null)
    setSuggestionChips([])
    if (remoteFromUrl) {
      // #1793: the same remoteThreadId() the render key uses, so the request
      // and the render can never address different conversations.
      const key = remoteConversationId
      const switched =
        lastHydratedAgentRef.current !== null && lastHydratedAgentRef.current !== key
      lastHydratedAgentRef.current = key
      // #604/REQ-171A-4: no pre-wipe (see the API/team hydrate above).
      setConversationId(key)
      setEditingKey(null)
      setAgentKind('remote')
      setMessagesEditable(false)
      userKeyCounterRef.current = 0
      let cancelled = false
      const controller = new AbortController()
      ;(async () => {
        try {
          // Same GET /chat/thread/ path as API/team — do not return early (REQ-171A-4 / #604).
          const thread = await fetchAgentThread(`remote:${remoteFromUrl}`, key, {
            railOwnerId: transcriptOwnerId,
            verifySelection: Boolean(sessionFromUrl),
            flush: switched,
            signal: controller.signal,
          })
          if (cancelled) return
          if (thread.session_missing) {
            window.dispatchEvent(new CustomEvent(VERIFIED_REMOTE_CONVERSATION_EVENT, {
              detail: { remote: remoteFromUrl, session: sessionFromUrl, missing: true },
            }))
            setMissingAddress({ route: conversationRoute, id: key })
            setRestoreNotice(missingSessionNotice())
            setThreads(prev => ({...prev, [key]:[]}))
            setSummariesByThread(prev => ({...prev, [key]:[]}))
            setOlderPageByThread(prev => ({...prev, [key]:NO_OLDER_PAGE}))
            setThreadReady(true)
            return
          }
          setMissingAddress(previous => previous?.id === key ? undefined : previous)
          hydrateSessionLabel(remoteKey(remoteFromUrl, sessionFromUrl), sessionFromUrl, thread)
          // An empty lookup can echo the URL without confirming native history.
          const hasHistory = thread.messages.some(row =>
            row.kind !== 'prior_history' && (row.role === 'user' || row.role === 'assistant') &&
            !row.external_task && !row.fatal_config_error && row.content.trim())
          if (sessionFromUrl && thread.confirmedAddress && hasHistory) {
            window.dispatchEvent(new CustomEvent(VERIFIED_REMOTE_CONVERSATION_EVENT, {
              detail: { remote: remoteFromUrl, session: sessionFromUrl },
            }))
          }
          setHydrateFailure(null)
          setOlderPageByThread((prev) => ({
            ...prev,
            [key]: { hasMore: thread.has_more === true, cursor: thread.cursor || '' },
          }))
          setSummariesByThread((prev) => ({
            ...prev,
            [key]: thread.summaries,
          }))
          if (thread.context_meta) setContextMeta(thread.context_meta)
          if (thread.messages.length === 0) {
            setRestoreNotice(null)
            if (switched) {
              setThreads((prev) => commitHydratedRows(prev, key, [], key, thread.agent_id))
            }
            setThreadReady(true)
            return
          }
          setRestoreNotice(restoredSessionNotice(thread.messages, 'remote'))
          setThreads((prev) =>
            commitHydratedRows(
              prev,
              key,
              hydrateThreadRowsAndRegister(thread.messages, headerFaceAgentId),
              key,
              thread.agent_id,
            ),
          )
          setThreadReady(true)
        } catch (err) {
          if (cancelled) return
          noteHydrateFailure(key, err)
        }
      })()
      return () => {
        cancelled = true
        controller.abort()
      }
    }

    // Two keys on purpose. `seatKey` is the rail id, so codex and claude do not
    // share a conversation. `serverAgent` is the blueprint the socket writes;
    // the thread GET has to name that seat or the rows read as someone else's.
    const seatKey = agentIdFromBlueprint(effectiveSeatId)
    const serverAgent = agentIdFromBlueprint(selectedBlueprint)
    const ownerAtRequest = getRailPreviewScope()
    const stored = peekConversationIdForAgent(seatKey)
    const reload = reloadConversationRef.current
    const resolvedSession = sessionFromUrl || (reload.route === conversationRoute ? reload.id : '') || stored || ''
    const fresh = !resolvedSession && newChatPerTask
    const nextId = fresh
      ? taskAddress(seatKey)
      : resolvedSession || conversationIdForAgent(seatKey)
    // The key the NEXT render will read: the same derivation as `threadKey`,
    // but with the conversation id this effect is about to commit rather than
    // the one the current render still holds. Deriving it here from `nextId`
    // also means there is no second spelling of the key to drift — the old
    // one filed a hydrate under the agent id, which is not the bucket the
    // render reads under newChatPerTask.
    const hydrateKey = seatThreadKey({
      teamFromUrl,
      remoteThreadKey: remoteConversationId,
      sessionFromUrl,
      newChatPerTask,
      blueprint: effectiveSeatId,
      conversationId: nextId,
    })
    const switched =
      lastHydratedAgentRef.current !== null &&
      lastHydratedAgentRef.current !== hydrateKey
    lastHydratedAgentRef.current = hydrateKey
    // #604/REQ-171A-4: no pre-wipe (see the API/team hydrate above).
    setConversationId(nextId)
    if (resolvedSession) {
      if (reload.route === conversationRoute && reload.id === nextId) reload.id = ''
    }
    setEditingKey(null)
    setAgentKind(classifyAgentKind(serverAgent))
    setMessagesEditable(canEditAgentMessages(serverAgent) && !remoteFromUrl)
    userKeyCounterRef.current = 0
    if (fresh) {
      setProvisionalAddress({ route: conversationRoute, id: nextId })
      // New empty session — do not restore a prior transcript.
      setRestoreNotice(null)
      setHydrateFailure(null)
      // No fetch ran, so no page position came back for this key. Clear any left
      // by a previous visit rather than letting a stale cursor offer to page
      // into a conversation this one has nothing to do with.
      setOlderPageByThread((prev) =>
        prev[hydrateKey] ? { ...prev, [hydrateKey]: NO_OLDER_PAGE } : prev,
      )
      setThreadReady(true)
      return
    }
    let cancelled = false
    // The pane that asked for this thread is the only reason to keep it open:
    // aborting on cleanup stops a dead conversation's GET from holding a #726
    // slot (and its slot-counted burst budget) while the user is elsewhere.
    const controller = new AbortController()
    ;(async () => {
      try {
        // An empty override mints under serverAgent and drops this CLI's id.
        const thread = await fetchAgentThread(serverAgent, nextId, {
          railOwnerId: transcriptOwnerId,
          verifySelection: Boolean(resolvedSession),
          flush: switched,
          signal: controller.signal,
        })
        if (cancelled) return
        setHydrateFailure(null)
        setOlderPageByThread((prev) => ({
          ...prev,
          [hydrateKey]: { hasMore: thread.has_more === true, cursor: thread.cursor || '' },
        }))
        if (isCliAgent && currentCli && resolvedSession === nextId) {
          hydrateSessionLabel(cliKey(selectedBlueprint, currentCli, nextId), nextId, thread)
        } else if (!isCliAgent && resolvedSession === nextId) {
          hydrateSessionLabel(apiSessionKey(seatKey, nextId), nextId, thread)
        }
        setAgentKind(thread.kind ?? classifyAgentKind(serverAgent))
        setMessagesEditable(
          !teamFromUrl &&
            !remoteFromUrl &&
            (thread.editable ?? canEditAgentMessages(serverAgent, thread.kind)),
        )
        setSummariesByThread((prev) => ({
          ...prev,
          [hydrateKey]: thread.summaries,
        }))
        if (thread.context_meta) setContextMeta(thread.context_meta)
        if (thread.session_missing) {
          if (thread.confirmedAddress) forgetMissingAgentConversation(seatKey, nextId, ownerAtRequest)
          setMissingAddress({ route: conversationRoute, id: nextId })
          setRestoreNotice(missingSessionNotice())
          // The one hydrate commit that is NOT a merge. The server has declared
          // this native session absent, so there is nothing to merge into and no
          // turn can be running for a conversation that does not exist; keeping a
          // live row here would be a spinner for a conversation the server has
          // already said is not there.
          setThreads((prev) => ({ ...prev, [hydrateKey]: [] }))
          setThreadReady(true)
          return
        }
        setMissingAddress(previous => previous?.route === conversationRoute ? undefined : previous)
        if (thread.confirmedAddress) {
          setVerifiedLocalAddress({ route: conversationRoute, id: nextId })
          if (thread.kind === 'api' && thread.conversation_persisted === false) {
            const recoveredDraft = stored === nextId && Boolean(ownerAtRequest) && thread.rail_cache_scope === ownerAtRequest
            if (sessionFromUrl && recoveredDraft) {
              // The rail can include the same address as an explicit session.
              // Restore the original draft route and its IndexedDB binding.
              setSearchParams(previous => {
                if (previous.get('session') !== nextId) return previous
                const params = new URLSearchParams(previous)
                params.delete('session')
                return params
              }, { replace: true })
              return
            }
            if (!sessionFromUrl) {
              setProvisionalAddress({ route: conversationRoute, id: nextId })
            } else {
              setMissingAddress({ route: conversationRoute, id: nextId })
              setRestoreNotice(missingSessionNotice())
              setThreadReady(true)
              return
            }
          }
        }
        if (thread.rail_cache_scope) rememberVerifiedAgentConversation(seatKey, nextId, thread.rail_cache_scope)
        const loadedTurns = thread.messages.some(row =>
          row.kind !== 'prior_history' && (row.role === 'user' || row.role === 'assistant') &&
          !row.external_task && !row.fatal_config_error && row.content.trim())
        if (sessionFromUrl && !loadedTurns) {
          setRestoreNotice(thread.session_title
            ? 'No history loaded for ' + thread.session_title
            : 'No history loaded for this session.')
          // Preserve status and collapsed history without treating them as a
          // successful import of this conversation.
        } else if (switched && sessionFromUrl && thread.confirmedAddress) {
          setRestoreNotice(switchedSessionNotice(thread.session_title))
        } else if (thread.messages.length === 0) {
          setRestoreNotice(null)
          if (switched) {
            setThreads((prev) =>
              commitHydratedRows(prev, hydrateKey, [], nextId, headerFaceAgentId),
            )
          }
          setThreadReady(true)
          return
        } else {
          setRestoreNotice(restoredSessionNotice(thread.messages, restoreKindForAgent(serverAgent)))
        }
        setThreads((prev) =>
          commitHydratedRows(
            prev,
            hydrateKey,
            hydrateThreadRowsAndRegister(thread.messages, headerFaceAgentId),
            nextId,
            headerFaceAgentId,
          ),
        )
        setThreadReady(true)
      } catch (err) {
        if (cancelled) return
        noteHydrateFailure(hydrateKey, err)
      }
    })()
    return () => {
      cancelled = true
      controller.abort()
    }
  // `threadKey` is deliberately NOT a dependency. It is a pure function of the
  // URL params and of `conversationId` — and `conversationId` is the very state
  // this effect commits, so depending on it makes the effect re-enter on its own
  // output. Under `newChatPerTask` a seat with no persisted session re-mints a
  // conversation id on every pass, so the effect spun forever and the transcript
  // it was supposed to fill stayed empty: a blank screen with no error to
  // explain it. Every path that changes `conversationId` from outside also
  // changes `sessionFromUrl` (the session pickers navigate to `?session=`), and
  // that is already a dependency, so nothing is lost by leaving it out.
  }, [effectiveSeatId, selectedBlueprint, sessionFromUrl, teamFromUrl, remoteFromUrl, remoteConversationId, newChatPerTask, selectedCli, noteHydrateFailure, setConversationId, browseSeat, transcriptOwnerId, ownerRevoked, herdrRoute])

  const verifiedOwner = useSyncExternalStore(subscribeRailPreviewScope, getRailPreviewScope, () => null)
  useEffect(() => {
    if (ownerOnEntry.current || !verifiedOwner || ownerRevoked || !threadReady ||
        conversationMissing || !conversationId || conversation.route !== conversationRoute ||
        teamFromUrl || remoteFromUrl || browseSeat || newChatPerTask) return
    const seatKey = agentIdFromBlueprint(effectiveSeatId)
    if (peekConversationIdForAgent(seatKey) === conversationId) return
    const controller = new AbortController()
    // The first thread request may have finished before account verification.
    // Confirm its address separately without replacing the displayed transcript.
    void fetchAgentThread(agentIdFromBlueprint(selectedBlueprint), conversationId, {
      limit: 1,
      railOwnerId: transcriptOwnerId,
      cacheRailPreview: false,
      verifySelection: true,
      signal: controller.signal,
    }).then(thread => {
      if (!controller.signal.aborted && thread.rail_cache_scope === verifiedOwner) {
        rememberVerifiedAgentConversation(seatKey, conversationId, verifiedOwner)
      }
    }).catch(() => { /* Retry on the next verified thread load. */ })
    return () => controller.abort()
  }, [verifiedOwner, ownerRevoked, threadReady, conversationMissing, conversationId,
    conversation.route, conversationRoute, teamFromUrl, remoteFromUrl, browseSeat,
    newChatPerTask, effectiveSeatId, selectedBlueprint, transcriptOwnerId])

  // A tool badge never mints the row that hosts it. That row *is* the assistant
  // slot, and a peer reached only as a subtask (`as_tool`, the silent channel)
  // must not occupy it — so when a tool frame arrives before any assistant text,
  // the badge waits for the row that will actually speak instead of synthesising
  // an empty one stuck on `streaming: true`. It is deferred, never lost:
  // `flushPendingToolBadges` drains the queue the moment a host appears.
  const pendingToolBadgesRef = useRef<PendingToolBadges>({})
  const attachToolToThread = useCallback(
    (tool: ToolCallState) => {
      const waitAgent = tool.agentId || selectedBlueprint || threadKey
      notifyApprovalWait(waitAgent, tool.id, Boolean(tool.needsApproval))
      setThreads((prev) => {
        const current = prev[threadKey] ?? []
        const next = attachToolBadge(current, tool, threadKey, pendingToolBadgesRef.current)
        pendingToolBadgesRef.current = next.pending
        // Same array in, same object out: no row was minted, so there is nothing
        // to render and nothing to churn.
        return next.messages === current ? prev : { ...prev, [threadKey]: next.messages }
      })
    },
    [selectedBlueprint, threadKey],
  )
  /**
   * Every thread write goes through here so a queued badge lands on the assistant
   * row that same write just created. The decision stays inside the one place
   * that has the new rows; `flushPendingToolBadges` is idempotent, so a re-run of
   * the updater (React may invoke it more than once) reaches the same result.
   */
  const setThreadsHostingToolBadges = useCallback(
    (updater: SetStateAction<Record<string, ChatMessage[]>>) => {
      setThreads((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater
        const settled = flushPendingToolBadges(next, pendingToolBadgesRef.current)
        pendingToolBadgesRef.current = settled.pending
        return settled.threads
      })
    },
    [],
  )
  const sendToolDecision = useCallback((id: string, decision: 'allow' | 'always' | 'deny') => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(buildToolDecisionFrame(id, decision))
  }, [])

  const sendDetachTool = useCallback((id?: string) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(buildDetachToolFrame(id))
  }, [])

  /* Send a question's answer, and REPORT whether it was actually handed over.
   *
   * The return value is load-bearing. A `question_answer` frame that never reached
   * the socket resolves nothing server-side, so marking the card answered and
   * opening a reply slot for it would show the operator a decision they did not
   * make land anywhere — the success animation for a send that did not happen.
   * `false` means exactly "nothing was sent": no card state change, no slot, and the
   * card stays clickable so the answer can be given again once the socket is back.
   *
   * `ws.send` is wrapped because a socket can throw on a frame it has already
   * given up on (`sendText` guards `readyState` for the same reason), and a
   * throwing send is a send that did not happen.
   */
  const sendQuestionAnswer = useCallback((id: string, answer: string | null): boolean => {
    if (buildIdentityBlocksDispatch()) return false
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(answer === null ? buildQuestionCancelFrame(id) : buildQuestionAnswerFrame(id, answer))
    } catch {
      return false
    }
    return true
  }, [])

  const attachQuestionToThread = useCallback(
    (question: DecisionQuestion, blocking: boolean) => {
      setThreads((prev) => {
        const current = prev[threadKey] ?? []
        /* A question is its OWN row, and it is history.
         *
         * It used to be grafted onto "the last assistant row", whatever state that
         * row was in, which is one reported defect and one latent one at once:
         *
         *   - the server keeps ONE container per turn (consumers.py mints
         *     message-response-<uuid> and streams the whole turn into it), and an
         *     ask_user pause does not end that turn — so the row the reply was still
         *     going to arrive in IS the row the card was drawn on, and the reply
         *     animated inside the question's own bubble;
         *   - and the reused row still carried the first question's
         *     questionAnswered and whatever tool chrome that turn left behind.
         *     QuestionCard's disabled reads questionAnswered === true ||
         *     tools.some(t => t.needsApproval), and a question almost always arrives
         *     behind an approval tool, so the inherited needsApproval is what
         *     actually greys a later question's options out.
         *
         * The projection in features/chat/responseSlots owns the rules; this is
         * only the thread-write that hands the frame to it. Nothing else about a
         * question is decided here — not its host, not what seals the slot it
         * interrupted, not what a replayed frame means — so a second question, a
         * redelivered frame and a re-used id all resolve in one place rather than
         * one place each. */
        const next = attachQuestionRow(current, question, blocking, new Date().toISOString())
        if (next === current) return prev
        return { ...prev, [threadKey]: next }
      })
    },
    [threadKey],
  )

  const jumpToPrOpener = useCallback(
    (opener: PrOpenedOpener) => {
      setSearchParams(openerChatSearch(opener))
    },
    [setSearchParams],
  )

  const pinnedToBottomRef = useRef(true)


  // #856 slice 5: the WS frame dispatcher moved verbatim to
  // features/chat/useChatWsDispatcher.ts.
  const stopFanOutLeg = useCallback((legId: string) => {
    const id = String(legId || '').trim()
    const ws = wsRef.current
    if (!id || !ws || ws.readyState !== WebSocket.OPEN) return
    ws.send(buildCancelFanOutLegFrame(id))
  }, [])

  useEffect(() => {
    setFanOutLegs([])
  }, [threadKey])

  const watchRemote = useRemoteHistoryReceipt(conversationId, queueConversationId, attempt => {
    drainLockRef.current = false
    queued.restore(attempt.row)
    setThreads(prev => ({
      ...prev,
      [threadKey]: (prev[threadKey] ?? []).filter(m => m.key !== attempt.echo || !m.pending),
    }))
    disarmPendingSendWatchdog()
  })

  const handleWsEvent = useChatWsDispatcher({
    onReplyRefused: () => {
      drainLockRef.current = false
      setAwaitingAssistant(false)
      addToast({ type: 'warning', title: 'Reply not sent', message: 'The original message is unavailable.' })
    },
    activeChatAgentId,
    attachQuestionToThread,
    attachToolToThread,
    sendToolDecision,
    threadKey,
    useSuggestions,
    seatUnread,
    pinnedToBottomRef,
    setContextUsage,
    setAgentTurns,
    setFanOutLegs,
    setAuxTasks,
    setSuggestionChips,
    setThreads: setThreadsHostingToolBadges,
    setUnreadIds,
    selectedBlueprint,
    userKeyCounterRef,
    notifyCtxRef,
    disarmPendingSendWatchdog: disarmPendingSendWatchdog,
    // The conversation this socket subscribes to, so a turn bookend is recorded
    // against the conversation it is actually for instead of being resolved
    // later from "some turn of this seat".
    conversationIdRef,
  })

  // #738: stable ref so the WS effect doesn't list handleWsEvent as a dep.
  // The socket only rebuilds when connection coords change (conversationId,
  // runtimeBlueprint, teamFromUrl) — not on every inner state change.
  const handleWsEventRef = useRef(handleWsEvent)

  // #856 slice 4: chat WebSocket lifecycle (connect/reconnect/interrupt
  // handling) moved verbatim to features/chat/useChatWebSocket.ts.
  const wsControls = useChatWebSocket({
    enabled: queueRouteReady && !sessionDispatchBlocked && Boolean(conversationId),
    connectAttempt,
    conversationId,
    runtimeBlueprint,
    teamFromUrl,
    remoteFromUrl,
    threadKey,
    wsRef,
    handleWsEventRef,
    notifyCtxRef,
    setStatus,
    setAuthRejected,
    setAwaitingAssistant,
    setThreads: setThreadsHostingToolBadges,
    setConnectAttempt,
    disarmPendingSendWatchdogRef,
  })
  const { reconnect } = wsControls

  // #856 slice 18: transcript layout & read-state effects moved verbatim to
  // features/chat/useTranscriptLayout.tsx.
  const { handleTranscriptScroll, composerBusy, identityTitleRef } = useTranscriptLayout({
    messages,
    replyTarget,
    input,
    awaitingAssistant,
    selectedAgentName,
    workspaceSubtitle,
    status,
    connectAttempt,
    signInRequired,
    seatUnread,
    activeChatAgentId,
    conversationId,
    newBeforeKey,
    bottomDockRef,
    scrollBoxRef,
    listEndRef,
    composerRef,
    pinnedToBottomRef,
    composerInsetPx,
    setComposerInsetPx,
    setTranscriptHeightPx,
    setUnreadIds,
    addToast,
    dismissByKind,
    reconnect,
  })

  useEffect(() => {
    handleWsEventRef.current = handleWsEvent
  })


  useEffect(() => {
    publishChatConnection(status)
  }, [status])


  // #595: one signal for the composer's trailing controls — the Stop button
  // swaps into the microphone's slot while a turn is in flight, so the row
  // keeps a constant control count and never shifts under the pointer.


  // #856 slice D: attachment queue moved verbatim to features/chat/useComposerAttachments.
  const attachmentBinding = JSON.stringify([draftIdentity.identity?.owner ?? replyPrincipal, draftBinding])
  const addingDraftAttachments = useRef(0)
  const [attachmentSyncTick, setAttachmentSyncTick] = useState(0)
  const {
    pendingAttachments,
    composerDragOver,
    readyAttachIds,
    enqueueComposerFiles,
    handleComposerDragEnter,
    handleComposerDragOver,
    handleComposerDragLeave,
    handleComposerDrop,
    handleComposerPaste,
    removeAttachment,
    retryAttachment,
    clearPendingAttachments,
    restoreFiles,
  } = useComposerAttachments({
    addFilesEnabled: composerMenu.addFiles.enabled,
    addFilesReason: composerMenu.addFiles.reason,
    addToast,
    agentId: activeChatAgentId,
    draftScope: draftIdentity.compatibility ? undefined : attachmentBinding,
    beforeAddFiles: draftIdentity.compatibility ? undefined : async files => {
      if (!composerDraft.owned || !composerDraft.ready) return false
      // Adding replacements does not accept them for missing original files.
      if (requiresReattach) return false
      addingDraftAttachments.current += 1
      try {
        return await composerDraft.persistNewAttachments(files)
      } finally {
        // The attachment hook adds the chips in its promise continuation.
        setTimeout(() => {
          addingDraftAttachments.current -= 1
          if (!addingDraftAttachments.current) setAttachmentSyncTick(tick => tick + 1)
        }, 0)
      }
    },
  })
  const attachmentFence = useRef({ binding: attachmentBinding, files: pendingAttachments })
  useEffect(() => {
    const previous = attachmentFence.current
    if (!composerDraft.ready || draftIdentity.compatibility || addingDraftAttachments.current) return
    attachmentFence.current = { binding: attachmentBinding, files: pendingAttachments }
    const stored = composerDraft.files ?? []
    if (pendingAttachments.length === 0 && stored.length > 0 &&
      (previous.binding !== attachmentBinding || previous.files.length === 0)) {
      restoreFiles(stored)
      return
    }
    if (previous.binding !== attachmentBinding) return
    if (composerDraft.saved && !stored.length && composerDraft.attachmentCount === 0 &&
      pendingAttachments.length && previous.files === pendingAttachments) {
      clearPendingAttachments()
      return
    }
    if (previous.files === pendingAttachments) return
    const next = pendingAttachments.map(({ localId, file, uploadId }) => ({ localId, file, uploadId }))
    if (next.length !== stored.length || next.some((file, index) =>
      file.localId !== stored[index]?.localId || file.uploadId !== stored[index]?.uploadId)) {
      composerDraft.setAttachmentFiles(next)
    }
  }, [attachmentBinding, pendingAttachments, composerDraft.ready, composerDraft.files, composerDraft.attachmentCount, composerDraft.saved, attachmentSyncTick])
  const clearMissingAttachmentReferences = () => composerDraft.setAttachmentFiles([])
  const requiresReattach = composerDraft.attachmentCount > 0 && !composerDraft.files?.length
  const hasSendableDraft =
    !projectCliHopPending &&
    !pendingAttachments.some((item) => item.status === 'uploading') &&
    (input.trim().length > 0 || readyAttachIds.length > 0)

  // #856: the send path moved verbatim to features/chat/useChatSend.ts.
  const replyThreads = useReplyThreads({
    agent: teamFromUrl ? teamThreadId(teamFromUrl) : remoteFromUrl ? 'remote_harness' : selectedBlueprint || '',
    conversation: queueRouteReady && threadReady && !hydrateFailure ? conversationId : '',
    scope: JSON.stringify([draftIdentity.identity?.owner ?? replyPrincipal, threadKey]),
    recovery: draftIdentity.compatibility ? undefined : { ...draftIdentity, binding: draftBinding },
    allowInlineQuote: isApiAgent && !getActiveWebGpuSeat(),
    supported: Boolean(replyPrincipal && (selectedBlueprint === 'api_agent' || selectedBlueprint === 'chatbot') &&
      (runtimeBlueprint === 'api_agent' || runtimeBlueprint === 'chatbot') &&
      !teamFromUrl && !remoteFromUrl && !isCliAgent && !getActiveWebGpuSeat()),
    rows: messages, scroll: scrollBoxRef, target: replyTarget, dismiss: () => setReplyTarget(null),
  })
  const { request: linkedReply, blocked: replyBlocked } = replyThreads
  const manualApiChoice = isApiAgent ? apiManualChoice(searchParams, persistedDropdown.api) : ''
  const apiSeats = isApiAgent ? loadInferenceList(runtimeBlueprint || selectedBlueprint || activeChatAgentId || '') : []
  const allowedApiProfiles = apiSeats.filter(row => row.kind === 'llm').map(row => row.id)
  // A URL or remembered override cannot establish its own trusted gateway.
  const configuredProfile = allowedApiProfiles[0] || modelForCompanyRoute('', companyRouteQuery.data) ||
    llmProfilesQuery.data?.default_llm_profile || ''
  const explicitApiProfile = manualApiChoice === 'default' ? '' : manualApiChoice
  const boundApiProfile = explicitApiProfile || (apiSeats.length > 1 ? '' : configuredProfile)
  const apiChoices = isApiAgent && !llmProfilesQuery.isError && (!apiSeats.length || allowedApiProfiles.length)
    ? chatModelChoices(llmProfilesQuery.data?.profiles, configuredProfile, allowedApiProfiles) : []
  const customApiModel = isApiAgent && !isCliAgent && !remoteFromUrl && !teamFromUrl
    ? searchParams.get('custom_model') || '' : ''
  const customApiBase = isApiAgent && !isCliAgent && !remoteFromUrl && !teamFromUrl && replyPrincipal
    && boundApiProfile !== 'default' && !getActiveWebGpuSeat() && (!allowedApiProfiles.length || allowedApiProfiles.includes(boundApiProfile))
    && (boundApiProfile === configuredProfile || apiChoices.some(row => row.id === boundApiProfile) ||
      llmProfilesQuery.data?.profiles.some(row => row.id === boundApiProfile && row.connection_id === row.id && row.enabled === true && row.model_type === "chat"))
    ? boundApiProfile : ''
  const applyCustomApiModel = (slug: string) => {
    if (!customApiBase) return
    setSearchParams(previous => {
      const next = new URLSearchParams(previous)
      if (slug) {
        next.set('model', customApiBase)
        next.set('custom_model', slug)
      } else {
        next.delete('custom_model')
        next.set('model', customApiBase)
      }
      return next
    }, { replace: true })
  }
  const unavailableApiChoice = Boolean(customApiModel && (!customApiBase || searchParams.get('model') !== customApiBase) || explicitApiProfile &&
    !apiChoices.some(row => row.id === explicitApiProfile) && !(customApiModel && customApiBase))
  const apiRoute = isApiAgent ? JSON.stringify([activeChatAgentId, explicitApiProfile, configuredProfile,
    apiChoices.find(row => row.id === boundApiProfile)?.label, customApiModel, apiSeats.map(row => [row.kind, row.id])]) : undefined
  const [restoringCliSource, setRestoringCliSource] = useState(false)
  const restoreSourceProvider = async () => {
    if (!storedSwitch || !conversationId || restoringCliSource) return
    setRestoringCliSource(true)
    try {
      const restored = await restoreCliHandoffSource(selectedBlueprint || activeChatAgentId, conversationId, storedSwitch.id)
      if (conversationIdRef.current !== restored.conversation_id) return
      setThreads(previous => ({
        ...previous,
        [threadKey]: [...(previous[threadKey] ?? []), {
          key: restored.event_id, role: 'status', kind: 'provider_switch', text: restored.status, streaming: false,
          providerSwitch: { id: restored.event_id, from_cli: storedSwitch.to_cli, to_cli: restored.to_cli, state: 'completed', destination_model: restored.destination_model },
        }],
      }))
      setSearchParams(current => {
        if (current.get('session') !== conversationId) return current
        const next = new URLSearchParams(current)
        next.set('cli', restored.to_cli)
        next.set('cli_switch', restored.event_id)
        if (restored.destination_model) next.set('model', restored.destination_model)
        else next.delete('model')
        return next
      }, { replace: true })
    } catch (error) {
      addToast({ type: 'error', title: 'Could not restore provider',
        message: error instanceof Error ? error.message : 'The original native session is unavailable.' })
    } finally {
      setRestoringCliSource(false)
    }
  }
  useEffect(() => {
    if (!isCliAgent || !storedSwitch || !conversationId || providerSwitchId === storedSwitch.id || isProjectCliHopPending()) return
    if (namedAgy && checkedAgyRoute?.id !== storedSwitch.id) return
    setSearchParams(current => {
      if (current.get('session') !== conversationId || current.get('cli_switch') === storedSwitch.id) return current
      const next = new URLSearchParams(current)
      next.set('cli', storedSwitch.to_cli)
      next.set('cli_switch', storedSwitch.id)
      if (storedSwitch.destination_model) next.set('model', storedSwitch.destination_model)
      else next.delete('model')
      if (selectedBlueprint === 'cli_agent' && !next.has('cli_origin')) next.set('cli_origin', storedSwitch.from_cli)
      return next
    }, { replace: true })
  }, [conversationId, isCliAgent, isProjectCliHopPending, providerSwitchId, selectedBlueprint, setSearchParams, storedSwitch, namedAgy, checkedAgyRoute])
  const cliQueueRoute = isCliAgent && currentCli
    ? JSON.stringify([currentCli, currentCliModel, providerSwitchId]) : undefined
  const recipientHolds = useMemo(() => queued.rows.filter((row) =>
    (row.apiRoute !== undefined && row.apiRoute !== apiRoute) || unavailableApiChoice ||
    (row.cliRoute !== undefined && row.cliRoute !== cliQueueRoute) ||
    (Boolean(providerSwitchId) && row.cliRoute === undefined) ||
    holdRemoteChat || nativeBotDispatchBlocked || remoteModel.holds(row.remoteModel) ||
    (teamFromUrl ? !teamTargetReady || row.teamTarget !== memberTarget : Boolean(row.teamTarget)),
  ).map((row) => row.id), [queued.rows, teamFromUrl, teamTargetReady, memberTarget, remoteModel, holdRemoteChat, nativeBotDispatchBlocked, apiRoute, unavailableApiChoice, cliQueueRoute, providerSwitchId])
  const queuedHoldIds = useMemo(() => {
    const holds = [...editingQueueIds, ...recipientHolds]
    if (pendingQueueSend) {
      // A prioritized row can only drain for its original recipient.
      for (const row of queued.rows) {
        if (row.id !== pendingQueueSend.id) holds.push(row.id)
      }
    }
    return holds
  }, [editingQueueIds, recipientHolds, pendingQueueSend, queued.rows])
  const sendText = useChatSend({
    unavailableApiChoice,
    wsRef,
    lastUserTextRef,
    pendingAttachments,
    clearPendingAttachments,
    runtimeBlueprint,
    selectedBlueprint,
    selectedCli,
    isCliAgent,
    isApiAgent,
    currentCli,
    currentCliModel,
    verifiedCliSwitchId: providerSwitchId,
    persistedDropdown,
    companyRoute: companyRouteQuery.data,
    searchParams,
    teamFromUrl,
    memberTarget,
    teamTargetReady: queueRouteReady && teamTargetReady,
    newChatPerTask,
    messages,
    remoteFromUrl,
    remoteKind,
    remoteModel: modelPending ? null : remoteModel.snapshot?.id,
    sessionFromUrl,
    ombBots,
    addToast,
    activeChatAgentId,
    bubbleTheme,
    isRoutingPending: () => sessionDispatchBlocked || nativeResumeHeld || holdRemoteChat || nativeBotDispatchBlocked || isProjectCliHopPending(),
  })

  const [backgroundRefresh, setBackgroundRefresh] = useState(0)
  const socketTurnActive = generationIsInFlight(messages, awaitingAssistant)
  const nativeTeam = Boolean(selectedTeam && !isRemoteBackedTeam && selectedTeam.chiefOfStaffId)
  const workAgent = nativeTeam ? teamThreadId(teamFromUrl) : activeChatAgentId
  const workEnabled = Boolean(nativeTeam || (isApiAgent && activeChatAgentId) || (remoteSeat && remoteCaps?.tasks === true))
  const workMessages = queueRouteReady && threadReady && !hydrateFailure &&
    (!remoteSeat || (threadKey === remoteConversationId && conversationId === remoteConversationId)) ? messages : []
  useEffect(() => {
    // Canonical messages come from the repository, never append job output as
    // another synthetic assistant row. Wait until live socket work settles.
    if (!backgroundRefresh || socketTurnActive || !isApiAgent) return
    let cancelled = false
    void fetchAgentThread(agentIdFromBlueprint(selectedBlueprint), conversationId, { flush: true }).then((thread) => {
      if (cancelled) return
      setThreads((previous) =>
        commitHydratedRows(
          previous,
          threadKey,
          hydrateThreadRowsAndRegister(thread.messages, headerFaceAgentId),
          conversationId,
          headerFaceAgentId,
        ),
      )
      setOlderPageByThread((previous) => ({ ...previous, [threadKey]: { hasMore: thread.has_more === true, cursor: thread.cursor || '' } }))
      setSummariesByThread((previous) => ({ ...previous, [threadKey]: thread.summaries }))
      setBackgroundRefresh(0)
    }).catch((error) => {
      if (!cancelled) noteHydrateFailure(threadKey, error)
    })
    return () => { cancelled = true }
  }, [backgroundRefresh, socketTurnActive, isApiAgent, selectedBlueprint, conversationId, threadKey, noteHydrateFailure])
  // Background runs (durable chat jobs). The panel asks the SERVER to own one
  // turn of THIS conversation, through the same payload preparation, routing and
  // permission owner the live Send uses. It sits beside Send and never replaces
  // it: Send still streams over the socket and still ends with that socket.
  //
  // What this view decides locally is only whether it owns a canonical
  // conversation a job could attach to. Which seats a deployment can actually
  // run headlessly is NOT a table here: the server's own refusal is what the
  // operator is shown, because the client cannot know it. The previous mount was
  // removed for calling an opt-in a standing property ("Keep working when I
  // leave"); the disclosure now names the action instead, so the bar states what
  // pressing it does rather than a promise the chat does not make.
  const backgroundSubmitted = useRef<{ agentId: string | null; replyTarget: ReplyTarget | null } | null>(null)
  const backgroundAgentRef = useRef(activeChatAgentId)
  backgroundAgentRef.current = activeChatAgentId
  const backgroundReplyRef = useRef(replyTarget)
  backgroundReplyRef.current = replyTarget
  const backgroundBlueprint = (runtimeBlueprint || selectedBlueprint || '').trim()
  // What the *harness* declares, read through the one capability owner. A CLI
  // seat now declares background work (the durable turn reuses the CLI
  // blueprint's own path); a remote or team seat declares it off with the reason
  // the service published. Offering the control anyway and explaining the
  // refusal afterwards would teach the operator the seat works in the background
  // when it does not, so the declaration is consulted before the control is.
  const backgroundDeclared = seatOffersBackground({ declared: declaredCapabilities })
  const backgroundProvisional = isApiAgent && provisionalAddress?.route === conversationRoute &&
    provisionalAddress.id === conversationId
  const hasForegroundContent = messages.some(message => message.role === 'user' && !message.sendFailed)
  useEffect(() => {
    if (!backgroundProvisional || socketTurnActive || !hasForegroundContent) return
    const controller = new AbortController()
    void fetchAgentThread(agentIdFromBlueprint(selectedBlueprint), conversationId, {
      signal: controller.signal, verifySelection: true,
    }).then(thread => {
      if (!controller.signal.aborted && thread.conversation_persisted) markConversationCommitted(conversationId)
    }).catch(() => { /* Preserve provisional state until confirmed. */ })
    return () => controller.abort()
  }, [backgroundProvisional, socketTurnActive, hasForegroundContent, selectedBlueprint, conversationId, markConversationCommitted])
  const backgroundNeedsSignIn = backgroundProvisional && durableDraftSeat &&
    !draftIdentity.checking && !draftIdentity.identity
  const backgroundUnavailableReason = nativeResumeNotice || (sessionDispatchBlocked ? 'Choose an available conversation before starting work.' : replyThreads.active
    ? 'Use Send reply in the focused thread.'
    : backgroundNeedsSignIn
      ? 'Sign in to run this draft in the background.'
    : backgroundProvisional && !durableDraftSeat
      ? 'Send the first message in chat before starting background work on this seat.'
    : requiresReattach
      ? 'Reattach the draft files or remove their references before starting background work.'
    : teamFromUrl
    ? 'This is a team thread. Start background work from a member seat’s own chat, where the conversation belongs to that seat.'
    : remoteFromUrl
      ? 'This is a remote session. Start background work from the seat’s own chat; this view holds no local conversation for it.'
      : !backgroundDeclared.enabled
        ? backgroundDeclared.reason || 'Background work is not available for this seat kind.'
        : !conversationId
          ? 'This chat has no conversation yet, so there is nothing for the server to run.'
          : !backgroundBlueprint
            ? 'No seat is selected to run this.'
            : pendingAttachments.length > 0
              ? 'Attachments cannot run in the background: the background API takes text and routing, not attachment ids. Send them with the normal Send button.'
              : '')
  // Two turns in one conversation would interleave their rows, and the server
  // only serializes jobs against jobs. Wait for the live turn instead of racing
  // it, and say that is what is happening.
  const backgroundBusyReason = buildIdentity.blockDispatch
    ? (buildIdentity.remediation || 'This tab does not match the running build.')
    : socketTurnActive
      ? 'A live turn is streaming in this chat. Background work starts once it settles.'
      : ''
  const prepareBackgroundJob = useCallback((): ChatJobInput | null => {
    if (buildIdentityBlocksDispatch()) {
      addToast({
        type: 'info',
        title: 'Draft kept',
        message: buildIdentityRemediation() || 'This tab does not match the running build.',
      })
      return null
    }
    if (backgroundUnavailableReason) return null
    const text = replyTarget && !linkedReply ? buildOutboundReplyText(replyTarget, input) : input
    if (!text.trim()) return null
    // `prepare` runs the socket's own frame builder in capture mode: same seat,
    // same routing params, same reply-quoted text -- with nothing sent, no
    // attachment acknowledgement, no socket turn recorded and no inference seat
    // advanced. That is why the payload cannot drift from live Send.
    if (replyBlocked) return null
    const frame = sendText.prepare(text, linkedReply)
    if (!frame?.blueprint) return null
    const params = { ...frame.params }
    if (backgroundProvisional) {
      // Job admission creates the exact conversation for a fresh API draft.
      delete params.new_session
      const supported = draftIdentity.identity?.socket_seats?.includes(selectedBlueprint)
      if (!supported || frame.blueprint !== selectedBlueprint ||
          ['team', 'remote', 'name', 'cli', 'cli_remote', 'session', 'session_id',
           'previous_response_id', 'resume', 'inference_seats', 'inference_index', 'scale_out'].some(key => Boolean(params[key])) ||
          loadInferenceList(selectedBlueprint).some(row => row.kind !== 'llm')) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Send the first message in chat before starting background work on this route.' })
        return null
      }
    }
    backgroundSubmitted.current = { agentId: activeChatAgentId, replyTarget }
    return {
      conversation_id: conversationId,
      // The seat ids here are the same id the socket frame names. The server
      // resolves `model` through its blueprint catalog and checks the
      // conversation belongs to that seat, so a mismatch is refused server-side
      // rather than quietly run against another seat.
      agent_id: frame.blueprint,
      model: frame.blueprint,
      input: frame.message,
      params,
    }
  }, [addToast, backgroundUnavailableReason, replyTarget, input, sendText, conversationId, activeChatAgentId, linkedReply, replyBlocked,
    backgroundProvisional, draftIdentity.identity, selectedBlueprint])
  const acceptBackgroundDraft = useCallback((_draft: string) => {
    const sent = backgroundSubmitted.current
    if (!sent) return
    // The panel owns the conversation and draft-TEXT checks — it compares the draft
    // it captured with the one now on screen before it calls this at all, and
    // duplicating that here would be a second answer to the same question.
    //
    // Two things it cannot see are the page's own:
    //
    // The SEAT. `setInput` writes the ACTIVE agent's slot, and `?session=` lets
    // one conversation span two seats, so two seats can hold identical text at
    // once: a text comparison passes and the release erases whichever seat the
    // operator moved to while the receipt was in flight.
    if (backgroundAgentRef.current !== sent.agentId) return
    // The REPLY TARGET. It was folded into the sent text, so it is part of what
    // was accepted — but it can change without the draft changing at all, and a
    // target picked while the receipt was in flight is not what this submission
    // quoted.
    if (backgroundReplyRef.current !== sent.replyTarget) return
    backgroundSubmitted.current = null
    sendText.acknowledgePrepared()
    if (draftIdentity.compatibility) {
      setLegacyInput('')
      setReplyTarget(null)
    }
  }, [sendText, draftIdentity.compatibility, setLegacyInput])
  // A finished job writes its answer into canonical history server-side, so the
  // transcript owner -- not this panel -- is what shows it. Nudging that owner
  // keeps the answer out of a second, invented row.
  const markBackgroundTerminal = useCallback(() => {
    setBackgroundRefresh((count) => count + 1)
  }, [])

  const enqueueComposerSend = useCallback((text: string, reply: ReplyRequest | undefined) => {
    if (nativeResumeHeld || isProjectCliHopPending()) return false
    const queuedText = composeOutboundDisplayText(text, pendingAttachments)
    if (!queuedText) return false
    const uploads = pendingAttachments.flatMap((attachment) =>
      attachment.uploadId ? [{ id: attachment.uploadId, name: attachment.name }] : [],
    )
    if (nativeBotDispatchBlocked) return false
    if (modelPending || unavailableApiChoice) {
      addToast({ type: 'info', title: 'Draft kept', message: 'Select a session and an available model before queueing.' })
      return false
    }
    if (!queueRouteReady || (teamFromUrl && !teamTargetReady)) {
      addToast({ type: 'info', title: 'Draft kept', message: 'Select a valid recipient before queueing.' })
      return false
    }
    queued.enqueue(queuedText, uploads, teamFromUrl ? memberTarget : undefined, remoteModel.snapshot, reply, apiRoute, cliQueueRoute)
    for (const attachment of pendingAttachments) {
      if (attachment.uploadId) removeAttachment(attachment.localId)
    }
    return true
  }, [addToast, memberTarget, pendingAttachments, queueRouteReady, queued, removeAttachment, teamFromUrl, teamTargetReady, remoteModel, modelPending, nativeBotDispatchBlocked, nativeResumeHeld, apiRoute, unavailableApiChoice, cliQueueRoute, isProjectCliHopPending])

  const submitUserText = useCallback(
    (text: string, resendKey?: string, retry?: ChatMessage | null,
      composer?: { id?: string; owner?: string; authored?: boolean; onWire?: () => void }): boolean => {
      if (buildIdentityBlocksDispatch()) {
        addToast({
          type: 'info',
          title: 'Draft kept',
          message: buildIdentityRemediation() || 'This tab does not match the running build.',
        })
        return false
      }
      if (nativeResumeHeld || nativeBotDispatchBlocked || isProjectCliHopPending() || replyThreads.active) return false
      if (teamFromUrl && (!queueRouteReady || !teamTargetReady)) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Select a current team recipient before sending.' })
        return false
      }
      if (replyBlocked && !resendKey && retry === undefined) {
        addToast({ type: 'info', title: 'Draft kept', message: replyThreads.notice })
        return false
      }
      const prior = resendKey ? messages.find(m => m.key === resendKey) : retry
      if (resendKey && (!prior?.sendFailed || prior.protectedComposerSend)) return false
      // An ambiguous transport failure keeps the original envelope. A retry
      // moves it to explicit review, never to the currently selected member.
      if (prior?.pendingEnvelope) {
        queued.restore({ ...prior.pendingEnvelope, manualOnly: true })
        setThreads(prev => ({ ...prev, [threadKey]: (prev[threadKey] ?? []).filter(m => m.key !== prior.key) }))
        return true
      }
      if (retry !== undefined && pendingAttachments.length) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Finish the current upload or remove it before retrying.' })
        return false
      }
      const old = prior?.replyLink
      if (old?.parent && teamFromUrl) {
        addToast({ type: 'info', title: 'Select a recipient', message: 'Use Reply in the original thread to choose the team member.' })
        return false
      }
      const request: ReplyRequest | undefined = old?.parent
        ? { parent: old.parent, conversation: conversationId, retry: old.id }
        : resendKey || retry !== undefined ? undefined : linkedReply
      if (modelPending) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Select a session and an available model before sending.' })
        return false
      }
      const trimmed = trimOutboundChatText(text)
      const readyAttach = readyAttachmentIds(pendingAttachments)
      if (!trimmed && readyAttach.length === 0) return false
      // REQ-845 / #167: never drop a typed message on a closed/connecting socket. Keep
      // it in the per-conversation queue; the drain effect sends it on reopen.
      // (#1149: queued rows stay in the queue pane — no echo here; the echo
      // happens when the row actually drains through this function.)
      if (status !== 'open') {
        if (composer) return false
        if (enqueueComposerSend(trimmed, request)) {
          // #1168: a resend attempted while the socket is down hands the text
          // to the queue — drop the failed row so it does not linger.
          if (resendKey) {
            setThreads((prev) => ({
              ...prev,
              [threadKey]: (prev[threadKey] ?? []).filter((m) => m.key !== resendKey),
            }))
          } else {
            addToast({
              type: 'info',
              title: 'Queued',
              message: 'Chat is reconnecting — your message will send when the socket is back.',
            })
          }
          return true
        }
        return false
      }
      // REQ-171A-3 / #603: queue before assistant_start, not only while
      // streaming. REQ-90 / #447 owns the pane chrome; this only closes
      // the pre-start double-{message} race.
      // #561: mid-generation queueing is a non-API affordance — a CLI/remote
      // turn is serial and a typed message must survive it. A proven API seat
      // takes a concurrent message instead, so only the transport queue above
      // (the closed-socket branch, kept for every kind) applies to it. Teams
      // and remotes keep queueing: their members run serially.
      //
      // "API" must be *proven*, not defaulted: classifyAgentKind falls back to
      // 'api' for any unknown id, and treating a stale-catalog CLI seat as
      // concurrent would corrupt its serial session. Proven = the id itself
      // (api_agent / api / api:*) or the server-declared blueprint kind. A
      // false queue merely waits for the drain; a false concurrent send cannot
      // be undone.
      if (generationIsInFlight(messages, awaitingAssistant)) {
        const apiSeatProven =
          isApiBlueprintId(selectedBlueprint) ||
          (selectedAgent as { kind?: string } | undefined)?.kind === 'api'
        // ADR-017 PR-5: a member-targeted team send serialises on the
        // MEMBER server-side (team#member lock) — it must not queue behind
        // the whole team. All-members composes, and a comma-separated
        // subset (one shared transcript), keep the team-wide queue.
        const memberDirectSend =
          Boolean(teamFromUrl) && singleAddressedMember(memberTarget) !== ''
        if (!apiSeatProven && !memberDirectSend) {
          if (composer?.id) {
            addToast({ type: 'info', title: 'Draft kept', message: 'Wait for the current reply or stop it before sending.' })
            return false
          }
          const accepted = enqueueComposerSend(trimmed, request)
          if (accepted && resendKey) setThreads(prev => ({
            ...prev, [threadKey]: (prev[threadKey] ?? []).filter(m => m.key !== resendKey),
          }))
          return accepted
        }
      }
      // #1149: optimistic echo — the user's own words render immediately on
      // the real-send path, marked pending; the server's user_echo upgrades
      // the row instead of duplicating it (see useChatWsDispatcher).
      // #1168: resend reuses the ORIGINAL echo row (same key) instead of
      // appending a duplicate — the failed row flips back to pending.
      const echoText = composeOutboundDisplayText(trimmed, pendingAttachments)
      const envelope = request ? {
        id: newQueuedSendId(), text: echoText, createdAt: Date.now(), replyTo: request,
        teamTarget: teamFromUrl ? memberTarget : undefined, remoteModel: remoteModel.snapshot, apiRoute,
        attachments: pendingAttachments.flatMap(a => a.uploadId ? [{ id: a.uploadId, name: a.name }] : []),
      } : undefined
      let echoKey: string | null = resendKey ?? null
      if (echoText && !echoKey) {
        optimisticEchoCounterRef.current += 1
        echoKey = `user-pending-${optimisticEchoCounterRef.current}-${Date.now()}`
        setThreads((prev) => ({
          ...prev,
          [threadKey]: [
            ...(prev[threadKey] ?? []),
            {
              key: echoKey as string,
              role: 'user' as const,
              text: echoText,
              ...(composer ? { protectedComposerSend: true } : envelope ? { pendingEnvelope: envelope } : {}),
              streaming: false,
              pending: true,
              ts: new Date().toISOString(),
            },
          ],
        }))
      } else if (echoKey) {
        setThreads((prev) => ({
          ...prev,
          [threadKey]: restorePendingSend(prev[threadKey] ?? [], echoKey as string),
        }))
      }
      setAwaitingAssistant(true)
      let sent = false
      try {
        const attemptId = composer?.id ?? envelope?.id ?? ((remoteModel.snapshot || cliQueueRoute) && echoKey ? newQueuedSendId() : undefined)
        sent = Boolean(sendText(trimmed, undefined, undefined, undefined, attemptId,
          request ? { ...request, submission: echoKey || '' } : undefined,
          composer ? { owner: composer.owner, conversation: conversationId, authored: composer.authored, onWire: composer.onWire } : undefined))
        if (sent && attemptId && echoKey && !composer?.id) {
          watchRemote({
            id: attemptId, queue: queueConversationId, echo: echoKey,
            row: envelope ?? {
              id: attemptId, text: echoText, createdAt: Date.now(), remoteModel: remoteModel.snapshot, apiRoute, cliRoute: cliQueueRoute,
              attachments: pendingAttachments.flatMap(a => a.uploadId ? [{ id: a.uploadId, name: a.name }] : []),
            },
          })
        }
      } catch {
        sent = false
      }
      if (!sent) {
        setAwaitingAssistant(false)
        // No slot was opened, so there is nothing to unwind: a spinner for a turn
        // that is not happening is worse than no spinner, and it is exactly the
        // state the pending-echo failure path exists to avoid.
        if (echoKey) {
          const refused = sendText.takeSendRefusal()
          setThreads((prev) => ({
            ...prev,
            [threadKey]: (prev[threadKey] ?? []).map((m) =>
              m.key === echoKey
                ? { ...m, sendFailed: true, sendFailure: refused ? 'refused' as const : 'dropped' as const }
                : m,
            ),
          }))
        } else {
          sendText.takeSendRefusal()
        }
        return false
      }
      /* The turn is going out, so open its response slot.
       *
       * After `sendText`, not before, so a refused send cannot leave one behind —
       * and still in the same React commit as the echo above, because everything
       * between here and the end of this function is synchronous. The operator sees
       * the echo and the slot appear together.
       *
       * The window this closes is the one between pressing Send and the server's
       * first frame: there `awaitingAssistant` was the only record of the send, and
       * the #229 reset clears it on navigation, so leaving immediately came back to
       * a seat that looked idle. The slot is what survives instead — it is a live
       * row, so `generationIsInFlight` and `liveThreadMerge` both see it on the rule
       * they already use for any live row (this thread's own bucket AND a running
       * turn in `lib/agentTurns`), and `assistant_start` ADOPTS it rather than
       * appending a second row. It holds no text, so nothing is fabricated: it is
       * the empty assistant bubble the server itself sends one frame later.
       */
      openSlotCounterRef.current += 1
      const slotKey = openSlotKey(openSlotCounterRef.current, Date.now())
      setThreads((prev) => ({
        ...prev,
        [threadKey]: [
          ...(prev[threadKey] ?? []),
          {
            key: slotKey,
            ...(request && echoKey ? { replySubmission: echoKey } : {}),
            role: 'assistant' as const,
            text: '',
            streaming: true,
            ts: new Date().toISOString(),
          },
        ],
      }))
      // #1168: arm the grace watchdog — if no server bookend arrives within
      // PENDING_SEND_GRACE_MS, still-pending echoes are declared lost.
      if (pendingSendTimerRef.current) clearTimeout(pendingSendTimerRef.current)
      pendingSendTimerRef.current = setTimeout(() => {
        pendingSendTimerRef.current = null
        setThreads((prev) => ({
          ...prev,
          [threadKey]: failStalePendingSends(
            // The slot too. This timer only fires when NO server confirmation
            // arrived — it is cleared by the first `user_echo` or turn bookend, and
            // `assistant_start` adopts the slot — so by here the slot is still the
            // unbound one, waiting for a container that is never coming.
            (prev[threadKey] ?? []).filter((m) => m.key !== slotKey),
          ),
        }))
        // The turn never started server-side — release the composer instead
        // of leaving the seat locked on a send that was lost.
        setAwaitingAssistant(false)
      }, PENDING_SEND_GRACE_MS)
      return true
    },
    [
      addToast,
      awaitingAssistant,
      enqueueComposerSend,
      linkedReply, replyBlocked, replyThreads.active, replyThreads.notice, conversationId,
      queueConversationId,
      queueRouteReady,
      teamTargetReady,
      watchRemote,
      remoteModel.snapshot,
      modelPending,
      nativeBotDispatchBlocked,
      nativeResumeHeld,
      isProjectCliHopPending,
      cliQueueRoute,
      memberTarget,
      messages,
      pendingAttachments,
      queued,
      selectedAgent,
      selectedBlueprint,
      sendText,
      status,
      teamFromUrl,
      threadKey,
    ],
  )

  const dispatchBinding = JSON.stringify([attachmentBinding, linkedReply, pendingAttachments.map(item => item.uploadId ?? item.name)])
  const dispatchContext = useRef({ binding: dispatchBinding, status, submitUserText })
  dispatchContext.current = { binding: dispatchBinding, status, submitUserText }
  const suggestionDispatch = useRef('')
  const [liveAttempt, setLiveAttempt] = useState<{ binding: string; id: string }>()
  const [recoveryError, setRecoveryError] = useState('')
  const [reloading, setReloading] = useState(false)
  useEffect(() => {
    if (!liveAttempt) return
    if (status !== 'open' || buildIdentity.blockDispatch || liveAttempt.binding !== attachmentBinding) {
      setLiveAttempt(undefined)
      return
    }
    const expire = window.setTimeout(() => setLiveAttempt(undefined), 15_000)
    const listener = onSpaFrame((event, owner) => {
      if (owner === conversationId && event.kind === 'remote_history_refused' &&
          event.submission === liveAttempt.id) setLiveAttempt(undefined)
    })
    return () => {
      window.clearTimeout(expire)
      listener.release()
    }
  }, [status, buildIdentity.blockDispatch, liveAttempt, attachmentBinding, conversationId])
  const liveAttemptId = status === 'open' && !buildIdentity.blockDispatch && liveAttempt?.binding === attachmentBinding
    ? liveAttempt.id : undefined
  const deliveryUnknown = composerDraft.unconfirmed || composerDraft.pendingIds.some(id => id !== liveAttemptId)
  const deliveryInFlight = !!liveAttemptId && composerDraft.pendingIds.includes(liveAttemptId)
  const reloadChat = () => {
    if (reloading) return
    setRecoveryError('')
    setReloading(true)
    void (async () => {
      const saved = composerDraft.owned
        ? await composerDraft.flushForReload(pendingAttachments)
        : !input && !pendingAttachments.length
      if (saved) {
        const owner = getRailPreviewScope()
        if (owner && !sessionFromUrl && newChatPerTask && conversationId) {
          sessionStorage.setItem('oswarm.reloadChat.' + owner, JSON.stringify({ route: conversationRoute, id: conversationId }))
        }
        window.location.reload()
      } else setRecoveryError('Reload paused. Keep this tab open while the browser saves your draft and files.')
    })().catch(() => setRecoveryError('Reload paused. The browser could not verify that your draft was saved.'))
      .finally(() => setReloading(false))
  }
  const submitComposer = (text: string, suggestion = false) => {
    if (nativeResumeHeld) return
    if (suggestion && suggestionDispatch.current === attachmentBinding) return
    if (suggestion) suggestionDispatch.current = attachmentBinding
    composerDraft.beginSend()
    void (async () => {
      if (suggestion && (linkedReply || pendingAttachments.length || requiresReattach)) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Send your current reply or files before using a suggestion.' })
        return
      }
      const staged = suggestion ? await composerDraft.stageSuggestion(text) : undefined
      if (requiresReattach) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Reattach the files or remove their references before sending.' })
        return
      }
      const socket = wsRef.current
      if (status !== 'open' || !composerDraft.ready || composerDraft.failure || buildIdentityBlocksDispatch()) {
        addToast({ type: 'info', title: 'Draft kept', message: 'Wait for the connection and local draft storage before sending.' })
        return
      }
      const outgoing = linkedReply && !suggestion ? input : text
      const frame = sendText.prepare(outgoing, linkedReply)
      if (!frame) return
      const params = frame.params ?? {}
      const protectedRoute = composerDraft.owned && (!pendingAttachments.length ||
        (!linkedReply && draftIdentity.identity?.socket_attachment_receipts &&
          pendingAttachments.every(file => file.status === 'ready' && file.uploadId))) &&
        (draftIdentity.identity?.socket_seats ?? ['api_agent', 'chatbot']).includes(selectedBlueprint) &&
        frame.blueprint === selectedBlueprint &&
        !['team', 'remote', 'name', 'cli', 'cli_remote', 'new_session', 'session', 'session_id',
          'previous_response_id', 'resume', 'inference_seats', 'inference_index', 'scale_out'].some(key => Boolean(params[key])) &&
        loadInferenceList(selectedBlueprint).every(row => row.kind === 'llm')
      let attempt
      try {
        attempt = await composerDraft.reserve(JSON.stringify(frame), undefined, !protectedRoute, staged)
      } catch (cause) {
        addToast({ type: 'info', title: 'Draft kept', message: cause instanceof Error ? cause.message : 'Local save failed.' })
        return
      }
      const current = dispatchContext.current
      if (current.binding !== dispatchBinding || wsRef.current !== socket || current.status !== 'open' || buildIdentityBlocksDispatch() ||
          JSON.stringify(sendText.prepare(outgoing, linkedReply)) !== JSON.stringify(frame)) {
        await attempt.cancel()
        return
      }
      if (!protectedRoute) {
        if (!current.submitUserText(outgoing, undefined, undefined, {})) await attempt.cancel()
        return
      }
      // The same render owns the immutable envelope. A later route or reply
      // selection must never be substituted by a new callback.
      // An ambiguous thrown transport error retains the pending reservation.
      let onWire = false
      try {
        current.submitUserText(outgoing, undefined, undefined, { ...attempt, authored: !suggestion, onWire: () => {
          onWire = true
          setLiveAttempt({ binding: attachmentBinding, id: attempt.id })
        } })
      } finally {
        if (!onWire) await attempt.cancel()
      }
    })().catch(cause => addToast({ type: 'info', title: 'Draft kept',
      message: cause instanceof Error ? cause.message : 'The send could not be confirmed.' }))
      .finally(() => {
        if (suggestion && suggestionDispatch.current === attachmentBinding) suggestionDispatch.current = ''
      })
  }

  // #1168: resend a lost send — the SAME echo row flips back to pending and
  // the text is pushed through the normal gate again (no duplicate row).
  const resendUserText = useCallback(
    (key: string, text: string) => {
      submitUserText(text, key)
    },
    [submitUserText],
  )

  const runningQueueTurns = useMemo(
    () => Object.values(queueTurns).filter(
      (turn) => turn.state === 'running' && turn.conversationId === conversationId,
    ),
    [queueTurns, conversationId],
  )

  // #856 slice 20: slash catalog & streaming-lifecycle wiring moved
  // verbatim to features/chat/useSlashLifecycle.ts.
  const lastNativeTurn = isCliAgent && (currentCli === 'agy' || currentCli === 'pi')
    ? [...messages].reverse().find((row) => row.role === 'user' || row.role === 'assistant' || row.kind === 'transport_error')
    : undefined
  const holdFailedNativeQueue = lastNativeTurn?.kind === 'transport_error' && lastNativeTurn.responseError === true
  const holdQueuedForManualRetry = queued.holdForManualRetry
  useEffect(() => {
    if (holdFailedNativeQueue) holdQueuedForManualRetry()
  }, [holdFailedNativeQueue, queueConversationId, holdQueuedForManualRetry])

  const {
    isSlashOpen,
    slashQuery,
    filteredSlashItems,
    handleInputChange,
    speechSettings,
    streamingMessage,
    isWorking,
    seatToolCalls,
    generationContexts,
    chipsDisabled,
    demoMode,
    demoChips,
    supportJourneyChips,
    showSupportJourneyChips,
    showDemoChips,
    showSuggestionChips,
    chooseSuggestion,
    gettingStartedFlow,
    gettingStartedChips,
    showGettingStartedFlow,
    handleSend,
    retryRefused,
  } = useSlashLifecycle({
    hasSendableDraft: !herdrRoute && !nativeResumeHeld && !nativeBotDispatchBlocked && hasSendableDraft,
    isRoutingPending: () => sessionDispatchBlocked || nativeResumeHeld || holdRemoteChat || nativeBotDispatchBlocked || isProjectCliHopPending(),
    replyTarget,
    setReplyTarget,
    setSkillCatalog,
    setDynamicSkills,
    isCliAgent,
    // #1230: the `/compact` slash action follows the same API-only gate as the
    // `+` menu item, so a CLI/remote seat never lists a compact at all.
    compactAvailable: isApiAgent,
    currentCli,
    selectedCli,
    cliQueryData: cliQuery.data,
    dynamicSkills,
    recentSlashIds,
    input,
    slashDismissed,
    composerWrapRef,
    setInput,
    setSlashSelectedIndex,
    setSlashDismissed,
    voiceBind,
    speechQueryData: speechQuery.data,
    plusOpen,
    plusRef,
    setPlusOpen,
    messages,
    awaitingAssistant,
    conversationId,
    selectedAgentName,
    status,
    activeChatAgentId,
    threadKey,
    threadReady,
    teamFromUrl,
    selectedBlueprint,
    useSuggestions,
    supportSelected,
    suggestionChips,
    setSuggestionChips,
    isRemoteAgent,
    isRemoteBackedTeam,
    queued,
    queuedHoldIds,
    queueRouteReady,
    queueTurnInFlight: runningQueueTurns.length > 0,
    pauseAutomaticQueue: holdFailedNativeQueue,
    preferredQueuedRow: pendingQueueSend,
    drainLockRef,
    streamSeenRef,
    dispatchBlocked: buildIdentityBlocksDispatch,
    dispatchGeneration: `${buildIdentity.status}:${buildIdentity.reason}`,
    notifyDispatchBlocked: () => {
      addToast({
        type: 'info',
        title: 'Draft kept',
        message: buildIdentityRemediation() || 'This tab does not match the running build.',
      })
    },
    sendQueued: (row) => {
      if (Object.values(getTurnSnapshot()).some((turn) =>
        turn.state === 'running' && turn.conversationId === conversationId)) return false
      if (sessionDispatchBlocked || nativeResumeHeld || buildIdentityBlocksDispatch() || (row.apiRoute !== undefined && row.apiRoute !== apiRoute)
          || (row.cliRoute !== undefined && row.cliRoute !== cliQueueRoute)
          || (providerSwitchId && !row.cliRoute)) return false
      const id = row.remoteModel || row.replyTo || row.cliRoute ? newQueuedSendId() : undefined
      const sent = sendText.sendQueued(row, id)
      if (sent && id) {
        watchRemote({ id, queue: queueConversationId, echo: 'user-pending-drain-' + row.id, row })
      }
      return sent
    },
    setAwaitingAssistant,
    setThreads,
    conversationIdRef,
    submitComposer: draftIdentity.compatibility ? undefined : submitComposer,
    submitUserText,
  })

  const chooseGeneratedSuggestion = useCallback((prompt: string) => {
    if (input.length > 0 || hasSendableDraft) {
      addToast({
        type: 'info',
        title: 'Draft kept',
        message: 'Clear the composer to use this suggestion.',
      })
    } else {
      setSuggestionDraft({ seat: activeChatAgentId, conversation: conversationId, text: prompt })
      setInput((current) => current.length ? current : prompt)
    }
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [activeChatAgentId, addToast, conversationId, hasSendableDraft, input, setInput])
  const latestChatRow = messages[latestConversationRowIndex(messages)]
  const activeFollowup = !demoMode && !isWorking && latestChatRow?.role === 'assistant' &&
    !latestChatRow.streaming ? latestChatRow.followupSuggestions : undefined
  const followupSuggestionReplyKey = activeFollowup ? latestChatRow?.key : undefined

  const showCliSessionRecovery =
    threadReady && !awaitingAssistant && lastTurnNeedsRecovery(messages)
  // #499: the banner's primary action opens Settings on the section that can
  // actually resolve the failure — session actions stay as secondary options.
  const cliRecoveryConfigTarget = showCliSessionRecovery
    ? lastRecoveryTarget(messages)
    : undefined

  // #856 slice 16: CLI session ops, interrupt, chips, edit-save moved
  // verbatim to features/chat/useChatTurnOps.ts.
  const {
    startFreshCliSession,
    retryCliSession,
    clearCliSessionHistory,
    interruptRunningTurn,
    saveEditedMessage,
    toggleMessageReaction,
  } = useChatTurnOps({

    selectedBlueprint,
    setSearchParams,
    messages,
    submitUserText,
    conversationId,
    threadKey,
    threads,
    setThreads,
    wsRef,
    lastUserTextRef,
    conversationIdRef,
    messagesEditable,
    setAwaitingAssistant,
    setEditingKey,
    addToast,
  })

  // ADR-017 PR-2: the row stop resolves the agent's live turn from the
  // bookend registry, so the cancel frame names the exact turn_id. Bare
  // (no live turn known) keeps #1096's agent-scoped shape.
  const stopActiveAgentTurn = useCallback(() => {
    const live = activeTurnFor(agentTurns, activeChatAgentId || '')
    if (live) {
      interruptRunningTurn(live.agentId, live.turnId)
    } else {
      interruptRunningTurn(activeChatAgentId || undefined)
    }
  }, [agentTurns, activeChatAgentId, interruptRunningTurn])

  useEffect(() => {
    if (ownerRevoked) setPriorityQueue({})
  }, [ownerRevoked])

  useEffect(() => {
    if (!queueRouteReady || !reservedQueueRow || pendingQueueSend && !holdFailedNativeQueue) return
    setPriorityQueue((previous) => {
      if (previous[reservationKey] !== reservedQueueRow) return previous
      const next = { ...previous }
      delete next[reservationKey]
      return next
    })
  }, [queueRouteReady, reservedQueueRow, pendingQueueSend, reservationKey, holdFailedNativeQueue])

  const requestQueuedSend = (id: string) => {
    const row = queued.rows.find((item) => item.id === id)
    const socket = wsRef.current
    if (!queueRouteReady || sessionDispatchBlocked || nativeResumeHeld || !row?.text.trim() ||
      queuedHoldIds.includes(id) || isProjectCliHopPending() || pendingQueueSend) return
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      addToast({
        type: 'info',
        title: 'Message kept queued',
        message: 'Reconnect to send this message.',
      })
      return
    }
    if (holdFailedNativeQueue) {
      if (row.manualOnly) retryRefused(row)
      return
    }
    setPriorityQueue((previous) => {
      if (previous[reservationKey] && previous[reservationKey] !== reservedQueueRow) return previous
      return { ...previous, [reservationKey]: row }
    })
  }
  const queueWaitingLabel = isApiAgent &&
    foregroundToolsForConversation(queueTurns, activeChatAgentId, conversationId).length > 0
    ? 'Waiting for tool' : 'Waiting for turn'

  // #856 slice 15: compact/summary turn commands moved verbatim to
  // features/chat/useChatCompact.ts.
  const {
    handleCompact,
    applyStartFromHere,
    handleContextToHere,
  } = useChatCompact({
    messages,
    conversationId,
    selectedBlueprint,
    teamFromUrl,
    threadKey,
    cullTriggerPct,
    contextStrategy,
    contextMaxRef,
    setSummariesByThread,
    setContextMeta,
    setContextUsage,
    setStartFromHereWarning,
    setPlusOpen,
    setContextMenu,
    addToast,
  })

  // #856: composer command/session wiring moved verbatim to
  // features/chat/useComposerCommands.ts.
  const slashHook = useComposerCommands({
    isCliAgent,
    currentCli,
    selectedBlueprint,
    addToast,
    handleCompact,
    setInput,
    setSlashDismissed,
    setRecentSlashIds,
    composerRef,
    setSearchParams,
  })
  // #856: slash-command picking moved verbatim to features/chat/useComposerCommands.ts.
  const handleSelectSlashItem = slashHook.handleSelectSlashItem

  const tokenCount = estimateTokensInContext(contextTextsForMeter(messages, summaries))

  // #1700 (3): the first-run tip, from the one host fact the server owns and
  // nothing else reads (`GET /v1/support/context/`). `firstVanillaTip` fails
  // open on a missing payload, so a failed read produces no tip rather than a
  // guess, and it stands down while the #1703 host-CLI tip owns the slot.
  //
  // Deliberately NOT gated on the seat in the URL. ChatPage writes
  // `?blueprint=support` as its default a moment after mount, so a
  // "did the operator ask for a seat?" check reads that default and the tip
  // never fires on a greenfield install — which is the one case it exists for.
  // A remote manages its own provider and has its own status UI.
  const vanillaTip = remoteFromUrl ? null : firstVanillaTip({
    supportContext: supportContextQuery.data ?? null,
    cliAgents: cliQuery.data ?? null,
    defaultLlmReady: llmProfilesQuery.data?.default_llm_ready,
    dismissedIds: vanillaTipDismissed ? [CONFIGURE_API_TIP_ID] : [],
  })
  const vanillaTipNode = vanillaTip ? (
    <VanillaSetupTip tip={vanillaTip} onDismiss={dismissVanillaTip} />
  ) : null

  // #856 slice 19: routing-picker inputs & derived chat metrics moved
  // verbatim to features/chat/useChatDerived.ts.
  const {
    selectedModelId,
    contextMax,
    sendNowHint,
    showDefaultLlmTip,
    tokenDiagOpen,
    setTokenDiagOpen,
    inputTokens,
    outputTokens,
    toolCallsCount,
    userMessageCount,
    assistantMessageCount,
    composerPlaceholder,
    workingTip,
    statusLabel,
  } = useChatDerived({
    searchParams,
    isCliAgent,
    currentCli,
    currentCliModel,
    persistedDropdown,
    companyRoute: companyRouteQuery.data,
    llmProfilesQuery,
    llmDefaultProfile: llmProfilesQuery.data?.default_llm_profile,
    input,
    queuedRows: queued.rows,
    queuedHoldIds,
    isApiAgent,
    defaultLlmTipDismissed,
    messages,
    replyTarget,
    selectedAgentName: selectedAgentDisplayName,
    status,
    authRejected,
    contextMaxRef,
  })

  useEffect(() => {
    if (!isApiAgent) setTokenDiagOpen(false)
  }, [isApiAgent, setTokenDiagOpen])

  // #856 slice 17: composer input controls (handleMic, handleComposerKeyDown)
  // moved verbatim to features/chat/useComposerControls.ts.
  const {
    handleMic,
    handleComposerKeyDown,
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
    voiceNoteRecording,
    voiceNoteOffer,
    sendVoiceNote,
    cancelVoiceNote,
    chooseVoiceNoteTranscription,
  } = useComposerControls({
    sttListening,
    speechSettings,
    activeChatAgentId,
    conversationId,
    setInput,
    addToast,
    sttStopRef,
    setSttListening,
    setSttPathUsed,
    isSlashOpen,
    filteredSlashItems,
    slashSelectedIndex,
    setSlashSelectedIndex,
    handleSelectSlashItem,
    setSlashDismissed,
    plusOpen,
    setPlusOpen,
    replyTarget,
    setReplyTarget,
    input,
    showRoleTip,
    dismissRoleTip,
    pendingAttachments,
    submitComposer: draftIdentity.compatibility ? undefined : submitComposer,
    submitUserText,
    queuedRows: queued.rows,
    queuedHoldIds,
    requestQueuedSend,
    enqueueComposerFiles,
  })

  // #856 slice P: the six pass-through props objects collapse into one
  // spreadable scope record. Each extracted module (ChatHeader,
  // ChatTranscriptShell, ChatOverlays, ChatMessageList, ChatBottomDock)
  // destructures exactly these names, so spreading one record preserves
  // behaviour. renderRoutingPicker rides inside as a callable - the dock
  // invokes it rather than spreads it.
  const renderRoutingPicker = () =>
    renderRoutingPickerImpl(allChatScope as unknown as Record<string, any>)

  const decisionAgent = selectedBlueprint || ''
  const decisions = useDecisionAttention(decisionAgent, conversationId)
  const decisionRoute = useRef('')
  const decisionAttempts = useRef(new Map<string, string>())
  const claim = JSON.stringify([replyPrincipal, decisionAgent, conversationId])
  decisionRoute.current = claim
  useEffect(() => {
    decisionRoute.current = claim
    return () => {
      if (decisionRoute.current === claim) decisionRoute.current = ''
    }
  }, [claim])
  function sendDecision(question: DecisionReference, text: string, setup?: TeamSetupChoice) {
    if (sessionDispatchBlocked || !replyPrincipal || !isApiAgent || taskOnly || teamFromUrl || remoteFromUrl ||
        signInRequired || modelPending || unavailableApiChoice || !queueRouteReady ||
        !threadReady || hydrateFailure || isProjectCliHopPending() || getActiveWebGpuSeat() ||
        status !== 'open' || buildIdentityBlocksDispatch()) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      const key = JSON.stringify([claim, question.message, question.version, text])
      const submission = decisionAttempts.current.get(key) ?? newQueuedSendId()
      decisionAttempts.current.set(key, submission)
      const cancel = watchFocusedReplyReceipt(conversationId, submission, result => {
        if (result === 'committed') decisionAttempts.current.delete(key)
        void decisions.refresh().finally(() => {
          if (result === 'committed' && setup && decisionRoute.current === claim) {
            openTeamComposer({ setup })
          }
          resolve(result === 'committed')
        })
      })
      try {
        if (sendText(text, undefined, [], undefined, submission, undefined, {
          conversation: conversationId, decision: question,
        })) return
      } catch {
        // The inline answer remains editable until the server confirms it.
      }
      cancel()
    })
  }

  const allChatScope = {
    taskOnly,
    decisionStatuses: decisions.questions,
    sendDecision,
    dismissDecision: decisions.dismiss,
    reviewTeamSetup: (setup: TeamSetupChoice) => {
      if (decisionRoute.current === claim) openTeamComposer({ setup })
    },
    navigationRef: setNavigationHost,
    preferenceHost,
    openAgentSettings: () => openRigRoute ? openSettingsSheet({section: 'remotes', remoteId: remoteSeat}) : settingsOpener.current?.(),
    onInspectMember: (id: string) => memberInspector.current?.(id),
    onOpenFleetMember: openFleetMember,
    onReturnToFleet: returnToFleet,
    fleetName: parentFleet ? parentFleet.name : undefined,
    replyThreads,
    focusedReplyComposer: replyThreads.composer((text, request, submission, settle, owner, onWire) => {
      if (buildIdentityBlocksDispatch() || modelPending || isProjectCliHopPending() || getActiveWebGpuSeat()) {
        return false
      }
      const cancel = owner ? () => {} : watchFocusedReplyReceipt(conversationId, submission, settle)
      try {
        const sent = sendText(text, undefined, [], undefined, submission, { ...request, submission },
          owner ? { owner, conversation: conversationId, onWire } : undefined)
        if (sent) {
          focusedSubmission.current = { conversation: conversationId, id: submission }
          return true
        }
      } catch {
        // The original revision stays in its thread until confirmed.
      }
      cancel()
      return false
    }, status === 'open' && !signInRequired, () => {
      const submitted = focusedSubmission.current
      if (!submitted || submitted.conversation !== conversationId) return
      const live = Object.values(getTurnSnapshot()).find(turn =>
        turn.state === 'running' && turn.conversationId === submitted.conversation &&
        turn.agentId === (activeChatAgentId || selectedBlueprint) &&
        turn.focusedSubmission === submitted.id)
      if (live) interruptRunningTurn(live.agentId, live.turnId)
      else addToast({ type: 'info', title: 'Reply not interrupted', message: 'This browser could not verify the active reply.' })
    }),
    herdrWorkspace: herdrRoute ? {
      tree:herdrTree, machine:herdrMachine, chooseMachine:chooseHerdrMachine, chooseTab:chooseHerdrTab, configured: configuredHerdr, loading: remotesListQuery.isPending || workspaceQuery.isFetching, error:workspaceQuery.isError || Boolean(herdrTree?.unavailable) || (workspaceQuery.isSuccess&&!herdrTree),
      refresh: () => void workspaceQuery.refetch(),
    } : null,
    nativeModelSeat: remoteModel.enabled,
    remoteModel,
    composerDraft: draftIdentity.compatibility ? undefined : composerDraft,
    deliveryUnknown: deliveryUnknown && !buildIdentity.blockDispatch,
    deliveryInFlight,
    requiresReattach,
    clearMissingAttachmentReferences,
    backgroundJobProps: {
      conversationId,
      provisional: backgroundProvisional,
      draftOwner: draftIdentity.identity?.owner,
      onConversationCommitted: markConversationCommitted,
      signInHref: backgroundNeedsSignIn ? signInHref : undefined,
      enabled: !backgroundUnavailableReason && (!isApiAgent || threadReady),
      reason: backgroundUnavailableReason || backgroundBusyReason,
      draft: input,
      blocked: Boolean(backgroundBusyReason) || (!draftIdentity.compatibility && (!composerDraft.ready || Boolean(composerDraft.failure))),
      prepare: prepareBackgroundJob,
      reserveDraft: composerDraft.owned
        ? (job: ChatJobInput) => composerDraft.reserve(requestIntent(job), job.model)
        : undefined,
      onAccepted: acceptBackgroundDraft,
      onTerminal: markBackgroundTerminal,
    },
    AgentAvatar,
    GroupAvatar,
    ChatMessageActions,
    ChatMessageBubble,
    ChatNewRule,
    CliSessionRecoveryBanner,
    DemoTourBanner,
    IrcNoticeLine,
    MessageRowActions,
    PrOpenedCard,
    QuestionCard,
    RateLimitStatusLine,
    ReadAloudButton,
    SHOW_MESSAGE_ACTIONS,
    START_CONTEXT_FROM_HERE_LABEL,
    SubagentFanOutBlock,
    SuggestionChips,
    SummaryBlock,
    SystemPreloadPill,
    TeammateTaskCard,
    teams,
    DelegatedActionCard,
    ToolCallPopup,
    activeChatAgentId,
    activeSelectionRef,
    agentIdFromBlueprint,
    attachToolToThread,
    awaitingAssistant,
    blueprints,
    bubbleTheme,
    cacheRowSelection,
    CarriedSummaryBlock,
    chipsDisabled: chipsDisabled || (!draftIdentity.compatibility && (!composerDraft.ready || !composerDraft.owned)),
    chooseSuggestion,
    chooseGeneratedSuggestion,
    followupSuggestionReplyKey,
    suppressSuggestionAutocomplete: suppressSuggestionAutocomplete || buildIdentity.blockDispatch,
    clearCliSessionHistory,
    cliAgents,
    cliRecoveryConfigTarget,
    composerRef,
    configuredRemotes,
    contextMeta,
    contextStrategy,
    conversationId,
    demoMode,
    displayItems,
    editedAgentLabel,
    editingKey,
    expandedThinkingKeys,
    extractThinkingBlock,
    formatGapLabel,
    formatRateLimitNotice,
    getBubbleTheme,
    handleBubbleContextMenu,
    interruptRunningTurn: stopActiveAgentTurn,
    fanOutLegs,
    stopFanOutLeg,
    handleContextToHere,
    handleSaveSummary,
    handleToggleSummaryContext,
    hasEarlierMessages,
    hiddenMessageKeys,
    hiddenSummaryIds,
    hydrateError,
    hydrateRequiresSignIn: hydrateFailure?.requiresSignIn === true,
    isApiAgent,
    isRemoteBackedTeam,
    navbarCapabilities,
    hideUnsupportedAgentPicker: navbarPickerPrefs.hideUnsupportedAgentPicker,
    isHerdrSeat,
    isStatusRole,
    jumpToPrOpener,
    lastUserTextRef,
    listEndRef,
    loadingEarlierMessages: loadingEarlierTurns,
    messages,
    messagesEditable,
    newBeforeKey,
    nowMs,
    onLoadEarlierMessages: handleLoadEarlierMessages,
    openSettingsSheet,
    parseCreatedAtMs,
    personaForAgentMessage,
    rawOffsetForMessage,
    rememberAlwaysAllow,
    remotesListQuery,
    renderWindowStart,
    resolveReplyQuote,
    restoreNotice: nativeResumeNotice || (namedAgy && agyReceipt.data?.last_model && agyReceipt.data.conversation_id === sessionFromUrl
      ? [restoreNotice, `Previous AGY model: ${agyReceipt.data.last_model} · Next message: ${!currentCliModel || currentCliModel === 'default' ? 'provider default' : currentCliModel}`].filter(Boolean).join(' · ') : restoreNotice),
    restoreMissingSession: conversationMissing && !ownerRevoked && !remoteFromUrl ? startFreshCliSession : undefined,
    retryCliSession,
    saveEditedMessage,
    toggleMessageReaction,
    selectedAgent,
    selectedAgentName: selectedAgentDisplayName,
    selectedBlueprint,
    localMemoryProject,
    onOpenSubagentRun,
    selectedTeam,
    sendQuestionAnswer,
    sendText,
    sendToolDecision,
    sendDetachTool,
    onResendSend: resendUserText,
    setEditingKey,
    setHiddenMessageKeys,
    setHiddenSummaryIds,
    setOpenSkillName,
    setRawResponseModalText,
    setReplyTarget,
    setThreads,
    settingsTargetForProvider,
    showCliSessionRecovery,
    showSupportJourneyChips,
    showApiStarterPrompts: isApiAgent,
    apiStarterPrompts,
    onInsertStarterPrompt: (prompt: string) => {
      if (hasSendableDraft || input.trim().length > 0) {
        setStarterPromptNotice('Clear your unsent draft to insert a starter prompt.')
        requestAnimationFrame(() => composerRef.current?.focus())
        return
      }
      const result = applyStarterPromptToDraft(input, prompt)
      if (!result.inserted) {
        setStarterPromptNotice('Clear your unsent draft to insert a starter prompt.')
        requestAnimationFrame(() => composerRef.current?.focus())
        return
      }
      setStarterPromptNotice(null)
      setInput((current) => {
        const live = applyStarterPromptToDraft(current, prompt)
        return live.inserted ? live.draft : current
      })
      requestAnimationFrame(() => composerRef.current?.focus())
    },
    starterPromptNotice,
    showGettingStartedFlow,
    gettingStartedFlow,
    gettingStartedChips,
    skillCatalog,
    startFreshCliSession,
    streamingMessage,
    summaryMap,
    supportJourneyChips,
    teamFromUrl,
    themeUsesIrcGutter,
    threadKey,
    threadReady,
    toggleThinking,
    voiceBind,
    workingTip,
    ADD_REMOTE_VALUE,
    ALL_MEMBERS_TARGET,
    MANAGE_CLI_VALUE,
    MANAGE_TEAMS_HREF,
    MANAGE_TEAMS_VALUE,
    activeSeatProviderScope,
    NavbarRoutingPicker,
    allPaletteAgents,
    apiChoices,
    boundApiProfile,
    customApiBase,
    customApiModel,
    applyCustomApiModel,
    applyApiRoutingChange,
    applyCliRoutingChange,
    applyRemoteRoutingChange,
    capabilityCatalog: seatCapabilitiesQuery.data ?? null,
    warnBeforeEngineSwitch,
    applyTeamMemberSessionParam,
    availableCliModels,
    // #1356: API/LiteLLM profile ids — the foreign namespace a CLI seat must
    // never offer (renderRoutingPicker forwards this to NavbarRoutingPicker).
    foreignModelIds: [...apiProfileModelIds],
    bindingAgentId,
    cliModelWarning,
    cliModelsQuery,
    composerShowProvider,
    configuredRemoteRows,
    currentCli,
    currentCliModel,
    discoveredClis,
    isCliAgent,
    isRemoteAction,
    llmProfilesQuery,
    memberOptionLabel,
    memberTarget,
    navigateToPaletteAgent,
    ombSelectedBotId,
    activeRemoteListsAgents,
    persistAgentDropdownChoice,
    persistedDropdown,
    reconfigureProviderForSeat,
    recordDropdownChange,
    remoteAgentWarning,
    nativeBotCatalogue,
    nativeBotRememberedId,
    rememberNativeBotSelection,
    remoteAgentsQuery,
    remoteFromUrl,
    remoteKinds,
    remoteNavbarAgents,
    remoteOptionLabel,
    remoteSelectPlaceholder,
    remotesCatalog,
    saveAgentRemoteBinding,
    selectedModelId,
    companyRouteSource:
      isApiAgent &&
      companyRouteQuery.data?.applied &&
      companyRouteQuery.data.model &&
      selectedModelId === companyRouteQuery.data.model.trim()
        ? companyRouteQuery.data.source
        : '',
    selectedRemoteId,
    sessionFromUrl,
    // REQ-866: agent config is where effort is picked now that the composer
    // control is provider-only. `null` hides the control for seats with no
    // effort dimension.
    seatEffortBinding,
    setSeatEffort,
    setMemberTarget,
    setSearchParams,
    setSelectedRemoteId,
    showEmptyRemoteChrome,
    showRemotesControl,
    status,
    ArrowUp,
    ChatMessageInput,
    ComposerAttachChips,
    ComposerPluginsBadge,
    ComposerSlashPopup,
    ContextUsageBadge,
    Layers,
    Mic,
    Paperclip,
    Plug,
    Plus,
    Sparkles,
    QueuedSendPane,
    Reply,
    Square,
    addToast,
    signInRequired,
    signInHref,
    bottomDockRef,
    composerBusy,
    composerDragOver,
    composerMenu,
    composerPlaceholder,
    composerWrapRef,
    contextUsage,
    demoChips,
    describeSpeechPath,
    enqueueComposerFiles,
    // #2169 — reaches ChatMessageList through ChatTranscriptShell's prop
    // spread; the transcript resolves the Stop control's description from it.
    interruptCapability,
    fileInputRef,
    filesFromList,
    filteredSlashItems,
    handleCompact,
    handleComposerDragEnter,
    handleComposerDragLeave,
    handleComposerDragOver,
    handleComposerDrop,
    handleComposerKeyDown,
    handleComposerPaste,
    // The dock's textarea props route composition through these wrappers, which
    // track IME state for the composer and then call straight through to the
    // dock's own `props.onComposition*` — so a caller that already supplied
    // composition handlers still gets them, and the composer learns when a CJK
    // or kana commit is in flight and must not be interrupted.
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleInputChange,
    handleMic,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
    voiceNoteRecording,
    voiceNoteOffer,
    sendVoiceNote,
    cancelVoiceNote,
    chooseVoiceNoteTranscription,
    handleSelectSlashItem,
    handleSend,
    hasSendableDraft: !herdrRoute && !nativeResumeHeld && !nativeBotDispatchBlocked && hasSendableDraft,
    input,
    isSlashOpen,
    onSendNow: () => {
      const row = nextDrainableQueuedSend(queued.rows, queuedHoldIds)
      if (row) requestQueuedSend(row.id)
    },
    onSendQueuedImmediately: requestQueuedSend,
    queueSessionKey,
    queueRouteReady,
    recipientHolds,
    sendingQueuedRowId: pendingQueueSend?.id,
    queueWaitingLabel,
    pendingAttachments,
    plusOpen,
    plusRef,
    queued,
    queuedPaneMaxHeightPx,
    recentSlashIds,
    removeAttachment,
    retryAttachment,
    replyTarget,
    sendNowHint,
    setInput,
    setPlusOpen,
    setQueuedHoldIds,
    setSlashSelectedIndex,
    setTokenDiagOpen: (open: boolean) => {
      setTokenScope(open ? usageScope : '')
      setTokenDiagOpen(open)
    },
    showContextUsage,
    showDemoChips,
    showSuggestionChips,
    slashQuery,
    slashSelectedIndex,
    sttListening,
    sttPathUsed,
    voiceHistoryOpen,
    openVoiceHistory,
    closeVoiceHistory,
    showAgentActivity: isApiAgent && dockActivityCapability.data?.supported===true,
    computerControlSupported: isApiAgent && dockActivityCapability.data?.computer_supported===true,
    suggestionDecision: activeFollowup?.decision,
    suggestionChips: activeFollowup?.suggestions ?? suggestionChips,
    transcriptHeightPx,
    ApiSessionSwitcher,
    AuxActivityIndicator,
    CliSessionSwitcher,
    ComputerControlStub,
    OPEN_SETTINGS_EVENT,
    Folder,
    PanelLeft,
    Pencil,
    PersonaRoster,
    RemoteSessionSwitcher,
    Settings,
    activeRemoteId,
    auxTasks,
    cliQuery,
    cliRemoteSession,
    generationsOpen: generationsOpen && !buildIdentity.blockDispatch,
    headerFaceAgentId,
    composerTargetAgentId,
    headerSeat,
    headerGroupMembers,
    headerFaceAvatarSrc,
    headerRole,
    headerRoleLabel,
    headerWorking,
    identityTitleRef,
    isChiefOfStaff,
    isExampleRole,
    isRemoteCapableCli,
    isWorking,
    // This header owns the only agent dock and session controls. Loading
    // history scrolls to the last message, including on narrow screens.
    mobileHeaderHidden: false,
    narrow,
    openAgentEditor,
    openRail,
    openTeamEditor,
    railOpen,
    railSide,
    requestAuxCancel,
    roleCssClass,
    searchParams,
    selectedRemote,
    setGenerationsOpen,
    seatHasRole,
    showHeaderRole,
    teamChatMemberId,
    workspaceSubtitle: actualWorkspaceSubtitle ?? workspaceSubtitle,
    workspaceSubtitleDisplay: actualWorkspaceSubtitle ?? workspaceSubtitleDisplay,
    workspaceSubtitleAccessible: actualWorkspaceSubtitle ?? workspaceSubtitleAccessible,
    workspaceFolderEditable,
    workspaceFolderPickerSeat,
    chosenWorkspace: workspaceChoice?.selected,
    chosenWorkspaceHost: workspaceChoice?.host,
    wsRef,
    COPY_EMPTY_MESSAGE,
    COPY_EMPTY_TITLE,
    COPY_FAILED_MESSAGE,
    COPY_FAILED_TITLE,
    ConfirmModal,
    Copy,
    FoldVertical,
    GenerationsPanel,
    RawResponseModal,
    START_CONTEXT_FROM_HERE_TOOLTIP,
    SessionPicker,
    SkillPopup,
    TokenDiagnosticsModal,
    agentKind,
    applyStartFromHere,
    assistantMessageCount,
    contextMax,
    contextMenu,
    copyTextToClipboard,
    generationContexts,
    inputTokens,
    openSkillName,
    outputTokens,
    rawResponseModalText,
    remoteThreadPicker,
    seatToolCalls,
    setContextMenu,
    setRemoteThreadPicker,
    setStartFromHereWarning,
    startFromHereWarning,
    summaries,
    toastError,
    tokenCount,
    tokenDiagOpen: isApiAgent && tokenDiagOpen && tokenScope === usageScope && queueRouteReady,
    toolCallsCount,
    userMessageCount,
    ChatBottomDock,
    ChatMessageList,
    ConsumerPills,
    DefaultLlmTip,
    HostCliTip,
    RoleAgentTip,
    VanillaSetupTip: vanillaTipNode,
    composerInsetCustomProperty,
    composerInsetPx,
    dismissDefaultLlmTip,
    dismissHostCliTip,
    dismissRoleTip,
    handleTranscriptScroll,
    hostCliTipName,
    ircGutterDragging,
    ircGutterPx,
    isRemoteAgent,
    neverShowHostCliTip,
    onIrcRailDoubleClick,
    onIrcRailPointerDown,
    onIrcRailPointerMove,
    onIrcRailPointerUp,
    scrollBoxRef,
    showDefaultLlmTip,
    showHostCliTip,
    showRoleTip,
    statusLabel,
    renderRoutingPicker,
  }

  const connectionId = remoteSeat || activeRemoteId
  const providerControls = isApiAgent ? (
    <section aria-label="API profile" className="os-provider-controls">
      <strong>API profile</strong>
      {boundApiProfile && apiChoices.some(row => row.id === boundApiProfile) && <span>{boundApiProfile}</span>}
      {manualApiChoice && <button type="button"
        onClick={() => applyApiRoutingChange({profileId:'', previousId:manualApiChoice})}>
        Clear model override
      </button>}
      <button type="button" onClick={() => openSettingsSheet({section:'providers'})}>{boundApiProfile && apiChoices.some(row => row.id === boundApiProfile) ? 'Manage API profiles' : 'Configure API profile'}</button>
    </section>
  ) : !teamFromUrl && (showRemotesControl || isCliAgent) ? (
    <section className="os-provider-controls" aria-label="Provider settings">
      {showRemotesControl && <>
        <ConnectionDetails row={remotesListQuery.data?.configured?.find(row => row.id === connectionId)}
          loading={remotesListQuery.isPending} failed={remotesListQuery.isError} taskOnly={taskOnly}/>
        {herdrRoute && configuredHerdr &&
          <button type="button" disabled={workspaceQuery.isFetching}
            onClick={() => void workspaceQuery.refetch()}>Refresh workspaces</button>}
        <button type="button" onClick={() => openSettingsSheet({
          section:'remotes', ...(showEmptyRemoteChrome ? {addRemote:true} : {remoteId:connectionId}),
        })}>{showEmptyRemoteChrome ? 'Add remote' : 'Manage remote endpoints'}</button>
      </>}
      {!taskOnly && showRemotesControl && !teamFromUrl && configuredRemoteRows?.length > 0 && (remoteFromUrl || bindingAgentId) && (
        <label>Remote provider<select aria-label="Remote provider" className="select w-full"
          value={remoteFromUrl || selectedRemoteId || ''}
          onChange={event => {
            const agent = event.currentTarget.value
            if (!configuredRemoteRows.some((row) => row.id === agent)) return
            const subject = bindingAgentId || ''
            const decision = applyRemoteRoutingChange({
              next: { agent, changed: 'agent' }, bindingAgentId: subject,
              remoteFromUrl, configured: configuredRemoteRows,
            })
            if (decision.binding !== undefined) {
              saveAgentRemoteBinding(subject, decision.binding)
              persistAgentDropdownChoice(subject, { remote: agent })
              setSelectedRemoteId(agent)
            } else if (decision.setRemote) {
              setSearchParams((prev: URLSearchParams) => {
                const next = applySeatParamPatch(new URLSearchParams(prev), seatParamsForPick('remote', agent))
                next.delete('session')
                return next
              })
            }
          }}>
          <option value="" disabled>Pick a remote</option>
          {configuredRemoteRows.map((row) =>
            <option key={row.id} value={row.id}>{row.title || row.kind}</option>)}
        </select></label>
      )}
      {isCliAgent && storedSwitch?.id === providerSwitchId &&
       (storedSwitch?.state === 'failed' || storedSwitch?.state === 'dispatching') && !socketTurnActive && !runningQueueTurns.length && (
        <button type="button" disabled={restoringCliSource} onClick={() => void restoreSourceProvider()}>
          Restore source provider
        </button>
      )}
      {isCliAgent && discoveredClis?.length > 1 && (
        <label>CLI provider<select aria-label="CLI provider" value={currentCli} className="select w-full"
          disabled={projectCliHopPending || socketTurnActive || runningQueueTurns.length > 0 || queued.rows.length > 0}
          onChange={e => {
            const agent = e.currentTarget.value
            if (agent !== currentCli && discoveredClis.includes(agent)) {
              applyCliRoutingChange({ ...routingPathFromSelection({agent}), changed: 'agent', previous: routingPathFromSelection({agent:currentCli, model:currentCliModel}) }, true)
            }
          }}>
          {discoveredClis.map((id:string) => <option key={id} value={id}>{id}</option>)}
        </select></label>
      )}
      {remoteModel?.enabled && remoteModel.session &&
        (!composerShowProvider || !remoteModel.id || remoteModel.stale || !remoteModel.available) &&
        <RemoteModelPicker state={remoteModel} variant="bar" />}
      {isCliAgent &&
      currentCli &&
      isRemoteCapableCli(currentCli, cliQuery.data?.remote) &&
      cliRemoteSession.hasChoice ? (
        <label className="flex items-center gap-1 min-w-0">
          <span >CLI remote box</span>
          <select
            className="select select-xs select-bordered h-7 min-h-0 max-w-[12rem] font-medium"
            aria-label="CLI remote box"
            data-testid="select-cli-session-remote"
            value={(searchParams.get('cli_remote') ?? '').trim() || cliRemoteSession.defaultTarget}
            onChange={(event) => {
              const next = event.target.value
              setSearchParams(
                (prevParams: URLSearchParams) => {
                  const nextParams = new URLSearchParams(prevParams)
                  if (next) nextParams.set('cli_remote', next)
                  else nextParams.delete('cli_remote')
                  return nextParams
                },
                { replace: true },
              )
            }}
          >
            <option value="">{cliRemoteSession.defaultLabel}</option>
            {cliRemoteSession.boxes.map((box: any) => (
              <option key={box.value} value={box.value}>
                {box.label}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </section>
  ) : null

  return (
    <div className="os-chat relative flex h-full min-h-0 w-full flex-col">
      {/* Mounted-but-hidden only while it holds focus (gear restore); otherwise
          the header is unmounted so no stale identity is queryable. */}
      <div ref={headerWrapRef} hidden={showChatHeader ? undefined : true}>
        {renderChatHeader && (
        <>
        {activeRemoteOffline && (
          // #1196: warn before the send fails, not after — the backing gateway
          // for this seat is unreachable right now.
          <div
            role="alert"
            className="alert alert-warning py-2 px-3 text-sm rounded-none"
            data-testid="remote-offline-banner"
          >
            <span className="min-w-0 flex-1">
              Remote backend <strong>{selectedRemote?.title || selectedRemote?.id}</strong> appears
              to be offline. Message delivery or streaming may fail.
            </span>
            <button
              type="button"
              className="btn btn-xs btn-outline"
              data-testid="remote-offline-manage"
              onClick={() => openSettingsSheet({ section: 'remotes' })}
            >
              Manage Remotes
            </button>
          </div>
        )}
        {/* #445: no `overflow-hidden` here. It clipped the routing flyout to the
            header's box (the flyout is an absolutely-positioned child of the
            picker inside this header), leaving only its first row reachable.
            Titles still clamp in `.os-navbar-identity-label`. */}
        <ChatHeader {...allChatScope} />
        </>
        )}
      </div>
      {/* RemoteModelPicker moved into composer chip via renderRoutingPicker (#2764). */}
      {!browseSeat && !taskOnly && <NativeChat key={JSON.stringify([remoteSeat, sessionFromUrl])} remote={remoteSeat} kind={remoteKind}
        chats={configuredRemote?.assigned_chats} bots={ombBots} selected={sessionFromUrl} />}
      {!taskOnly && remoteFromUrl && savedRemoteQueues.length > 0 && (
        <SavedRemoteQueueNotice entries={savedRemoteQueues} />
      )}
      {buildIdentity.blockDispatch ? (
        <div
          role="status"
          className="alert alert-warning py-2 px-3 text-sm rounded-none"
          data-testid="build-identity-banner"
        >
          <div className="min-w-0 flex-1">
            <div>{buildIdentity.remediation}</div>
            {deliveryUnknown ? <div>Delivery could not be confirmed. Reload to check whether the message was saved. It will not be sent again automatically.</div>
              : composerDraft.saved ? <div>Your message was saved. The reply may have been interrupted.</div> : null}
            {composerDraft.unsent && !composerDraft.failure ? <div>Your unsent draft is in the composer.</div> : null}
            {recoveryError ? <div role="alert">{recoveryError}</div> : null}
          </div>
          {buildIdentity.status !== 'pending' ? (
            <button type="button" className="btn btn-sm" onClick={reloadChat} disabled={reloading}>Reload chat</button>
          ) : null}
        </div>
      ) : null}
      <QuotaBanner
        summary={usageSummaryQuery.data}
        activeProviderId={isCliAgent ? (currentCli || '') : (remoteFromUrl || '')}
        onOpenSettings={() => openSettingsSheet({ section: 'usage-quotas' })}
      />
      <ChatWorkspace
        navigationHost={navigationHost}
        preferenceRef={taskOnly ? undefined : setPreferenceHost}
        settingsRef={settingsOpener}
        inspectMemberRef={memberInspector}
        taskOnly={taskOnly}
        onOpenActivityContext={(target,section,messageKey)=>{
          const {search,state}=activityContextDestination(searchParams,target,section,messageKey)
          setSearchParams(search,{state})
        }}
        activityNavigation={selectedBlueprint&&conversationId&&activityReveal(navigationState,selectedBlueprint,conversationId)?{
          key:locationKey,section:navigationState?.activitySection==='Routines'?'Routines':undefined,
          messageKey:typeof navigationState?.activityMessage==='string'?navigationState.activityMessage:undefined
        }:undefined}
        profile={!teamFromUrl ? {
          name: selectedAgentDisplayName,
          faceId: headerFaceAgentId,
          faceSrc: headerFaceAvatarSrc,
          roleLabel: showHeaderRole ? headerRoleLabel : undefined,
          roleId: headerRole,
          editableId: isApiAgent && selectedBlueprint && !remoteFromUrl ? selectedBlueprint : undefined,
          ideas: isApiAgent && Boolean(selectedBlueprint) && (
            isApiBlueprintId(selectedBlueprint) || (selectedAgent as { kind?: string } | undefined)?.kind === 'api'),
          desktopPool: isApiAgent && dockActivityCapability.data?.computer_supported===true,
          signInHref,
          openDesktopPool: openSettingsSheet ? () => openSettingsSheet({ section: 'desktop-pool' }) : undefined,
          routines: dockRoutineCapability.data?.supported === true
            || dockRoutineCapability.data?.saved_seat_routines === true
            || dockRoutineCapability.isError,
          workspaceEditable: isApiAgent && workspaceFolderEditable,
          editAvatar: isApiAgent && selectedBlueprint && !remoteFromUrl ? () => openAgentEditor({
            agentId: selectedBlueprint, agentName: selectedAgentName, section: 'identity',
          }) : undefined,
          editSpeech: isApiAgent && selectedBlueprint && !remoteFromUrl ? () => openAgentEditor({
            agentId: selectedBlueprint, agentName: selectedAgentName, section: 'advanced',
          }) : undefined,
          activitySupported: isApiAgent && dockActivityCapability.data?.supported===true,
          activity: queueRouteReady && threadReady && !hydrateFailure && conversationId ? { conversationId, messages } : undefined,
        } : undefined}
        providerControls={openRigRoute ? undefined : providerControls}
        inspector
        onSettings={isApiAgent && selectedBlueprint && !remoteFromUrl && !teamFromUrl
          ? () => openAgentEditor({ agentId: selectedBlueprint, agentName: selectedAgentName }) : undefined}
        visible={showChatHeader}
        narrow={narrow}
        seat={selectedAgentName}
        provider={remoteFromUrl || (isCliAgent && currentCli) || activeSeatProviderScope}
        folder={workspaceSubtitleAccessible}
        workingFolder={workspaceFolderPickerSeat && !seatHasRole && (quickWorkspaceContext.data?.available || quickWorkspaceContext.isError) ? {
          unavailable: quickWorkspaceContext.isError,
          path: quickWorkspaceContext.data?.current?.state === 'ready'
            ? quickWorkspaceContext.data.current.path : undefined,
          open: anchor => {
            if (quickWorkspaceContext.isError) void quickWorkspaceContext.refetch()
            setFolderMenu({ route: folderRoute, anchor })
          },
        } : undefined}
        conversation={queueRouteReady ? conversationId : ''}
        scope={JSON.stringify([activeChatAgentId, activeSeatProviderScope, teamFromUrl, remoteFromUrl, currentCli, workspaceSubtitle])}
        showInbox={!taskOnly && workEnabled}
        showTeam={Boolean(selectedTeam)}
        work={!taskOnly && workEnabled ? (view, open) => (
          !remoteSeat && (!queueRouteReady || !threadReady || !conversationId || hydrateFailure)
            ? <p role="status">{hydrateFailure ? 'Conversation unavailable. Reload to check work.' : 'Loading conversation…'}</p>
            : <AvatarWork key={JSON.stringify([workAgent, remoteSeat, conversationId, view])}
            view={view} openMessage={open} agent={workAgent} legs={nativeTeam ? fanOutLegs : []} remote={remoteSeat}
            messages={workMessages} conversation={conversationId}
            blocked={remoteSeat ? '' : backgroundUnavailableReason || backgroundBusyReason}
            prepare={isApiAgent ? text => {
              if (sessionDispatchBlocked || !queueRouteReady || !threadReady || hydrateFailure || backgroundBusyReason || backgroundUnavailableReason) return null
              const frame = sendText.prepare(text)
              if (!frame?.blueprint || frame.blueprint !== activeChatAgentId) return null
              return {conversation_id: conversationId, agent_id: frame.blueprint, model: frame.blueprint,
                input: frame.message, params: frame.params ?? {}}
            } : undefined} />
        ) : undefined}
        workbench={{
          team: selectedTeam, teams, target: memberTarget,
          ready: queueRouteReady && teamTargetReady && threadReady,
          turns: queueRouteReady ? runningQueueTurns : [],
          messages: queueRouteReady && threadReady ? messages : [],
          legs: queueRouteReady && threadReady ? fanOutLegs : [],
          queue: queueRouteReady ? queued.rows : [],
          onTeam: (id) => navigateToPaletteAgent(id, 'team'),
          onDraft: chooseGeneratedSuggestion,
        }}
      >
        {selectedTeam && addressedMember && selectedTeam.chiefOfStaffId === addressedMember &&
          threadReady && !hydrateFailure && teamTargetReady && conversationId === teamThreadId(selectedTeam.id) && (
            <ChiefAssignments key={JSON.stringify([conversationId, addressedMember])} team={selectedTeam}
              conversation={conversationId} chief={addressedMember} onDraft={chooseGeneratedSuggestion} />
          )}
        {unavailableApiChoice && <p role="alert">Selected API model unavailable. Review agent settings before sending.</p>}
        {herdrUnavailable && <div className="flex items-center gap-2 px-3 py-1 text-sm" role="status">
          <span>Sending unavailable. {workspaces.length ? 'Select a tab from History.' :
            configuredHerdr ? 'Check workspace availability.' : 'Configure Herdr in agent settings.'}</span>
          <button type="button" onClick={() => settingsOpener.current?.()}>Agent settings</button>
        </div>}
        {ownerRevoked ? (
          <p role="alert" className="p-4">Your chat account changed. Reload to continue.</p>
        ) : openRigRoute ? (
          <OpenRigQueue key={JSON.stringify([replyPrincipal, remoteSeat])} remote={remoteSeat} owner={replyPrincipal}
            blocked={buildIdentity.blockDispatch ? buildIdentity.remediation : ''}
            onSettings={() => openSettingsSheet({ section: 'remotes', remoteId: remoteSeat })} />
        ) : taskOnly ? (
          <AvatarWork key={remoteSeat} standalone view="tasks" remote={remoteSeat} agent={activeChatAgentId}
            nativeInbox={remoteKind === 'paperclip' ? 'paperclip' : undefined}
            conversation={conversationId} messages={workMessages} blocked={buildIdentity.blockDispatch ? buildIdentity.remediation : ''} />
        ) : taskCapabilitiesPending ? (
          <p role="status" className="p-4 text-sm">Provider session capability unavailable.</p>
        ) : hermesBrowse ? (
          <HermesBrowse key={remoteSeat} remote={remoteSeat}
            loading={hermesHistoryQuery.isPending}
            unavailable={hermesHistoryQuery.isError}
            empty={hermesHistoryQuery.data?.length === 0}
            canCreate={!buildIdentity.blockDispatch}
            onCreated={(remote, session) => setSearchParams((previous) => {
              if (previous.get('remote') !== remote || previous.get('seatView') !== 'browse' || previous.has('session')) return previous
              const next = new URLSearchParams(previous)
              next.delete('seatView')
              next.set('session', session)
              return next
            })} />
        ) : browseSeat ? (
          <p role="status" className="p-4 text-sm">
            {navbarCapabilities.sessions.enabled
              ? 'Choose a conversation from History.'
              : 'Session history is unavailable for this bot.'}
          </p>
        ) : herdrRoute ? <HerdrNativeTerminal key={JSON.stringify([replyPrincipal,remoteSeat,herdrMachine,herdrTab?.workspace_id,herdrTab?.id,herdrBindingVersion])} remote={remoteSeat} machine={herdrMachine} tab={herdrTab} owner={replyPrincipal} onStale={()=>void workspaceQuery.refetch()}/> : <ChatTranscriptShell {...allChatScope} />}
      </ChatWorkspace>
      {activeFolderMenu && <QuickWorkspacePicker key={folderRoute} anchor={activeFolderMenu.anchor}
        agentId={selectedBlueprint} cli={currentCli} conversation={conversationId}
        selected={workspaceChoice?.selected || ''} recent={workspaceChoice?.recent || []} selectedHost={workspaceChoice?.host}
        onClose={closeFolderMenu}
        onSelect={(path, host) => setWorkspaceChoices(choices => {
          const recent = choices[folderScope]?.host === host ? choices[folderScope].recent : []
          return { ...choices, [folderScope]: {
            selected: path,
            host,
            recent: path ? [path, ...recent.filter(value => value !== path)].slice(0, 5) : recent,
          } }
        })} />}
      <ChatOverlays {...allChatScope} />

    </div>
  )
}

export default ChatPage
