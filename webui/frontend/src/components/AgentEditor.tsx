import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, Input, Modal, Select, Textarea, useToast } from './DaisyUI'
import LlmProfileAddForm from './LlmProfileAddForm'
import InferenceOrderList, { type InferenceCatalogOption } from './InferenceOrderList'
import {
  fetchBlueprints,
  fetchBlueprintPersonas,
  fetchCliAgents,
  fetchCliModels,
  fetchLlmProfiles,
  fetchImageGenSettings,
  fetchRemotes,
  generateAgentAvatar,
  type AgentRole,
  type Blueprint,
} from '../lib/api'
import PersonaAvatarThemePicker from './PersonaAvatarThemePicker'
import { RemoteSelect } from './RemoteSelect'
import { configuredRemotes, isSendEligible } from '../lib/remotes'
import {
  loadAgentRemoteBinding,
  remotesListForSelect,
  saveAgentRemoteBinding,
} from '../lib/agentRemote'
import {
  assignedBlueprintId,
  loadAgentEdit,
  loadInferenceList,
  saveAgentEdit,
  saveInferenceList,
} from '../lib/agentEdits'
import {
  apiModelOptionsFromProfiles,
  cliModelOptionsFor,
  isApiBlueprintId,
  isApiNamespaceProfile,
} from '../lib/cliAgentContext'
// #1819 — the agent-config model catalog. `catalogueRows`/`cliCatalogueRows`
// derive the rows (owner + declared traits) and `AgentModelCatalog` renders them;
// grouping and search stay in `modelSearch.ts`, which is where they already live.
import { catalogueRows, cliCatalogueRows } from '../lib/modelCatalogue'
import {
  MODEL_FAVOURITES_EVENT,
  adoptServerFavourites,
  hydrateModelFavourites,
  readModelFavourites,
  toggledFavourites,
  writeModelFavourites,
} from '../lib/modelFavourites'
// #1833 — the collapsed vendor groups, which the palette cannot keep for itself
// because it unmounts on close. Same preference bag as the pin list.
import {
  readCollapsedGroups,
  toggledCollapsedGroups,
  writeCollapsedGroups,
} from '../lib/modelCatalogPrefs'
import { USER_PREFS_CHANGED_EVENT } from '../lib/userPrefs'
// #1833 — the seat's tool grants are the only capability requirement the tree
// records, and this is their owner.
import { loadEnabledPluginToolIds } from '../lib/chatPluginTools'
import { useVendorCatalog } from '../lib/providerVendors'
import AgentModelCatalog from './AgentModelCatalog'
import { FOLDER_FORMAT_ERROR, isValidFolderPath, loadInheritedSectionFolder } from '../lib/agentFolder'
import {
  GITHUB_REPO_FORMAT_ERROR,
  emptyWorkspaceFields,
  isValidGithubRepo,
  type AgentWorkspaceFields,
} from '../lib/agentWorkspace'
import AgentWorkspaceBinding from './AgentWorkspaceBinding'
import type { InferenceSeat } from '../lib/inferenceList'
import {
  EMPTY_COMMAND_ALLOWLIST,
  NEW_CHAT_PER_TASK_LABEL,
  NEW_CHAT_PER_TASK_TOOLTIP,
  SUGGESTIONS_COUNT,
  SUGGESTIONS_COUNT_CHOICES,
  SUGGESTIONS_COUNT_LABEL,
  SUGGESTIONS_COUNT_TOOLTIP,
  USE_SUGGESTIONS_LABEL,
  USE_SUGGESTIONS_TOOLTIP,
  fetchAgentSettings,
  parseCommandAllowlist,
  saveAgentSettings,
  type CommandAllowlist,
} from '../lib/agentSettings'
import { useAgentModelDefault } from '../lib/useAgentModelDefault'
import CommandAllowlistEditor from './settings/CommandAllowlistEditor'
import { StarterPromptsEditor } from './StarterPromptsEditor'
import AgentMcpToolTree from './AgentMcpToolTree'
import AgentDesktopPoolPicker from './AgentDesktopPoolPicker'
import AgentSkillsPanel from './AgentSkillsPanel'
import {
  EMPTY_VOICE_BIND,
  parseSpeechMode,
  parseVoiceBind,
  type AgentVoiceBind,
  type SpeechMode,
} from '../lib/agentVoiceBind'
import {
  STREAM_REPLIES_SEAT_LABEL,
  STREAM_REPLIES_SEAT_TOOLTIP,
  loadSeatStreamReplies,
  parseSeatStreamReplies,
  saveSeatStreamReplies,
  type SeatStreamReplies,
} from '../lib/streamReplies'
import {
  agentRole,
  applyBlueprintAssignment,
  assignableBlueprints,
  catalogPickerLabel,
  exampleRoleAgents,
  // #1706 D.14/D.15 — the single "may this seat carry a role?" decision.
  roleEditableForSeat,
  roleAllowedOnSeatKind,
  ROLE_FIELD_UNAVAILABLE_REASON,
  // Primary (OS Bot): one seat may hold it, so the picker has to be able to
  // say *which* seat already does.
  primaryRoleTakenBy,
  roleSingletonReason,
  roleBadgeLabel,
  isSingletonRole,
  isRetiredRole,
  normalizeAgentRole,
} from '../lib/agentRoles'
import {
  loadDynamicSubagents,
  DYNAMIC_SUBAGENT_SPAWNED_EVENT,
} from '../lib/dynamicSubagents'
import { shouldShowSubagentsEditorTab } from '../lib/subagentHistory'
import SubagentHistoryList from './SubagentHistoryList'
import SubagentRunView from './SubagentRunView'
import { displayNameMatchesBlueprint } from '../lib/railSeats'
import { ROLE_BRIEFS } from '../lib/definitionExplain'
import { classifyAgentKind } from '../lib/agentKind'
import { agentLabel, isSupportAgent, sessionKindForAgent } from '../lib/supportAgent'
import { isCliBlueprintId } from '../lib/cliAgentContext'
import { rememberGeneratedAvatar } from '../lib/agentAvatars'
import { defaultAvatarPrompt, isImageGenConfigured, parseImageGenSettings } from '../lib/imageGenSettings'
import {
  AVATAR_SHAPES,
  DEFAULT_AVATAR_SHAPE,
  MAX_DESCRIPTION,
  MAX_DISPLAY_NAME,
  MAX_TITLE,
  defaultProfile,
  fetchAgentProfile,
  normalizeAvatarColor,
  peekAgentProfile,
  replaceAgentProfile,
  saveAgentProfile,
  type AgentProfile,
  type AvatarShape,
} from '../lib/agentProfile'
import {
  migrateLocalBodyShapeToProfile,
} from '../lib/animatedAvatar/bodyLook'
import { isAvatarBodyShape, type AvatarBodyShape } from '../lib/animatedAvatar/shapes'
import AgentAvatar from './AgentAvatar'
import AgentAvatarBodyPicker from './AgentAvatarBodyPicker'
import AgentProfilePreview from './AgentProfilePreview'
import AgentTemplatePackPanel from './AgentTemplatePackPanel'
import { openSettingsSheet } from './settings/kernel'
import { openChromeOverlay } from '../lib/chromeOverlay'
import MailboxAclEditor from './MailboxAclEditor'
import { openTeamComposer } from './teamComposerKernel'
import RoleWiringSearchPicker from './RoleWiringSearchPicker'
import { BlueprintRecipeChooser } from './BlueprintRecipeChooser'
import { useViewportTier } from '../lib/responsivePrefs'
import {
  ROLE_CONSUMERS_CHANGED_EVENT,
  loadConsumerEdges,
  loadRoleConsumers,
  saveRoleConsumers,
  type RoleConsumerEdge,
} from '../lib/roleConsumers'
import { ContextUsageDetail } from './ContextUsageDetail'
import { peekConversationIdForAgent } from '../lib/agentChat'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
import CreateRoleModal from './CreateRoleModal'
import {
  CUSTOM_ROLES_UPDATED_EVENT,
  findCustomRole,
  loadCustomRoles,
} from '../lib/customRoles'
import AgentMemoryPanel from './AgentMemoryPanel'
import InlineEditText from './InlineEditText'
import AgentMediaPanel from './AgentMediaPanel'
import ComputerRoutinesPane from './ComputerRoutinesPane'

/** Window event so the rail hover-edit and tests can open the agent editor. */
export const OPEN_AGENT_EDITOR_EVENT = 'swarm:open-agent-editor'

export interface OpenAgentEditorDetail {
  agentId: string
  section?: string
  runId?: string
}

const TestSchedulePane = lazy(() => import('./TestSchedulePane'))

export function openAgentEditor(detail: OpenAgentEditorDetail): void {
  window.dispatchEvent(
    new CustomEvent<OpenAgentEditorDetail>(OPEN_AGENT_EDITOR_EVENT, { detail }),
  )
}

const ROLE_OPTIONS: { value: AgentRole; label: string }[] = [
  // #532: the default role is a Worker — 'none' read like a misconfiguration.
  { value: 'default', label: 'Worker (default)' },
  // The role label and the default seat's product name are separate fields.
  { value: 'primary', label: roleBadgeLabel('primary') },
  { value: 'gate', label: 'gate' },
  { value: 'skeptic', label: 'skeptic' },
  { value: 'engineer', label: 'engineer' },
  { value: 'suggestions', label: 'suggestions' },
  // #1743 — the two boolean filter seats. Offered here so a filter seat can
  // actually be assigned: a role nothing can set is a role only a hand-edited
  // roster can carry. Both are gated by the same
  // `roleAllowedOnSeatKind` rule as every other entry, so neither is offered on
  // a team or chat row.
  { value: 'filter_in', label: 'filter_in' },
  { value: 'filter_out', label: 'filter_out' },
]

const EMPTY_BLUEPRINTS: Blueprint[] = []

/** #1127 / #2564: the editor's vertical tab rail — Basics is always the first
 * and default tab on open, holding only the avatar (with click-to-open colour
 * & shape picker), the name, and the prompt/instructions. All other settings
 * live in clearly named advanced tabs. Inactive panels stay mounted-but-hidden
 * so in-progress edits (#592) survive tab switches. */
const EDITOR_TABS = [
  { id: 'basics', label: 'Basics' },
  // Parent subagent history sits next to Basics. The tab is filtered out
  // when the seat cannot spawn helpers and has no stored runs.
  { id: 'subagents', label: 'Subagents' },
  { id: 'routines', label: 'Routines' },
  { id: 'connectors', label: 'Connectors' },
  { id: 'model', label: 'Model / Provider' },
  { id: 'role', label: 'Role & wiring' },
  // #1678: per-agent media. Reads the conversation attachment index; see the
  // design note on the issue for what counts as media and the forget semantics.
  { id: 'media', label: 'Media' },
  { id: 'memory', label: 'Memory' },
  { id: 'advanced', label: 'Advanced' },
] as const

type EditorTabId = (typeof EDITOR_TABS)[number]['id']

const EDITOR_TAB_STORAGE_KEY = 'swarm_agent_editor_tab'

function normalizeEditorTab(raw?: string | null): EditorTabId | null {
  const section = String(raw || '').trim()
  if (!section) return null
  if (section === 'identity') return 'basics'
  if (section === 'desktop-pool') return 'connectors'
  if (EDITOR_TABS.some((tab) => tab.id === section)) return section as EditorTabId
  return null
}

export interface AgentEditorProps {
  isOpen: boolean
  onClose: () => void
  agentId: string | null
  agentName?: string
  initialSection?: string
  initialRunId?: string
}

/**
 * Agent-scoped editor overlay (REQ-58 / REQ-124).
 *
 * Name, role with explanation, which catalog blueprint this seat uses,
 * kind-appropriate LLM override (disabled for remotes, CLI->model for CLIs,
 * profile->model for API).
 */
export default function AgentEditor({
  isOpen,
  onClose,
  agentId,
  agentName,
  initialSection,
  initialRunId,
}: AgentEditorProps) {
  const id = agentId || ''
  const toggleId = useId()
  const suggestionsToggleId = useId()
  const suggestionsCountId = useId()
  const autoSpeakId = useId()
  const { success, error: toastError } = useToast()
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [storefrontDescription, setStorefrontDescription] = useState('')
  const [profileTitle, setProfileTitle] = useState('')
  const [avatarShape, setAvatarShape] = useState<AvatarShape>(DEFAULT_AVATAR_SHAPE)
  const [avatarColor, setAvatarColor] = useState('')
  const [avatarColorError, setAvatarColorError] = useState<string | null>(null)
  const [avatarBodyShape, setAvatarBodyShape] = useState('')
  const [role, setRole] = useState<AgentRole>('default')
  // #532: agents wired to *use* this seat for its role (wire-up UI + diagram).
  const [wiredConsumers, setWiredConsumers] = useState<string[]>([])
  // Inbound relationships: edges where THIS seat is the consumer, not the
  // provider. Read through the same durable roleAssignments owner.
  const [inboundEdges, setInboundEdges] = useState<RoleConsumerEdge[]>([])
  // #1761: the Add search is transient UI, never persisted, and is bound to one
  // (seat, role) edge — see the reset effect below.
  const [wiringPickerOpen, setWiringPickerOpen] = useState(false)
  const [relationshipPickerOpen, setRelationshipPickerOpen] = useState(false)
  const [relationshipRole, setRelationshipRole] = useState<AgentRole>('suggestions')
  const [blueprintId, setBlueprintId] = useState('')
  const [llmOverride, setLlmOverride] = useState('')
  const [cliOverride, setCliOverride] = useState('')
  const [profileOverride, setProfileOverride] = useState('')
  // #1834 — the server home for the pair, and the only thing that persists it.
  // The two `*Override` states above are the selects' values; this owns the
  // acknowledged pair, so a rejected save can put them back rather than leaving
  // the control showing a value the server never took.
  const modelDefault = useAgentModelDefault(id)
  const [newChatPerTask, setNewChatPerTask] = useState(false)
  const [useSuggestions, setUseSuggestions] = useState(false)
  // #1742: how many chips this seat asks for. Kept beside the toggle it belongs
  // to and enabled whether or not the toggle is on, because the choice is a
  // saved preference for when chips are on - hiding it would lose the setting.
  const [suggestionsCount, setSuggestionsCount] = useState<number>(SUGGESTIONS_COUNT)
  const [commandAllowlist, setCommandAllowlist] = useState<CommandAllowlist>(
    EMPTY_COMMAND_ALLOWLIST,
  )
  const [starterPrompts, setStarterPrompts] = useState<string[]>([])
  const [starterPromptsSet, setStarterPromptsSet] = useState<boolean>(false)
  const [voiceBind, setVoiceBind] = useState<AgentVoiceBind>(EMPTY_VOICE_BIND)
  // #592: set the moment the user edits one of these fields; hydration skips
  // touched groups so a late settings fetch cannot overwrite in-progress edits.
  const seatTogglesTouchedRef = useRef(false)
  const voiceTouchedRef = useRef(false)
  const commandAllowlistTouchedRef = useRef(false)
  const starterPromptsTouchedRef = useRef(false)
  const profileTouchedRef = useRef(false)
  const [streamReplies, setStreamReplies] = useState<SeatStreamReplies>(null)
  const streamRepliesId = useId()
  const [savingSettings, setSavingSettings] = useState(false)
  const [boundRemoteId, setBoundRemoteId] = useState('')
  const [inferenceSeats, setInferenceSeats] = useState<InferenceSeat[]>([])
  const [avatarPrompt, setAvatarPrompt] = useState('')
  const [folder, setFolder] = useState('')
  const [folderError, setFolderError] = useState<string | null>(null)
  const [githubRepo, setGithubRepo] = useState('')
  const [repoError, setRepoError] = useState<string | null>(null)
  const [addingProfile, setAddingProfile] = useState(false)
  const [customRoles, setCustomRoles] = useState(() => loadCustomRoles())
  const [isCreateRoleModalOpen, setIsCreateRoleModalOpen] = useState(false)
  const [skillsExpanded, setSkillsExpanded] = useState(false)
  // #2564: Edit Agent always opens on Basics unless an explicit initialSection
  // deep-link is passed.
  const [activeTab, setActiveTab] = useState<EditorTabId>(
    () => normalizeEditorTab(initialSection) ?? 'basics',
  )
  const [routinesVisited, setRoutinesVisited] = useState<boolean>(
    () => normalizeEditorTab(initialSection) === 'routines',
  )
  const [focusedRunId, setFocusedRunId] = useState('')
  const [historyItems, setHistoryItems] = useState(() => loadDynamicSubagents())
  const mobileNavigation = useViewportTier() === 'mobile'
  const activeNavigationRef = useRef<HTMLElement | null>(null)
  const desktopAssignmentRef = useRef<HTMLElement | null>(null)
  // Opening the editor lands on its selected navigation control. Resizing
  // keeps the mounted form panels and does not steal focus from an edit.
  useEffect(() => {
    if (!isOpen) return
    if (initialSection === 'desktop-pool') desktopAssignmentRef.current?.focus()
    else activeNavigationRef.current?.focus()
  }, [isOpen, id, initialSection])
  const selectTab = (next: EditorTabId) => {
    setActiveTab(next)
    if (next === 'routines') setRoutinesVisited(true)
    if (next !== 'subagents') setFocusedRunId('')
    try {
      sessionStorage.setItem(EDITOR_TAB_STORAGE_KEY, next)
    } catch {
      /* storage unavailable */
    }
  }

  useEffect(() => {
    const refresh = () => setHistoryItems(loadDynamicSubagents())
    window.addEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, refresh)
    return () => window.removeEventListener(DYNAMIC_SUBAGENT_SPAWNED_EVENT, refresh)
  }, [])

  const showSubagentsTab = shouldShowSubagentsEditorTab(role, id, historyItems)
  const editorTabs = useMemo(
    () => EDITOR_TABS.filter((tab) => tab.id !== 'subagents' || showSubagentsTab),
    [showSubagentsTab],
  )

  useEffect(() => {
    if (!isOpen) {
      setFocusedRunId('')
      setRoutinesVisited(false)
      return
    }
    const normalized = normalizeEditorTab(initialSection)
    const run = String(initialRunId || '').trim()
    if (normalized === 'subagents') {
      setActiveTab('subagents')
      setFocusedRunId(run)
      try {
        sessionStorage.setItem(EDITOR_TAB_STORAGE_KEY, 'subagents')
      } catch {
        /* storage unavailable */
      }
      return
    }
    if (normalized) {
      selectTab(normalized)
      return
    }
    selectTab('basics')
  }, [isOpen, id, initialSection, initialRunId])

  useEffect(() => {
    if (activeTab === 'subagents' && !showSubagentsTab) {
      selectTab('basics')
    }
  }, [activeTab, showSubagentsTab])

  const handleTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
    tabs: readonly { id: EditorTabId; label: string }[],
  ) => {
    if (
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
    ) return
    let nextIndex: number
    switch (event.key) {
      case 'ArrowDown':
        nextIndex = (index + 1) % tabs.length
        break
      case 'ArrowUp':
        nextIndex = (index - 1 + tabs.length) % tabs.length
        break
      case 'Home':
        nextIndex = 0
        break
      case 'End':
        nextIndex = tabs.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    const next = tabs[nextIndex]
    if (!next) return
    selectTab(next.id)
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`#agent-editor-tab-${next.id}`)?.focus()
  }

  useEffect(() => {
    const handleCustomRoles = () => setCustomRoles(loadCustomRoles())
    window.addEventListener(CUSTOM_ROLES_UPDATED_EVENT, handleCustomRoles)
    return () => window.removeEventListener(CUSTOM_ROLES_UPDATED_EVENT, handleCustomRoles)
  }, [])

  // #532: wire-ups may change from another editor instance / ChatPage pills.
  useEffect(() => {
    const sync = () => {
      if (id && isOpen) {
        setWiredConsumers(loadRoleConsumers(id, role))
        setInboundEdges(loadConsumerEdges(id))
      }
    }
    window.addEventListener(ROLE_CONSUMERS_CHANGED_EVENT, sync)
    return () => window.removeEventListener(ROLE_CONSUMERS_CHANGED_EVENT, sync)
  }, [id, isOpen, role])

  // #1761: the Add picker searches the candidates for ONE (seat, role) edge, so
  // leaving that edge has to dismiss it. A role change and a seat change both
  // re-point the panel at different persisted wiring; an open palette would keep
  // showing the previous edge's candidate list — including seats already wired
  // on the new edge, which `onPick` would then double-wire. The picker's own
  // query and active row go with the unmount. Closing is also what lets
  // `OverlayFocusTrap` return focus, so the trigger the operator pressed is the
  // element they get back.
  useEffect(() => {
    setWiringPickerOpen(false)
    setRelationshipPickerOpen(false)
  }, [id, role, isOpen])

const handleRoleSelect = (val: string) => {
    if (val === '__new_role__') {
      setIsCreateRoleModalOpen(true)
      return
    }
    persistRole(val as AgentRole)
  }

  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    enabled: isOpen,
    retry: 1,
  })

  const catalog = useMemo(
    () => assignableBlueprints(exampleRoleAgents(blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS)),
    [blueprintsQuery.data],
  )

  const blueprintStatus: 'loading' | 'error' | 'ready' = !isOpen
    ? 'loading'
    : blueprintsQuery.isError
      ? 'error'
      : blueprintsQuery.isSuccess
        ? 'ready'
        : 'loading'
  // #532: friendly seat label for the role diagram / checkbox rows.
  const labelFor = (seatId: string): string => {
    if (!seatId) return ''
    const edited = loadAgentEdit(seatId).name
    if (edited) return edited
    const row = catalog.find((item) => item.id === seatId)
    return row?.name || seatId
  }
  const relationshipProviders = useMemo(() =>
    assignableBlueprints(blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS).flatMap((item) => {
      const providerRole = normalizeAgentRole(item.role)
      const kind = classifyAgentKind(item.id, item.seat_kind || item.kind)
      if (item.id === id || item.id === 'cli_agent' || item.installed !== true ||
        item.compiled === false || item.seat_listed === false || item.chat_ready === false ||
        (kind !== 'api' && kind !== 'blueprint') || item.tags?.includes('cli') || item.tags?.includes('remote') ||
        providerRole === 'default' || (providerRole === 'suggestions' && isSupportAgent(item))) return []
      return [{ id: item.id, label: item.name || item.id, role: providerRole }]
    }), [blueprintsQuery.data, id])
  const relationshipRoles = Array.from(new Set<AgentRole>(['suggestions', ...relationshipProviders.map((item) => item.role)]))
  const relationshipOptions = relationshipProviders.filter((item) =>
    item.role === relationshipRole &&
    !inboundEdges.some((edge) => edge.providerId === item.id && edge.role === item.role),
  )
  const removeInboundEdge = (edge: RoleConsumerEdge) => {
    // Remove ONLY this consumer from this exact (provider, role) edge. The
    // remaining consumer ids and every other role token on the provider stay.
    if (edge.consumerId !== id || id === 'cli_agent') return
    const remaining = loadRoleConsumers(edge.providerId, edge.role).filter(
      (consumerId) => consumerId !== id,
    )
    saveRoleConsumers(edge.providerId, edge.role, remaining)
    if (id) setInboundEdges(loadConsumerEdges(id))
  }

  const openGroupChat = (peerId?: string) => {
    if (!id || id === 'cli_agent') return
    onClose()
    openTeamComposer({ memberIds: peerId ? [id, peerId] : [id] })
  }

  // #527: a blueprint that declares ≥2 openai-agents personas gets one
  // avatar picker per persona (single-persona seats have nothing to switch).
  // D6: the persona roster only exists for swarm blueprints. The seat id is
  // used as a fallback recipe id, so the generic API gateway (`api_agent`)
  // must not fire `GET /v1/blueprints/api_agent/personas` — it has no source
  // and would 404 on every editor open. Skip the fetch for those ids.
  const editorRecipeId = blueprintId || id
  const personasQuery = useQuery({
    queryKey: ['blueprint-personas', editorRecipeId],
    queryFn: () => fetchBlueprintPersonas(editorRecipeId),
    enabled: Boolean(editorRecipeId) && isOpen && !isApiBlueprintId(editorRecipeId),
    retry: 1,
  })
  const declaredPersonas = useMemo(() => {
    const list = personasQuery.data?.personas ?? []
    return list.length >= 2 ? list : []
  }, [personasQuery.data])
  const cliQuery = useQuery({
    queryKey: ['cli-agents'],
    queryFn: fetchCliAgents,
    enabled: isOpen,
    retry: 1,
  })

  const agent = catalog.find((item) => item.id === id)
  const cliSeat = cliQuery.data?.rail?.find((row) => row.id === id)
  const concreteCli = cliSeat?.cli || cliQuery.data?.known?.find((cli) => id === `${cli}_agent`)
  const catalogName = agentName?.trim() ||
    (agent ? agentLabel({ id: agent.id, name: agent.name }) : cliSeat?.name || id)
  const title = id ? `Edit ${catalogName}` : 'Edit agent'

  const agentKind = useMemo(() => {
    if (!id) return 'api'
    if (concreteCli) return 'cli'
    const lowerId = id.toLowerCase()
    if (lowerId.startsWith('remote-') || agent?.tags?.includes('remote') || lowerId.includes('remote')) {
      return 'remote'
    }
    if (
      lowerId.startsWith('cli-') ||
      isCliBlueprintId(id) ||
      agent?.tags?.includes('cli') ||
      lowerId.includes('cli')
    ) {
      return 'cli'
    }
    return sessionKindForAgent({ id, tags: agent?.tags })
  }, [id, agent, concreteCli])

  /* #1706 D.14/D.15 — a team or a dedicated chat cannot be assigned a role,
   * so the editor must not offer the field. The pill already refuses to render
   * a badge in those modes (`agentPillLabels`), and the API already rejects
   * the write (`validate_role_for_kind`); this asks the ONE FE decision point
   * so the three cannot drift. The reason string is rendered, not implied. */
  const roleAvailability = useMemo(
    () => roleEditableForSeat(id, agentKind),
    [id, agentKind],
  )

  /* Which seat, if any, already holds a singleton role. Server state — the
   * blueprint rows the editor already loads carry each seat's role — so this
   * is a read, not a local guess. Excludes this seat, which is what lets the
   * incumbent keep showing the role it already has. */
  const primaryTakenBy = useMemo(
    () => primaryRoleTakenBy(blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS, id),
    [blueprintsQuery.data, id],
  )
  const primaryUnavailableReason = roleSingletonReason('primary', primaryTakenBy)

  const allRoleOptions = useMemo(() => {
    // `ROLE_OPTIONS` is the whole offer: retired roles are simply not in it,
    // and a custom role cannot collide with one because `/v1/roles/` rejects
    // canonical slugs. No second "is it retired?" filter — one list, one job.
    const options: { value: string; label: string }[] = [
      ...ROLE_OPTIONS,
      { value: 'advisor', label: 'advisor' },
    ]
    for (const cr of customRoles) {
      if (!options.some((o) => o.value === cr.name)) {
        options.push({ value: cr.name, label: cr.label || cr.name })
      }
    }
    // #853: the support option only renders for API-kind seats — hide rather
    // than disable so the picker never advertises a broken configuration.
    // #1706: the filter is the single FE rule, not a second `role === 'support'`
    // test, so it cannot drift from `roleAllowedOnSeatKind`'s other callers.
    const offered = options.filter((option) =>
      roleAllowedOnSeatKind(option.value, roleAvailability.seatKind),
    )
    // A seat that already carries a *retired* role keeps it listed, marked.
    // `ROLE_OPTIONS` no longer contains it, so without this the select falls
    // back to Worker and shows the operator a seat's role as something it is
    // not — the exact silent re-labelling retirement exists to avoid. Marked
    // rather than hidden so the honest state and the offer are distinguishable.
    const current = normalizeAgentRole(role)
    if (isRetiredRole(current) && !offered.some((o) => o.value === current)) {
      offered.unshift({ value: current, label: `${roleBadgeLabel(current) || current} (retired)` })
    }
    return offered
  }, [customRoles, roleAvailability.seatKind, role])

  const activeCli = cliOverride || concreteCli || cliQuery.data?.clis?.[0] || ''

  const cliModelsQuery = useQuery({
    queryKey: ['cli-models', activeCli],
    queryFn: () => (activeCli ? fetchCliModels(activeCli) : Promise.resolve({ cli: '', models: [] })),
    enabled: Boolean(isOpen && agentKind === 'cli' && activeCli),
    retry: 1,
    // #612: the per-CLI probe is expensive; reuse the cached list across
    // re-opens (backend also TTL-caches per CLI in swarm.core.cli_models).
    staleTime: 5 * 60 * 1000,
  })

  const llmProfilesQuery = useQuery({
    queryKey: ['llm-profiles'],
    queryFn: fetchLlmProfiles,
    enabled: isOpen,
    retry: 1,
  })

  const remotesQuery = useQuery({
    queryKey: ['remotes-list'],
    queryFn: fetchRemotes,
    enabled: isOpen,
    retry: 1,
  })

  const imageGenQuery = useQuery({
    queryKey: ['image-gen-settings'],
    queryFn: () => fetchImageGenSettings(false),
    enabled: isOpen,
    retry: 1,
  })
  const imageGen = parseImageGenSettings(imageGenQuery.data)
  const canGenerateAvatar = isImageGenConfigured(imageGen)
  const remotesCatalog = remotesListForSelect(
    remotesQuery.data,
    null,
    boundRemoteId ? loadAgentRemoteBinding(id) : null,
  )
  const configuredRemoteRows = configuredRemotes(remotesCatalog).filter((remote) => isSendEligible(remote))

  const catalogAgentIds = useMemo(
    () => new Set(catalog.map((item) => item.id.toLowerCase())),
    [catalog],
  )

  const availableClis = useMemo(() => {
    return (cliQuery.data?.clis ?? []).filter((c) => !catalogAgentIds.has(c.toLowerCase()))
  }, [cliQuery.data, catalogAgentIds])

  const cliModelOptions = useMemo(
    () => cliModelOptionsFor(cliModelsQuery.data),
    [cliModelsQuery.data],
  )

  const availableCliModels = useMemo(() => {
    return cliModelOptions.models.filter((m) => !catalogAgentIds.has(m.toLowerCase()))
  }, [cliModelOptions.models, catalogAgentIds])

  const availableApiModels = useMemo(() => {
    return apiModelOptionsFromProfiles(llmProfilesQuery.data?.profiles, [
      llmProfilesQuery.data?.default_llm_profile ?? '',
    ]).filter((row) => !catalogAgentIds.has(row.id.toLowerCase()))
  }, [llmProfilesQuery.data, catalogAgentIds])

  /**
   * #1819 — the catalogue rows each seat kind offers.
   *
   * The ids come from the *same* two memos the `<select>`s were built from, so the
   * catalog cannot offer anything the old control did not, and cannot stop
   * offering something it did. What it adds is the row's owner (the profile's
   * recorded `provider` / `owned_by`) and its declared traits, which is what lets
   * one vendor grouping and one declared-capability badge exist without a second
   * algorithm: `modelSearch.ts` still decides every group.
   *
   * The CLI's warning is the backend's own classification and is not an error
   * state — it says "this is what I could probe", which is a different claim from
   * "the request failed", so it rides the query's `warning` row rather than
   * turning the catalog into an error.
   */
  const cliModelRows = useMemo(
    () => cliCatalogueRows(availableCliModels),
    [availableCliModels],
  )
  const apiModelRows = useMemo(
    () =>
      catalogueRows({
        profiles: llmProfilesQuery.data?.profiles,
        extraIds: [llmProfilesQuery.data?.default_llm_profile ?? ''],
        excludedIds: [...catalogAgentIds],
      }),
    [llmProfilesQuery.data, catalogAgentIds],
  )

  /**
   * #1819 — "the profile this seat names is not one the server offers".
   *
   * The distinct failure the REQ asks for. A seat whose `default_model_provider`
   * names a profile that has been removed has nothing to enumerate, and saying
   * "no models configured" would blame the operator for a dangling reference.
   * `''` is the inherit case and is never unavailable: with no profile chosen the
   * seat routes through the installation default, which is a real answer.
   */
  const apiProviderUnavailable = useMemo(() => {
    const chosen = profileOverride.trim()
    if (!chosen) return false
    return !(llmProfilesQuery.data?.profiles ?? []).some((profile) => profile.id === chosen)
  }, [profileOverride, llmProfilesQuery.data])

  // #1819/#1833 — favourites, recency and collapsed groups. All three are
  // per-operator preferences; none is ever a routing input: `onChoose` above is
  // the only thing that changes where a seat routes. Since #1833 the favourites
  // and the collapsed set live in `/v1/preferences/` (per operator, per browser,
  // durable) with `localStorage` as the cache — see `modelFavourites` for why the
  // old browser-only store was never going to satisfy "per user, not global".
  const vendorCatalog = useVendorCatalog()
  const [favouriteIds, setFavouriteIds] = useState<string[]>([])
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([])
  useEffect(() => {
    if (!isOpen) return
    // The cache first, so the panel is never blank while the request is out, then
    // the server's answer, which wins whenever it has one.
    setFavouriteIds(readModelFavourites().ids)
    const sync = () => setFavouriteIds(readModelFavourites().ids)
    const adopt = (event: Event) => {
      adoptServerFavourites((event as CustomEvent).detail)
      sync()
    }
    void hydrateModelFavourites().then((next) => setFavouriteIds(next.ids))
    void readCollapsedGroups().then((names) => setCollapsedGroups(names))
    window.addEventListener(MODEL_FAVOURITES_EVENT, sync)
    window.addEventListener('storage', sync)
    // A second client writing a pin lands here without a poll: `saveUserPrefs`
    // dispatches this with the server's own payload.
    window.addEventListener(USER_PREFS_CHANGED_EVENT, adopt)
    return () => {
      window.removeEventListener(MODEL_FAVOURITES_EVENT, sync)
      window.removeEventListener('storage', sync)
      window.removeEventListener(USER_PREFS_CHANGED_EVENT, adopt)
    }
  }, [isOpen])
  const modelCatalogueChrome = useMemo(
    () => ({
      vendorCatalog,
      favourites: {
        ids: favouriteIds,
        onToggle: (modelId: string) => {
          const next = toggledFavourites(readModelFavourites(), modelId)
          setFavouriteIds(next.ids)
          void writeModelFavourites(next)
        },
      },
      collapsedIds: collapsedGroups,
      onToggleCollapsed: (groupName: string) => {
        const next = toggledCollapsedGroups(collapsedGroups, groupName)
        setCollapsedGroups(next)
        void writeCollapsedGroups(next)
      },
      // #1833 — the one capability requirement this tree can actually answer.
      // A seat with plugin/MCP tool grants on it is expected to call tools, and
      // `chatPluginTools` is already the owner of that list. There is no
      // equivalent durable record that a seat needs to *see* an image or to
      // *cite*, so `vision` and `citations` are never required here on the
      // strength of a model name or a vendor — guessing them would be the
      // optimistic default the REQ forbids. See the report's assumption A-1833-3.
      requiredCapabilities: loadEnabledPluginToolIds(id).length > 0 ? (['tools'] as const) : [],
    }),
    [favouriteIds, collapsedGroups, vendorCatalog, id],
  )

  useEffect(() => {
    profileTouchedRef.current = false
    modelDefault.reset()
  }, [isOpen, id, modelDefault.reset])

  useEffect(() => {
    if (!isOpen || !id) return
    const edit = loadAgentEdit(id)
    const catalogAgent = exampleRoleAgents(blueprintsQuery.data?.data ?? []).find(
      (item) => item.id === id,
    )
    setName(edit.name || catalogAgent?.name || agentName?.trim() || id)
    const resolvedRole = edit.role || agentRole({ id, name: catalogAgent?.name, role: catalogAgent?.role })
    setRole(resolvedRole)
    setWiredConsumers(loadRoleConsumers(id, resolvedRole))
    setInboundEdges(loadConsumerEdges(id))
    setBlueprintId(edit.blueprintId || id)
    setLlmOverride(edit.llmOverride || '')
    setCliOverride(edit.cliOverride || '')
    setProfileOverride(edit.profileOverride || '')
    setBoundRemoteId(loadAgentRemoteBinding(id)?.id || '')
    setInferenceSeats(loadInferenceList(id))
    setFolder((edit.folder || '').trim())
    setFolderError(null)
    setGithubRepo(edit.githubRepo || '')
    setRepoError(null)
    const catalogNameForPrompt = catalogAgent?.name || id
    const roleForPrompt = edit.role || agentRole({ id, name: catalogAgent?.name, role: catalogAgent?.role })
    setAvatarPrompt(defaultAvatarPrompt(edit.name || catalogNameForPrompt, roleForPrompt))

    let cancelled = false
    ;(async () => {
      const [settings, profile] = await Promise.all([
        fetchAgentSettings(id),
        fetchAgentProfile(id),
      ])
      if (!cancelled) {
        // #592: hydration never clobbers an edit the user already made. The
        // fetch (and a late `blueprintsQuery.data`) can resolve *after* the
        // user toggled/typed — server defaults must not win over them.
        if (!seatTogglesTouchedRef.current) {
          setNewChatPerTask(settings.new_chat_per_task)
          setUseSuggestions(settings.use_suggestions)
          setSuggestionsCount(settings.suggestions_count)
        }
        if (!voiceTouchedRef.current) {
          setVoiceBind(parseVoiceBind(settings))
        }
        if (!commandAllowlistTouchedRef.current) {
          setCommandAllowlist(parseCommandAllowlist(settings.command_allowlist))
        }
        if (!starterPromptsTouchedRef.current) {
          setStarterPrompts(settings.starter_prompts)
          setStarterPromptsSet(settings.starter_prompts_set)
        }
        if (!profileTouchedRef.current) {
          applyHydratedProfile(profile.profile, {
            catalogName: catalogAgent?.name || id,
            editName: edit.name,
          })
        }
        setStreamReplies(loadSeatStreamReplies(id))
        if (!edit.folder?.trim() && settings.folder?.trim()) {
          setFolder(settings.folder.trim())
        }
        // #1834 — server truth first. When the home holds a pair, the two
        // legacy local stores are caches and must not win. When the home is
        // empty, the browser's pick is promoted up ONCE and then adopted as the
        // explicit default, which is what stops the legacy stores from staying a
        // source of truth only one browser can see.
        const settled = await modelDefault.hydrate(
          settings,
          llmProfilesQuery.data?.default_llm_profile ?? '',
        )
        if (!cancelled && settled) {
          setProfileOverride(settled.provider)
          setLlmOverride(settled.model)
        }
        // After the form has taken the server profile. A leftover local shape
        // must not mark the form touched first, or this fetch's name, colour
        // and description never land. The write itself has to reject on
        // failure: the shared patch helper swallows that, and a swallowed
        // failure would latch the migration and drop the only copy.
        if (!cancelled) {
          try {
            await migrateLocalBodyShapeToProfile(
              id,
              async (shape) => {
                profileTouchedRef.current = true
                await saveAgentProfile(id, { avatar_body_shape: shape })
              },
              profile.profile.avatar_body_shape,
            )
            if (!cancelled) {
              const saved = peekAgentProfile(id)?.avatar_body_shape
              if (isAvatarBodyShape(saved)) setAvatarBodyShape(saved)
            }
          } catch (err) {
            if (!cancelled) {
              toastError(
                'Could not save profile',
                err instanceof Error ? err.message : 'Profile save failed.',
              )
            }
          }
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [isOpen, id, agentName, blueprintsQuery.data])

  const handleToggleNewChat = async (next: boolean) => {
    seatTogglesTouchedRef.current = true
    setNewChatPerTask(next)
    if (!id) return
    setSavingSettings(true)
    try {
      await saveAgentSettings(id, { new_chat_per_task: next })
    } finally {
      setSavingSettings(false)
    }
  }

  const handleToggleSuggestions = async (next: boolean) => {
    seatTogglesTouchedRef.current = true
    setUseSuggestions(next)
    if (!id) return
    setSavingSettings(true)
    try {
      await saveAgentSettings(id, { use_suggestions: next })
    } finally {
      setSavingSettings(false)
    }
  }

  // #1742: one PATCH of one key. The server clamps into the contract and
  // returns the row it actually stored; a rejected save leaves the control
  // showing what was asked for, exactly as the toggle above does, so the
  // difference is a failure the operator can see rather than a silent
  // divergence between the picker and the store.
  const handleSuggestionsCount = async (next: number) => {
    seatTogglesTouchedRef.current = true
    setSuggestionsCount(next)
    if (!id) return
    setSavingSettings(true)
    try {
      await saveAgentSettings(id, { suggestions_count: next })
    } finally {
      setSavingSettings(false)
    }
  }

  const persistStarterPrompts = async (next: string[] | null) => {
    starterPromptsTouchedRef.current = true
    if (next === null) { setStarterPrompts([]); setStarterPromptsSet(false) }
    else { setStarterPrompts(next); setStarterPromptsSet(true) }
    if (!id) return
    setSavingSettings(true)
    try {
      const saved = await saveAgentSettings(id, { starter_prompts: next })
      setStarterPrompts(saved.starter_prompts)
      setStarterPromptsSet(saved.starter_prompts_set)
    } finally { setSavingSettings(false) }
  }

  const persistCommandAllowlist = async (next: CommandAllowlist) => {
    commandAllowlistTouchedRef.current = true
    setCommandAllowlist(next)
    if (!id) return
    setSavingSettings(true)
    try {
      await saveAgentSettings(id, { command_allowlist: next })
    } finally {
      setSavingSettings(false)
    }
  }

  const persistVoicePatch = async (patch: Partial<AgentVoiceBind>) => {
    voiceTouchedRef.current = true
    setVoiceBind((prev) => ({ ...prev, ...patch }))
    if (!id) return
    setSavingSettings(true)
    try {
      await saveAgentSettings(id, patch)
    } finally {
      setSavingSettings(false)
    }
  }

  /**
   * #1834 — the one write path for the per-agent default model.
   *
   * `saveAgentEdit` stays in the loop for `llmOverride` / `profileOverride`
   * because the local bag is still a read cache that several other surfaces
   * (the sidepane, the ladder's `edits` rung) consult. What changed is that it
   * is no longer the only one: `modelDefault.choose` PATCHes
   * `/v1/agents/<id>/settings/`, which is the home every browser reads.
   *
   * `settled === null` means a newer choice owns these controls — the late
   * handler must not write over it, which is the whole reason the hook returns
   * the pair rather than exposing state.
   */
  const persistModelDefault = async (next: { provider?: string; model?: string }) => {
    const settled = await modelDefault.choose(next)
    if (!settled) return
    setProfileOverride(settled.provider)
    setLlmOverride(settled.model)
    // Mirror the pair into the legacy bag only once the server has taken it, so
    // a rejected save cannot leave a cache that disagrees with the home.
    saveAgentEdit(id, {
      llmOverride: settled.model,
      profileOverride: settled.provider,
    })
  }

  /**
   * #1834 — provenance, as a small line rather than a paragraph.
   *
   * "Explicit" and "inherits" are different states, and the paragraph above
   * already states the inherited value; without this the operator cannot tell
   * a value they chose from a fallback wearing the same control. `aria-live`
   * because it changes as a consequence of their own action, and a save that did
   * not land is exactly the thing they need announced.
   *
   * Colour comes from the existing `text-*` theme utilities, so it is legible in
   * both schemes without a second palette.
   */
  const renderModelDefaultProvenance = () => {
    if (modelDefault.error) {
      return (
        <p
          className="text-xs text-error mt-0.5"
          data-testid="model-default-provenance"
          role="status"
          aria-live="polite"
        >
          Not saved — still {modelDefault.value.model || 'inheriting the installation default'}
        </p>
      )
    }
    const explicit = Boolean(modelDefault.value.model)
    return (
      <p
        className={`text-xs mt-0.5 ${explicit ? 'text-base-content/70' : 'text-base-content/50'}`}
        data-testid="model-default-provenance"
        data-provenance={explicit ? 'explicit' : 'inherited'}
        role="status"
        aria-live="polite"
      >
        {explicit
          ? `Default model set for this agent: ${modelDefault.value.model}`
          : 'Not set — inherits the provider default'}
      </p>
    )
  }

  const persistBlueprint = (nextId: string) => {
    setBlueprintId(nextId)
    const picked = catalog.find((item) => item.id === nextId)
    const next = applyBlueprintAssignment(id, {
      id: nextId,
      role: picked?.role,
      workflow: picked?.workflow,
    })
    if (!next.roleOverridden) {
      setRole(next.role || 'default')
    }
  }

  const applyHydratedProfile = (
    profile: AgentProfile,
    opts: { catalogName: string; editName?: string },
  ) => {
    if (profile.display_name.trim()) {
      setName(profile.display_name)
      saveAgentEdit(id, { name: profile.display_name })
    } else if (!opts.editName) {
      setName(opts.catalogName)
    }
    setStorefrontDescription(profile.description)
    setProfileTitle(profile.title)
    setAvatarShape(profile.avatar_shape || DEFAULT_AVATAR_SHAPE)
    setAvatarColor(profile.avatar_color)
    setAvatarColorError(null)
    setAvatarBodyShape(profile.avatar_body_shape || '')
  }

  const persistProfilePatch = async (patch: Partial<AgentProfile>) => {
    if (!id) return
    profileTouchedRef.current = true
    setSavingSettings(true)
    try {
      await saveAgentProfile(id, patch)
    } catch (err) {
      toastError(
        'Could not save profile',
        err instanceof Error ? err.message : 'Profile save failed.',
      )
    } finally {
      setSavingSettings(false)
    }
  }

  /* ---- #1677 click-to-edit fields ------------------------------------
     These three are now committed through `InlineEditText`, which waits for
     the write and keeps the editor open if it fails. That forces the ordering
     rule the old per-keystroke handlers got wrong: the local value is adopted
     ONLY after the server accepted it. Optimistically setting `name` and then
     firing a patch meant a rejected write left the whole editor (and the
     rail/header rename) showing a value that was never stored. Here a rejection
     propagates to the inline editor, which surfaces the reason and leaves
     `name`/`profileTitle`/`storefrontDescription` exactly where they were. */
  const commitDisplayName = async (next: string) => {
    if (!id) return
    profileTouchedRef.current = true
    setSavingSettings(true)
    try {
      await saveAgentProfile(id, { display_name: next })
      setName(next)
      // The navbar/rail rename is local chrome; it is only written once the
      // profile write has actually landed.
      saveAgentEdit(id, { name: next })
    } finally {
      setSavingSettings(false)
    }
  }

  const commitDescription = async (next: string) => {
    if (!id) return
    profileTouchedRef.current = true
    setSavingSettings(true)
    try {
      await saveAgentProfile(id, { description: next })
      setStorefrontDescription(next)
    } finally {
      setSavingSettings(false)
    }
  }

  const commitTitle = async (next: string) => {
    if (!id) return
    profileTouchedRef.current = true
    setSavingSettings(true)
    try {
      await saveAgentProfile(id, { title: next })
      setProfileTitle(next)
    } finally {
      setSavingSettings(false)
    }
  }

  const persistAvatarShape = (next: AvatarShape) => {
    setAvatarShape(next)
    void persistProfilePatch({ avatar_shape: next })
  }

  const persistAvatarColor = (next: string) => {
    const trimmed = next.trim()
    if (!trimmed) {
      setAvatarColor('')
      setAvatarColorError(null)
      void persistProfilePatch({ avatar_color: '' })
      return
    }
    try {
      const normalized = normalizeAvatarColor(trimmed)
      setAvatarColor(normalized)
      setAvatarColorError(null)
      void persistProfilePatch({ avatar_color: normalized })
    } catch (err) {
      setAvatarColor(trimmed)
      setAvatarColorError(err instanceof Error ? err.message : 'Invalid color.')
    }
  }

  const persistAvatarBodyShape = (next: AvatarBodyShape | null) => {
    setAvatarBodyShape(next ?? '')
    void persistProfilePatch({ avatar_body_shape: next ?? '' })
  }

  const resetAvatarLook = () => {
    setAvatarColor('')
    setAvatarColorError(null)
    setAvatarBodyShape('')
    void persistProfilePatch({ avatar_color: '', avatar_body_shape: '' })
  }

  const applyImportedPack = async (pack: { profile: AgentProfile }) => {
    if (!id) return
    profileTouchedRef.current = true
    const next = pack.profile || defaultProfile()
    setName(next.display_name || name)
    setStorefrontDescription(next.description)
    setProfileTitle(next.title)
    setAvatarShape(next.avatar_shape || DEFAULT_AVATAR_SHAPE)
    setAvatarColor(next.avatar_color)
    setAvatarColorError(null)
    setAvatarBodyShape(next.avatar_body_shape || '')
    if (next.display_name.trim()) saveAgentEdit(id, { name: next.display_name })
    await replaceAgentProfile(id, next)
  }

  const persistRole = (next: AgentRole) => {
    // #853 / #1706 D.16 — one guard for the whole rule. #853: 'support' is
    // exclusive to API-kind seats (structured function-calling hooks that
    // CLI/remote seats lack). #1706: a team or a chat carries no role at all.
    // Bailing here means the local store is never written with a role the
    // backend would reject, so the editor and the API cannot disagree even if
    // this handler is reached by a path that forgot to hide the field.
    if (!roleAllowedOnSeatKind(next, roleAvailability.seatKind)) {
      toastError(
        'Role unavailable',
        roleAvailability.editable
          ? 'Support role is exclusively available to API agents'
          : ROLE_FIELD_UNAVAILABLE_REASON,
      )
      return
    }
    // Primary (OS Bot) is a singleton. The server refuses a second holder; the
    // same refusal happens here first so the local store is never written with a
    // role the API would reject, and so the operator is told *which* seat holds
    // it instead of meeting a bare 400 later.
    const singletonTakenBy = isSingletonRole(next)
      ? primaryRoleTakenBy(blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS, id)
      : null
    const singletonReason = roleSingletonReason(next, singletonTakenBy)
    if (singletonReason) {
      toastError('Role unavailable', singletonReason)
      return
    }
    setRole(next)
    saveAgentEdit(id, { role: next, roleOverridden: true })
    // The badge is only this browser's opinion until the server has it too:
    // `saveAgentEdit` writes localStorage, so a second client, the TUI or a
    // fresh profile read no badge at all. The profile is the durable role
    // owner, and `GET /v1/agents/` now reads it, so one write reaches every
    // interface. A failure here must not claim success, so it reports.
    void persistProfilePatch({ role: next === 'default' ? '' : next })
    if (id) setWiredConsumers(loadRoleConsumers(id, next))
    setAvatarPrompt((current) => {
      const derived = defaultAvatarPrompt(name || catalogName, next)
      if (!current.trim() || current === defaultAvatarPrompt(name || catalogName, role)) {
        return derived
      }
      return current
    })
  }

  const generateAvatar = useMutation({
    mutationFn: () =>
      generateAgentAvatar(id, {
        prompt: avatarPrompt.trim() || defaultAvatarPrompt(name || catalogName, role),
        name: name || catalogName,
        role,
      }),
    onSuccess: (result) => {
      rememberGeneratedAvatar(id, result.avatar_path)
      void persistProfilePatch({ avatar_path: result.avatar_path })
      void queryClient.invalidateQueries({ queryKey: ['image-gen-settings'] })
      void queryClient.invalidateQueries({ queryKey: ['blueprints'] })
      success('Avatar generated', 'Still image stored for this agent.')
    },
    onError: (err: Error) => {
      toastError('Could not generate avatar', err.message)
    },
  })

  const openImageGenSettings = () => {
    onClose()
    openSettingsSheet({ section: 'image-gen' })
  }

  const persistInference = (next: InferenceSeat[]) => {
    setInferenceSeats(next)
    saveInferenceList(id, next)
  }

  const inferenceCatalog = useMemo<InferenceCatalogOption[]>(() => {
    const rows: InferenceCatalogOption[] = []
    const profiles = llmProfilesQuery.data?.profiles ?? []
    if (profiles.length) {
      for (const p of profiles) {
        rows.push({ id: p.id, kind: 'llm', label: p.name || p.id })
      }
    } else {
      for (const id of ['orchestration', 'auxiliary', 'delegation']) {
        rows.push({ id, kind: 'llm', label: id })
      }
    }
    for (const cli of cliQuery.data?.clis ?? []) {
      rows.push({ id: cli, kind: 'cli', label: cli })
    }
    for (const remote of configuredRemoteRows) {
      rows.push({
        id: remote.id,
        kind: 'remote',
        label: remote.label || remote.id,
      })
    }
    return rows
  }, [llmProfilesQuery.data, cliQuery.data, configuredRemoteRows])

  const defaultInferenceLabel =
    llmProfilesQuery.data?.default_llm_profile || 'orchestration'

  const openBlueprintInSettings = () => {
    const assigned = assignedBlueprintId(id) || blueprintId || id
    onClose()
    openSettingsSheet({ section: 'blueprint', blueprintId: assigned })
  }

  const recipeId = blueprintId || id
  const assignedRecipe = catalog.find((item) => item.id === recipeId)
  const nameMatchesRecipe = displayNameMatchesBlueprint(
    name,
    recipeId,
    assignedRecipe?.name,
  )

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      placement="end"
      size="lg"
      className="os-agent-editor-modal flex min-h-0 min-w-0 flex-col"
    >
      <div
        id="os-agent-editor"
        className={`flex min-h-0 min-w-0 flex-1 gap-4 ${mobileNavigation ? 'flex-col' : ''}`}
        data-testid="os-agent-editor"
        data-agent-id={id || undefined}
      >
        {mobileNavigation ? (
          <Select
            label="Agent settings section"
            value={activeTab}
            ref={(node) => { activeNavigationRef.current = node }}
            aria-controls={`agent-editor-panel-${activeTab}`}
            onChange={(event) => selectTab(event.target.value as EditorTabId)}
          >
            {editorTabs.map(tab => <option key={tab.id} value={tab.id}>{tab.label}</option>)}
          </Select>
        ) : (
          <div
            className="flex w-40 shrink-0 flex-col gap-1 overflow-y-auto overflow-x-hidden border-r border-base-300 pr-2"
            role="tablist"
            aria-orientation="vertical"
            data-testid="agent-editor-tabs"
          >
            {editorTabs.map((tab, index) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`agent-editor-tab-${tab.id}`}
                ref={tab.id === activeTab ? (node) => { activeNavigationRef.current = node } : undefined}
                aria-selected={activeTab === tab.id}
                aria-controls={`agent-editor-panel-${tab.id}`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className={`rounded-md px-3 py-2 text-left text-sm ${
                  activeTab === tab.id
                    ? 'bg-base-200 font-semibold'
                    : 'text-base-content/70 hover:bg-base-200/50'
                }`}
                onClick={() => selectTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index, editorTabs)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        <div className="os-agent-editor-panels min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden pr-1">
        <p className="text-sm text-base-content/70">
          This pane is only about this agent. Blueprint picks a catalog recipe
          for this seat — it is not Settings.
        </p>

        <div
          role="tabpanel"
          id="agent-editor-panel-basics"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-basics'}
          aria-label={mobileNavigation ? 'Basics' : undefined}
          hidden={activeTab !== 'basics' ? true : undefined}
          className="space-y-4"
          data-testid="agent-editor-panel-basics"
        >
          <div
            className="space-y-2 rounded-box border border-base-300 bg-base-200/40 p-3"
            data-testid="agent-editor-basics-avatar"
          >
            <span className="text-sm font-semibold text-base-content/80">Avatar</span>
            <p className="text-xs text-base-content/60 mt-0.5">
              Click the avatar to set body colour and shape. Empty colour uses the auto colour.
            </p>
            <AgentAvatarBodyPicker
              agentId={id}
              color={avatarColor}
              onColorChange={persistAvatarColor}
              shape={isAvatarBodyShape(avatarBodyShape) ? avatarBodyShape : null}
              onShapeChange={persistAvatarBodyShape}
              onResetLook={resetAvatarLook}
            />
            {avatarColorError ? (
              <p className="text-xs text-error" role="alert">
                {avatarColorError}
              </p>
            ) : null}
          </div>

          <InlineEditText
            testId="agent-field-name"
            label="Name"
            value={name}
            placeholder="Name this agent"
            maxLength={MAX_DISPLAY_NAME}
            onSave={commitDisplayName}
            hint={`Shown in the rail, the navbar pill, and every message. Up to ${MAX_DISPLAY_NAME} characters.`}
          />
          <InlineEditText
            testId="agent-field-description"
            label="Description"
            value={storefrontDescription}
            placeholder="Add prompt or instructions"
            multiline
            rows={2}
            allowEmpty
            maxLength={MAX_DESCRIPTION}
            onSave={commitDescription}
            hint="Prompt, instructions, or storefront blurb for this agent. Enter adds a line; blur or Cmd/Ctrl+Enter saves."
          />
        </div>

        {showSubagentsTab ? (
          <div
            role="tabpanel"
            id="agent-editor-panel-subagents"
            aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-subagents'}
            aria-label={mobileNavigation ? 'Subagents' : undefined}
            hidden={activeTab !== 'subagents' ? true : undefined}
            className="space-y-4"
            data-testid="agent-editor-panel-subagents"
          >
            {focusedRunId ? (
              <SubagentRunView runId={focusedRunId} onBack={() => setFocusedRunId('')} />
            ) : (
              <>
                <SubagentHistoryList parentAgentId={id} onOpenRun={setFocusedRunId} />
                {historyItems.every((item) => String(item.parentAgentId || '').trim() !== id) ? (
                  <p className="text-sm text-base-content/60" data-testid="subagent-history-empty">
                    No subagent runs yet.
                  </p>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        <div
          role="tabpanel"
          id="agent-editor-panel-routines"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-routines'}
          aria-label={mobileNavigation ? 'Routines' : undefined}
          hidden={activeTab !== 'routines' ? true : undefined}
          className="space-y-4"
          data-testid="agent-editor-panel-routines"
        >
          {id && isOpen && (activeTab === 'routines' || routinesVisited) ? (
            <ComputerRoutinesPane
              agentId={id}
              agentName={name || catalogName || id}
            />
          ) : null}
          {isOpen && activeTab === 'routines' ? (
            <Suspense fallback={null}><TestSchedulePane /></Suspense>
          ) : null}
        </div>

        <div
          role="tabpanel"
          id="agent-editor-panel-connectors"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-connectors'}
          aria-label={mobileNavigation ? 'Connectors' : undefined}
          hidden={activeTab !== 'connectors' ? true : undefined}
          className="space-y-4"
          data-testid="agent-editor-panel-connectors"
        >
          {id ? <AgentMcpToolTree agentId={id} active={activeTab === 'connectors'} /> : null}
          {id ? (
            <section ref={desktopAssignmentRef} tabIndex={-1} aria-label="Desktop Pool assignment">
              <AgentDesktopPoolPicker agentId={id} active={activeTab === 'connectors'} />
            </section>
          ) : null}
          {agentKind !== 'remote' ? (
            <details
              className="rounded-box border border-base-300 bg-base-200/40 p-3 space-y-2 group"
              data-testid="agent-skills-section"
              open={skillsExpanded}
              onToggle={(e) => setSkillsExpanded(e.currentTarget.open)}
            >
              <summary className="flex cursor-pointer items-center justify-between gap-2 select-none list-none">
                <div>
                  <span className="text-sm font-semibold text-base-content/80">Skills & Packs</span>
                  <p className="text-xs text-base-content/60">
                    Custom instructions, library attachments, and import/export packs for this agent.
                  </p>
                </div>
                <span className="btn btn-outline btn-xs shrink-0" data-testid="toggle-skills-manager">
                  {skillsExpanded ? 'Collapse' : 'Manage skills'}
                </span>
              </summary>
              <div className="pt-2 border-t border-base-300/60" data-testid="agent-skills-expanded">
                <AgentSkillsPanel agentId={id} enabled={isOpen} />
              </div>
            </details>
          ) : null}
        </div>

        {/* #1678: Media. Stays mounted-but-hidden like every other panel so a
            tab switch does not reset it, but the index is only read while this
            tab is selected — opening the editor on Basics does not spend a
            request on media nobody asked for. */}
        <div
          role="tabpanel"
          id="agent-editor-panel-media"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-media'}
          aria-label={mobileNavigation ? 'Media' : undefined}
          hidden={activeTab !== 'media' ? true : undefined}
          className="space-y-4"
        >
          <AgentMediaPanel agentId={id} active={activeTab === 'media'} />

          {declaredPersonas.length >= 2 ? (
            <div
              className="space-y-3 rounded-box border border-base-300 bg-base-200/40 p-3"
              data-testid="agent-editor-persona-avatars"
            >
              <span className="text-sm font-semibold text-base-content/80">
                Persona avatars
              </span>
              <p className="text-xs text-base-content/60 mt-0.5">
                One face per openai-agents persona — messages from each mode show
                its own avatar in the transcript.
              </p>
              {declaredPersonas.map((persona) => (
                <PersonaAvatarThemePicker
                  key={persona.name}
                  agentId={editorRecipeId}
                  persona={persona.name}
                />
              ))}
            </div>
          ) : null}

          <div
            className="space-y-3 rounded-box border border-base-300 bg-base-200/40 p-3"
            data-testid="agent-editor-avatar"
          >
            <div className="flex items-start gap-3">
              <AgentAvatar
                agentId={id}
                alt=""
                size="lg"
                className="shrink-0"
              />
              <div className="min-w-0 flex-1">
                <span className="text-sm font-semibold text-base-content/80">Still avatar</span>
                <p className="text-xs text-base-content/60 mt-0.5">
                  Generated stills apply on Bland. Blobs with eyes stay a separate
                  Rail theme and ignore generated stills.
                </p>
              </div>
            </div>
            <Textarea
              label="Avatar prompt"
              name="agent-avatar-prompt"
              value={avatarPrompt}
              onChange={(event) => setAvatarPrompt(event.target.value)}
              rows={3}
              spellCheck={false}
            />
            {canGenerateAvatar ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={!id || generateAvatar.isPending}
                onClick={() => generateAvatar.mutate()}
              >
                {generateAvatar.isPending ? 'Generating…' : 'Generate avatar'}
              </Button>
            ) : (
              <div className="space-y-2">
                <Button type="button" variant="primary" size="sm" disabled>
                  Generate avatar
                </Button>
                <p className="text-xs text-base-content/60" data-testid="generate-avatar-disabled-hint">
                  Set a base URL in{' '}
                  <button
                    type="button"
                    className="link link-hover font-medium"
                    onClick={openImageGenSettings}
                  >
                    Settings → Image generation
                  </button>{' '}
                  first. Empty/off does not guess a host.
                </p>
              </div>
            )}
          </div>
        </div>

        <div
          role="tabpanel"
          id="agent-editor-panel-role"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-role'}
          aria-label={mobileNavigation ? 'Role & wiring' : undefined}
          hidden={activeTab !== 'role' ? true : undefined}
          className="space-y-4"
        >
        <div className="form-control">
          {roleAvailability.editable ? (
            <Select
              label="Role"
              name="agent-role"
              value={role}
              onChange={(event) => handleRoleSelect(event.target.value)}
            >
              {allRoleOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
              <option value="__new_role__">+ Create new role…</option>
            </Select>
          ) : (
            /* #1706 D.14/D.15 — the field is removed, not merely disabled, so a
             * keyboard user cannot tab into a control the API would reject. The
             * reason is real text next to where the field was, and it is
             * announced (`role="status"`) rather than left as a silent gap. */
            <div data-testid="role-field-unavailable" className="space-y-1">
              <span className="text-sm font-medium">Role</span>
              <p
                id="agent-role-unavailable-reason"
                role="status"
                className="text-xs text-base-content/60"
              >
                {ROLE_FIELD_UNAVAILABLE_REASON}
              </p>
            </div>
          )}
          <p className="text-xs text-base-content/70 mt-1" data-testid="role-explanation">
            {ROLE_BRIEFS[role] || findCustomRole(role)?.mechanism_detail || ROLE_BRIEFS.default}
          </p>
          {/* Primary (OS Bot) is a singleton, so the reason it cannot be
           * assigned is *state*, not a static rule: it depends on which other
           * seat holds it. Rendered as a live status beside the picker rather
           * than hidden, so the operator learns the singleton exists before
           * picking something else and wondering why OS Bot was missing. */}
          {primaryUnavailableReason ? (
            <p
              data-testid="role-singleton-unavailable"
              role="status"
              className="text-xs text-base-content/60 mt-1"
            >
              {primaryUnavailableReason}
            </p>
          ) : null}
          <p className="text-xs text-base-content/55 mt-1" data-testid="role-override-rule">
            Changing Role here wins over the blueprint default. Re-picking a
            blueprint restores that recipe&apos;s role unless you have overridden
            it.
          </p>
        </div>

        {id && roleAvailability.editable ? (
          <section
            className="space-y-3 rounded-lg border border-base-300 bg-base-200/40 p-3"
            aria-label="Relationships"
            data-testid="agent-relationships-panel"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-semibold">Relationships</h3>
              {id !== 'cli_agent' ? (
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn btn-ghost min-h-11" onClick={() => openGroupChat()}>
                    Group chat
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline min-h-11"
                    aria-haspopup="dialog"
                    onClick={() => {
                      setRelationshipRole('suggestions')
                      setRelationshipPickerOpen(true)
                    }}
                    data-testid="relationship-add"
                  >
                    Add relationship
                  </button>
                </div>
              ) : null}
            </div>
            {id === 'cli_agent' ? (
              <p className="text-sm text-base-content/70" role="status">
                Open a specific CLI agent to edit its relationships.
              </p>
            ) : (
              <div className="space-y-2" data-testid="relationship-inbound">
                <h4 className="text-sm font-medium">Role providers</h4>
                {inboundEdges.length === 0 ? (
                  <p className="text-sm text-base-content/60">No role providers connected.</p>
                ) : (
                  <ul className="divide-y divide-base-300" data-testid="relationship-inbound-list">
                    {inboundEdges.map((edge) => {
                      const provider = labelFor(edge.providerId)
                      return (
                        <li
                          key={`${edge.providerId}:${edge.role}`}
                          className="flex flex-wrap items-center gap-2 py-1"
                          data-testid={`relationship-inbound-row-${edge.providerId}-${edge.role}`}
                        >
                          <span className="min-w-0 flex-1 text-sm">{provider} · {edge.role === 'suggestions' ? 'Suggestions' : roleBadgeLabel(edge.role) || edge.role}</span>
                          <button
                            type="button"
                            className="btn btn-ghost min-h-11"
                            aria-label={`Group chat with ${provider}`}
                            onClick={() => openGroupChat(edge.providerId)}
                          >
                            Group chat
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost min-h-11"
                            aria-label={`Remove ${provider} as ${edge.role} provider`}
                            onClick={() => removeInboundEdge(edge)}
                          >
                            Remove
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            )}
          </section>
        ) : null}
        {id && id !== 'cli_agent' && roleAvailability.editable ? (
          <RoleWiringSearchPicker
            isOpen={relationshipPickerOpen}
            label="Add relationship"
            placeholder="Search providers"
            testId="relationship-picker"
            searchTestId="relationship-picker-search"
            optionTestIdPrefix="relationship-picker-option"
            emptyCatalogText={relationshipRole === 'suggestions'
              ? 'Suggestions requires an available API agent with that role. Primary and Support keep their own roles.'
              : 'No available providers for this role.'}
            options={relationshipOptions}
            filters={(
              <Select
                label="Relationship role"
                name="relationship-role"
                value={relationshipRole}
                className="min-h-11"
                onChange={(event) => setRelationshipRole(normalizeAgentRole(event.target.value))}
              >
                {relationshipRoles.map((item) => (
                  <option key={item} value={item}>
                    {item === 'suggestions' ? 'Suggestions' : roleBadgeLabel(item) || item}
                  </option>
                ))}
              </Select>
            )}
            onPick={(providerId) => {
              const provider = relationshipOptions.find((item) => item.id === providerId)
              if (!provider) return
              const current = loadRoleConsumers(provider.id, provider.role)
              saveRoleConsumers(provider.id, provider.role, [...current, id])
              setInboundEdges(loadConsumerEdges(id))
            }}
            onClose={() => setRelationshipPickerOpen(false)}
          />
        ) : null}

        {id && role !== 'default' && roleAvailability.editable ? (
          <div
            className="rounded-lg border border-base-300 bg-base-200/40 p-3 space-y-2"
            data-testid="role-consumer-wireup"
          >
            <p className="text-xs font-semibold">
              {catalogName || name || id} is the{' '}
              <span className="uppercase tracking-wide">{role}</span> provider
            </p>
            {wiredConsumers.length === 0 ? (
              <p className="text-xs text-base-content/60" data-testid="role-unused-hint">
                This role is unused until it has been linked to another agent.
              </p>
            ) : (
              <p className="text-xs text-base-content/80" data-testid="role-verb-diagram">
                {wiredConsumers.map((cid) => labelFor(cid) || cid).join(', ')}{' '}
                {wiredConsumers.length === 1 ? 'consults' : 'consult'}{' '}
                {catalogName || name || id} as its {role} provider.
              </p>
            )}
            {/* #1761 — "who is wired" and "every seat that could be wired" are
                two different surfaces. This one lists ONLY the persisted
                consumers, each with its own unwire control; the catalog is
                reachable through the Add search below instead of being painted
                as a checkbox per row on every editor open. */}
            <div className="space-y-1">
              <span className="text-xs text-base-content/70">Agents using this role</span>
              {wiredConsumers.length === 0 ? (
                <p
                  className="text-xs text-base-content/60"
                  data-testid="role-wiring-empty"
                >
                  None yet
                </p>
              ) : (
                <ul className="space-y-1" data-testid="role-wiring-list">
                  {wiredConsumers.map((consumerId) => {
                    // A consumer the browser's catalog no longer offers (removed
                    // or archived elsewhere) still has to be LISTED and still
                    // removable: hiding it would make its persisted wiring
                    // impossible to undo from the UI. `labelFor` falls back to
                    // the stable id, which is also the storage identity.
                    const row = catalog.find((item) => item.id === consumerId)
                    return (
                      <li
                        key={consumerId}
                        className="flex items-center gap-2 text-xs"
                        data-testid={`role-wiring-row-${consumerId}`}
                        data-agent-id={consumerId}
                        /* An id with no catalog row is a wiring whose seat this
                           browser cannot name; the row says so rather than
                           pretending the name is current. */
                        data-in-catalog={row ? 'true' : 'false'}
                      >
                        <span className="min-w-0 flex-1 truncate">
                          {row ? catalogPickerLabel(row) : labelFor(consumerId) || consumerId}
                        </span>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs shrink-0"
                          onClick={() => {
                            if (!id) return
                            setWiredConsumers(
                              saveRoleConsumers(
                                id,
                                role,
                                wiredConsumers.filter((c) => c !== consumerId),
                              ),
                            )
                          }}
                          aria-label={`Unwire ${labelFor(consumerId) || consumerId}`}
                          title={`Unwire ${labelFor(consumerId) || consumerId}`}
                          data-testid={`role-wiring-unwire-${consumerId}`}
                        >
                          Unwire
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
              {catalog.length === 0 ? (
                /* The catalog has not loaded, so the Add picker would open onto
                   an empty list. Say which of the two problems that is instead of
                   letting a dead control look broken. */
                <p className="text-xs text-base-content/50" data-testid="role-wiring-catalog-unavailable">
                  Catalog unavailable.
                </p>
              ) : null}
              <button
                type="button"
                className="btn btn-outline btn-xs mt-1"
                aria-haspopup="dialog"
                onClick={() => setWiringPickerOpen(true)}
                data-testid="role-wiring-add"
              >
                Add…
              </button>
            </div>
          </div>
        ) : null}
        {id ? (
          /* Candidates come from the EXISTING catalog rules (`catalog` already
             excludes ineligible blueprints and carries the seeded example seats),
             minus this seat — it cannot consume its own role — and minus what is
             already wired, since "Add" only ever adds.

             MOUNTED WHILE CLOSED, and toggled through `isOpen`. `Modal` is a
             native `<dialog>`: it returns focus to the element focused when it
             opened on its close path, and NOT when React removes the dialog.
             `scripts/role-wiring-modal-probe.mjs` measures that difference, and a
             keyboard operator who loses the trigger would not find their place
             again. It is also the only reason this can be a dialog at all: a
             body-portalled `.os-search-overlay` is inert behind the editor's own
             `showModal()` top layer. See the component header. */
          <RoleWiringSearchPicker
            isOpen={wiringPickerOpen}
            label={`Wire an agent to ${catalogName || name || id}`}
            options={catalog
              .filter((item) => item.id !== id && !wiredConsumers.includes(item.id))
              .map((item) => ({ id: item.id, label: catalogPickerLabel(item) }))}
            onPick={(consumerId) => {
              setWiredConsumers(saveRoleConsumers(id, role, [...wiredConsumers, consumerId]))
            }}
            onClose={() => setWiringPickerOpen(false)}
          />
        ) : null}

        {id ? <MailboxAclEditor agentId={id} role={role} /> : null}

        </div>

        <div
          role="tabpanel"
          id="agent-editor-panel-model"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-model'}
          aria-label={mobileNavigation ? 'Model / Provider' : undefined}
          hidden={activeTab !== 'model' ? true : undefined}
          className="space-y-4"
        >
        <div className="space-y-1.5" data-testid="blueprint-chooser-container">
          <BlueprintRecipeChooser
            catalog={catalog}
            value={recipeId}
            showLabel={!nameMatchesRecipe}
            status={blueprintStatus}
            errorMessage="The recipe catalog could not be loaded."
            onChange={persistBlueprint}
          />
          {nameMatchesRecipe ? (
            <p
              className="text-xs text-base-content/60"
              data-testid="blueprint-recipe-meta"
            >
              Recipe: {recipeId}
            </p>
          ) : null}
        </div>

        <InferenceOrderList
          seats={inferenceSeats}
          catalog={inferenceCatalog}
          defaultLabel={defaultInferenceLabel}
          onChange={persistInference}
        />

        {/* LLM Override Picker by Kind (REQ-124) */}
        {agentKind === 'remote' && (
          <div className="space-y-3">
            {configuredRemoteRows.length === 0 ? (
              <div className="rounded-box border border-base-300 bg-base-200/40 p-3">
                <span className="text-sm font-semibold">Remote</span>
                <p className="text-xs text-base-content/60 mt-1">
                  Add a remote before this agent is usable.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => {
                    onClose()
                    openSettingsSheet({ section: 'remotes', addRemote: true })
                  }}
                >
                  Add remote
                </Button>
              </div>
            ) : (
              <RemoteSelect
                remotes={remotesCatalog}
                value={boundRemoteId}
                sendableOnly
                onChange={(nextId) => {
                  setBoundRemoteId(nextId)
                  const remote = configuredRemoteRows.find((row) => row.id === nextId)
                  saveAgentRemoteBinding(
                    id,
                    remote ? { id: remote.id, kind: remote.kind || remote.id } : null,
                  )
                }}
                label="Remote"
              />
            )}
            <div className="rounded-box border border-base-300 bg-base-200/40 p-3 opacity-60">
              <span className="text-sm font-semibold text-base-content/70">LLM override</span>
              <p className="text-xs text-base-content/60 mt-1">Remotes keep their own models. This control does not set the workspace default.</p>
            </div>
          </div>
        )}

        {agentKind === 'cli' && (
          <div className="space-y-3 rounded-box border border-base-300 bg-base-200/40 p-3">
            <div>
              <span className="text-sm font-semibold text-base-content/80">LLM override</span>
              <p className="text-xs text-base-content/60 mt-0.5">
                Saved for this seat in this browser. It does not change the workspace default.
              </p>
              <p className="text-xs text-base-content/60 mt-0.5" data-testid="default-llm-label">
                Default would be: {availableClis[0] || 'CLI default'} / {availableCliModels[0] || 'none'}
              </p>
              {renderModelDefaultProvenance()}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="form-control">
                <label className="label py-1">
                  <span className="label-text text-xs">CLI</span>
                </label>
                <select
                  aria-label="CLI override"
                  className="select select-bordered select-sm w-full"
                  value={cliOverride}
                  onChange={(e) => {
                    const nextCli = e.target.value
                    setCliOverride(nextCli)
                    saveAgentEdit(id, { cliOverride: nextCli, llmOverride })
                  }}
                >
                  <option value="">Default CLI</option>
                  {availableClis.map((cli) => (
                    <option key={cli} value={cli}>
                      {cli}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-control">
                <label className="label py-1">
                  <span className="label-text text-xs">Model</span>
                </label>
                <AgentModelCatalog
                  label="Model override"
                  rows={cliModelRows}
                  selectedId={llmOverride}
                  loading={agentKind === 'cli' && cliModelsQuery.isFetching}
                  failed={agentKind === 'cli' && cliModelsQuery.isError}
                  onChoose={(modelId) => {
                    void persistModelDefault({ provider: '', model: modelId })
                  }}
                  warning={agentKind === 'cli' ? cliModelOptions.warning ?? undefined : undefined}
                  onManageProviders={() => openSettingsSheet({ section: 'llm-profiles' })}
                  {...modelCatalogueChrome}
                />
              </div>
            </div>
          </div>
        )}

        {agentKind === 'api' && (
          <div className="space-y-3 rounded-box border border-base-300 bg-base-200/40 p-3">
            <div>
              <span className="text-sm font-semibold text-base-content/80">LLM override</span>
              <p className="text-xs text-base-content/60 mt-0.5">
                Saved for this seat in this browser. It does not change the workspace default.
              </p>
              <p className="text-xs text-base-content/60 mt-0.5" data-testid="default-llm-label">
                Default would be:{' '}
                {llmProfilesQuery.data?.default_llm_profile || 'orchestration'}
                {availableApiModels.length > 0 ? ` / ${availableApiModels[0].label}` : ''}
              </p>
              {renderModelDefaultProvenance()}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="form-control">
                <label className="label py-1">
                  <span className="label-text text-xs">API / LLM profile</span>
                </label>
                <select
                  aria-label="API profile override"
                  className="select select-bordered select-sm w-full"
                  value={profileOverride}
                  onChange={(e) => {
                    const nextProfile = e.target.value
                    setProfileOverride(nextProfile)
                    void persistModelDefault({
                      provider: nextProfile,
                      model: llmOverride,
                    })
                  }}
                >
                  <option value="">Default profile</option>
                  <option value="orchestration">User chat / orchestration</option>
                  <option value="auxiliary">Auxiliary (code summary)</option>
                  <option value="delegation">Delegation (design / coding)</option>
                  {(llmProfilesQuery.data?.profiles ?? [])
                    .filter((p) => isApiNamespaceProfile(p))
                    .filter((p) => !['orchestration', 'auxiliary', 'delegation'].includes(p.id))
                    .map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name || p.id}
                      </option>
                    ))}
                </select>
              </div>

              <div className="form-control">
                <label className="label py-1">
                  <span className="label-text text-xs">Model</span>
                </label>
                <AgentModelCatalog
                  label="Model override"
                  rows={apiModelRows}
                  showReportedRecents
                  selectedId={llmOverride}
                  loading={agentKind === 'api' && llmProfilesQuery.isFetching}
                  failed={agentKind === 'api' && llmProfilesQuery.isError}
                  unavailable={apiProviderUnavailable}
                  onRetry={() => {
                    void llmProfilesQuery.refetch()
                  }}
                  onChoose={(modelId) => {
                    void persistModelDefault({ provider: profileOverride, model: modelId })
                  }}
                  onManageProviders={() => openSettingsSheet({ section: 'llm-profiles' })}
                  {...modelCatalogueChrome}
                />
              </div>
            </div>
            {addingProfile ? (
              <LlmProfileAddForm
                className="space-y-3 rounded-box border border-base-300 bg-base-100 p-3"
                onCancel={() => setAddingProfile(false)}
                onSaved={async () => {
                  setAddingProfile(false)
                  await llmProfilesQuery.refetch()
                }}
              />
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setAddingProfile(true)}
              >
                Add LLM profile
              </Button>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!id}
            onClick={openBlueprintInSettings}
          >
            Edit blueprint…
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!id}
            data-testid="agent-editor-templates"
            onClick={() => {
              onClose()
              openChromeOverlay('templates')
            }}
          >
            Templates…
          </Button>
        </div>

        </div>

        <div
          role="tabpanel"
          id="agent-editor-panel-memory"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-memory'}
          aria-label={mobileNavigation ? 'Memory' : undefined}
          hidden={activeTab !== 'memory' ? true : undefined}
          className="space-y-4"
        >
          {id && isOpen ? <AgentMemoryPanel agentId={id} /> : null}
        </div>

        <div
          role="tabpanel"
          id="agent-editor-panel-advanced"
          aria-labelledby={mobileNavigation ? undefined : 'agent-editor-tab-advanced'}
          aria-label={mobileNavigation ? 'Advanced' : undefined}
          hidden={activeTab !== 'advanced' ? true : undefined}
          className="space-y-4"
        >
        <InlineEditText
          testId="agent-field-title"
          label="Title"
          value={profileTitle}
          placeholder="Add a label"
          allowEmpty
          maxLength={MAX_TITLE}
          onSave={commitTitle}
          hint={`The short line under the name. Up to ${MAX_TITLE} characters.`}
        />

        <div
          className="space-y-3 rounded-box border border-base-300 bg-base-200/40 p-3"
          data-testid="agent-editor-profile-chrome"
        >
          <span className="text-sm font-semibold text-base-content/80">Avatar chrome</span>
          <p className="text-xs text-base-content/60 mt-0.5">
            Chrome shape clips the rail and header frame.
          </p>
          <Select
            label="Chrome shape"
            name="agent-avatar-shape"
            value={avatarShape}
            onChange={(event) => persistAvatarShape(event.target.value as AvatarShape)}
          >
            {AVATAR_SHAPES.map((shape) => (
              <option key={shape} value={shape}>
                {shape}
              </option>
            ))}
          </Select>
        </div>

        <AgentProfilePreview
          agentId={id}
          profile={{
            display_name: name,
            description: storefrontDescription,
            title: profileTitle,
            role: role === 'default' ? '' : role,
            avatar_shape: avatarShape,
            avatar_color: avatarColorError ? '' : avatarColor,
            avatar_body_shape: avatarBodyShape,
            avatar_path: null,
          }}
          fallbackName={catalogName}
          caption="Rail / header preview"
        />

        <AgentTemplatePackPanel
          agentId={id}
          profile={{
            display_name: name,
            description: storefrontDescription,
            title: profileTitle,
            role: role === 'default' ? '' : role,
            avatar_shape: avatarShape,
            avatar_color: avatarColorError ? '' : avatarColor,
            avatar_body_shape: avatarBodyShape,
            avatar_path: null,
          }}
          fallbackName={catalogName}
          onApplyPack={applyImportedPack}
        />

        <div
          className="space-y-3 rounded-box border border-base-300 bg-base-200/40 p-3"
          data-testid="agent-editor-voice"
        >
          <div>
            <span className="text-sm font-semibold text-base-content/80">Voice</span>
            <p className="text-xs text-base-content/60 mt-0.5">
              This robot&apos;s voice chat. Inherit uses Settings → Speech. Empty bind
              stays on the global path.
            </p>
          </div>
          <Select
            label="Speech mode"
            name="agent-speech-mode"
            size="sm"
            aria-label="Speech mode"
            value={voiceBind.speech_mode}
            disabled={!id || savingSettings}
            onChange={(event) => {
              const next = parseSpeechMode(event.target.value)
              void persistVoicePatch({ speech_mode: next as SpeechMode })
            }}
          >
            <option value="inherit">Inherit global speech</option>
            <option value="voice">Voice (this agent)</option>
            <option value="endpoint">This robot&apos;s audio endpoint</option>
          </Select>
          {voiceBind.speech_mode !== 'inherit' ? (
            <>
              <Input
                label="TTS voice"
                name="agent-tts-voice"
                size="sm"
                value={voiceBind.tts_voice}
                disabled={!id || savingSettings}
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, tts_voice: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ tts_voice: event.target.value.trim() })
                }}
                spellCheck={false}
              />
              <Textarea
                label="Voice instruction"
                name="agent-tts-voice-instruction"
                value={voiceBind.tts_voice_instruction}
                disabled={!id || savingSettings}
                onChange={(event) =>
                  setVoiceBind((prev) => ({
                    ...prev,
                    tts_voice_instruction: event.target.value,
                  }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ tts_voice_instruction: event.target.value.trim() })
                }}
                rows={3}
                spellCheck={false}
              />
            </>
          ) : null}
          {voiceBind.speech_mode === 'endpoint' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Input
                label="STT base URL"
                name="agent-stt-base-url"
                size="sm"
                value={voiceBind.stt_base_url}
                disabled={!id || savingSettings}
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, stt_base_url: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ stt_base_url: event.target.value.trim() })
                }}
                spellCheck={false}
              />
              <Input
                label="STT model"
                name="agent-stt-model"
                size="sm"
                value={voiceBind.stt_model}
                disabled={!id || savingSettings}
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, stt_model: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ stt_model: event.target.value.trim() })
                }}
                spellCheck={false}
              />
              <Input
                label="STT API key env"
                name="agent-stt-api-key-env"
                size="sm"
                value={voiceBind.stt_api_key_env}
                disabled={!id || savingSettings}
                placeholder="STT_API_KEY"
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, stt_api_key_env: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ stt_api_key_env: event.target.value.trim() })
                }}
                spellCheck={false}
              />
              <Input
                label="TTS base URL"
                name="agent-tts-base-url"
                size="sm"
                value={voiceBind.tts_base_url}
                disabled={!id || savingSettings}
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, tts_base_url: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ tts_base_url: event.target.value.trim() })
                }}
                spellCheck={false}
              />
              <Input
                label="TTS model"
                name="agent-tts-model"
                size="sm"
                value={voiceBind.tts_model}
                disabled={!id || savingSettings}
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, tts_model: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ tts_model: event.target.value.trim() })
                }}
                spellCheck={false}
              />
              <Input
                label="TTS API key env"
                name="agent-tts-api-key-env"
                size="sm"
                value={voiceBind.tts_api_key_env}
                disabled={!id || savingSettings}
                placeholder="TTS_API_KEY"
                onChange={(event) =>
                  setVoiceBind((prev) => ({ ...prev, tts_api_key_env: event.target.value }))
                }
                onBlur={(event) => {
                  void persistVoicePatch({ tts_api_key_env: event.target.value.trim() })
                }}
                spellCheck={false}
              />
            </div>
          ) : null}
          <label
            htmlFor={autoSpeakId}
            className="label cursor-pointer items-center justify-between gap-4 px-0 py-1"
          >
            <span className="label-text text-sm">Auto-speak replies</span>
            <input
              id={autoSpeakId}
              type="checkbox"
              className="toggle toggle-primary toggle-sm"
              role="switch"
              aria-label="Auto-speak replies"
              checked={voiceBind.auto_speak_replies}
              disabled={!id || savingSettings}
              onChange={(event) => {
                void persistVoicePatch({ auto_speak_replies: event.target.checked })
              }}
            />
          </label>
        </div>

        <AgentWorkspaceBinding
          kind={agentKind === 'cli' || agentKind === 'remote' ? agentKind : 'api'}
          value={
            agentKind === 'cli'
              ? { folder, githubRepo, workspacesEnabled: false }
              : emptyWorkspaceFields()
          }
          folderError={folderError}
          repoError={repoError}
          inheritedFolder={id ? loadInheritedSectionFolder(id) : ''}
          onChange={(next: AgentWorkspaceFields) => {
            if (agentKind !== 'cli' || !id) return
            setFolder(next.folder)
            setGithubRepo(next.githubRepo)
            if (next.folder && !isValidFolderPath(next.folder)) {
              setFolderError(FOLDER_FORMAT_ERROR)
              return
            }
            setFolderError(null)
            const trimmedFolder = next.folder.trim()
            if (next.githubRepo && !isValidGithubRepo(next.githubRepo)) {
              setRepoError(GITHUB_REPO_FORMAT_ERROR)
              saveAgentEdit(id, { folder: trimmedFolder, githubRepo: next.githubRepo, workspacesEnabled: false })
              return
            }
            setRepoError(null)
            saveAgentEdit(id, {
              folder: trimmedFolder,
              githubRepo: next.githubRepo,
              workspacesEnabled: false,
            })
            void saveAgentSettings(id, { folder: trimmedFolder })
          }}
        />

        {id ? (
          <ContextUsageDetail
            agentId={id}
            conversationId={peekConversationIdForAgent(id)}
          />
        ) : null}

        <div
          className="tooltip tooltip-bottom w-full text-left"
          data-tip={NEW_CHAT_PER_TASK_TOOLTIP}
        >
          <label
            htmlFor={toggleId}
            className="label cursor-pointer items-center justify-between gap-4 rounded-box border border-base-300 bg-base-200/60 px-4 py-3"
          >
            <span className="label-text text-base font-semibold">{NEW_CHAT_PER_TASK_LABEL}</span>
            <input
              id={toggleId}
              type="checkbox"
              className="toggle toggle-primary"
              role="switch"
              aria-label={NEW_CHAT_PER_TASK_LABEL}
              checked={newChatPerTask}
              disabled={!id || savingSettings}
              onChange={(event) => handleToggleNewChat(event.target.checked)}
            />
          </label>
        </div>

        <div
          className="tooltip tooltip-bottom w-full text-left"
          data-tip={USE_SUGGESTIONS_TOOLTIP}
        >
          <label
            htmlFor={suggestionsToggleId}
            className="label cursor-pointer items-center justify-between gap-4 rounded-box border border-base-300 bg-base-200/60 px-4 py-3"
          >
            <span className="label-text text-base font-semibold">{USE_SUGGESTIONS_LABEL}</span>
            <input
              id={suggestionsToggleId}
              type="checkbox"
              className="toggle toggle-primary"
              role="switch"
              aria-label={USE_SUGGESTIONS_LABEL}
              checked={useSuggestions}
              disabled={!id || savingSettings}
              onChange={(event) => handleToggleSuggestions(event.target.checked)}
            />
          </label>
        </div>
        <div
          className="tooltip tooltip-bottom w-full text-left"
          data-tip={SUGGESTIONS_COUNT_TOOLTIP}
        >
          <label
            htmlFor={suggestionsCountId}
            className="label cursor-pointer items-center justify-between gap-4 rounded-box border border-base-300 bg-base-200/60 px-4 py-3"
          >
            <span className="label-text text-base font-semibold">{SUGGESTIONS_COUNT_LABEL}</span>
            <select
              id={suggestionsCountId}
              className="select select-bordered select-sm"
              aria-label={SUGGESTIONS_COUNT_LABEL}
              data-testid="suggestions-count-select"
              value={suggestionsCount}
              disabled={!id || savingSettings}
              onChange={(event) => void handleSuggestionsCount(Number(event.target.value))}
            >
              {SUGGESTIONS_COUNT_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </select>
          </label>
        </div>

        {agentKind === 'api' && (
          <StarterPromptsEditor prompts={starterPrompts} isSet={starterPromptsSet} disabled={!id || savingSettings} onSave={(next) => void persistStarterPrompts(next)} onResetDefaults={() => void persistStarterPrompts(null)} />
        )}

        <CommandAllowlistEditor
          value={commandAllowlist}
          disabled={!id || savingSettings}
          onChange={(next) => void persistCommandAllowlist(next)}
        />

        <div
          className="tooltip tooltip-bottom w-full text-left"
          data-tip={STREAM_REPLIES_SEAT_TOOLTIP}
        >
          <label htmlFor={streamRepliesId} className="label py-0">
            <span className="label-text text-base font-semibold">{STREAM_REPLIES_SEAT_LABEL}</span>
          </label>
          <select
            id={streamRepliesId}
            className="select select-bordered w-full"
            aria-label={STREAM_REPLIES_SEAT_LABEL}
            data-testid="seat-stream-replies"
            value={streamReplies === null ? 'inherit' : streamReplies ? 'on' : 'off'}
            disabled={!id}
            onChange={(event) => {
              const next = parseSeatStreamReplies(
                event.target.value === 'inherit' ? 'inherit' : event.target.value,
              )
              setStreamReplies(next)
              if (id) saveSeatStreamReplies(id, next)
            }}
          >
            <option value="inherit">Inherit user preference</option>
            <option value="on">On</option>
            <option value="off">Off</option>
          </select>
        </div>
        </div>
        </div>
      </div>

      <div className="modal-action mt-4">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>

      <CreateRoleModal
        isOpen={isCreateRoleModalOpen}
        onClose={() => setIsCreateRoleModalOpen(false)}
        onCreated={(newRoleName) => {
          persistRole(newRoleName as AgentRole)
        }}
      />
    </Modal>
  )
}
