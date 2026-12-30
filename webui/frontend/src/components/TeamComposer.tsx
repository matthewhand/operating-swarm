import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { GripVertical, Plus, Tags, Users, Wrench } from 'lucide-react'
import { Alert, Badge, Button, Modal, Tabs, Textarea } from './DaisyUI'
import InstallCatalog from './InstallCatalog'
import {
  createTeamRoster,
  fetchMcpPlugins,
  fetchTeamAgents,
  fetchTeamRosters,
  updateTeamRoster,
  type TeamAgent,
  type TeamRosterRecord,
} from '../lib/api'
import {
  MCP_SERVER_TEMPLATES,
  newMcpServerId,
  serversFromApi,
} from '../lib/mcpServers'
import {
  addMember,
  addToolSlot,
  agentDisplayName,
  applySlotMemberChange,
  assignableMembersForSlot,
  assignRoleSlot,
  BUILTIN_TEAM_TOOLS,
  canAddRoleSlot,
  COMPOSABLE_TEAM_ROLES,
  COS_EMPTY_ROSTER_HINT,
  COS_INSTRUCTIONS_HELPER,
  dataTransferHasType,
  DEFAULT_COS_STARTER,
  deriveWiresFromTools,
  DRAG_MIME,
  eligibleCosMembers,
  emptyRosterDraft,
  encodeDragAgent,
  encodeDragRole,
  encodeDragTool,
  FIRST_AGENT_VALUE,
  firstAgentLeadId,
  memberByKey,
  memberKey,
  newRoleSlot,
  NO_COS_VALUE,
  parseDragAgent,
  parseDragRole,
  parseDragRosterIndex,
  parseDragTool,
  parseRosterMember,
  parseTeamTools,
  PLACEHOLDER_TEAM_AGENTS,
  pruneToolSlots,
  removeMember,
  removeRoleSlot,
  removeToolSlot,
  reorderMembers,
  COS_ELIGIBLE_KINDS,
  newToolSlot,
  restoreCosId,
  ROLE_DRAG_MIME,
  ROSTER_DRAG_MIME,
  rosterHasMember,
  serializeToolSlots,
  setMemberRole,
  slotsFromMembers,
  slotsFromTools,
  supportsSequentialRun,
  stampCosRole,
  TOOL_DRAG_MIME,
  unassignSlotsForMember,
  updateToolSlot,
  type AddableTeamTool,
  type ComposableTeamRole,
  type RoleSlot,
  type TeamRosterMember,
  type TeamToolDraft,
  type ToolSlot,
  deriveRoleMatrix,
  deriveToolMatrix,
  toggleToolMatrixCell,
} from '../lib/teamRoster'
import { buildRigTopology } from '../lib/rigTopology'
import { RELATION_DISPLAY, relationForRoster } from '../lib/groupingTaxonomy'
import RigTopologyView from './RigTopologyView'
import GroupAvatar from './GroupAvatar'
import TeamSequentialToggle from './TeamSequentialToggle'
// The relation surfaces in the composer and in the topology diagram share one
// stylesheet: the relation is one concept, and two files would let the two
// renderings drift into looking like two different things — which is the
// confusion this change exists to remove.
import './groupingRelationSurfaces.css'
import { TEAM_CREATED_EVENT } from './teamComposerKernel'

export { OPEN_TEAM_COMPOSER_EVENT, TEAM_CREATED_EVENT } from './teamComposerKernel'

interface ContextMenuState {
  mode: 'add' | 'remove'
  agent: TeamAgent
  x: number
  y: number
  /** Top-layer host (the open `<dialog>`). Portal target so `position: fixed`
      stays viewport-relative instead of being trapped by `.modal-box`'s
      `translate` (which establishes a containing block). */
  host: HTMLElement | null
}

/**
 * The context menu is a single ~10rem row. Fixed estimates keep it on-screen
 * even when the pointer is near the right/bottom edge; the real box is measured
 * by the browser but never exceeds these caps.
 */
const CONTEXT_MENU_W = 176
const CONTEXT_MENU_H = 52

function contextMenuHost(target: EventTarget | null): HTMLElement | null {
  const el = target as HTMLElement | null
  const dialog = el?.closest?.('dialog.modal') as HTMLElement | null
  if (dialog) return dialog
  return typeof document !== 'undefined' ? document.body : null
}

export interface TeamComposerProps {
  isOpen: boolean
  onClose: () => void
  initialMemberIds?: readonly string[]
  initialSetup?: { goal: string; sequential: boolean }
}

/**
 * The saved-roster chooser names the relation before selection. Read it from
 * the stored flag, so the label cannot claim a schedule the send will not use.
 */
function rosterOptionLabel(row: TeamRosterRecord): string {
  const name = String(row.name ?? '').trim() || row.id
  return `${name} · ${RELATION_DISPLAY[relationForRoster(row)].name}`
}

const AVAILABLE_AGENT_KINDS = ['api', 'cli', 'remote'] as const
type AvailableAgentKind = (typeof AVAILABLE_AGENT_KINDS)[number]

const AVAILABLE_AGENT_KIND_LABEL: Record<AvailableAgentKind, string> = {
  api: 'API',
  cli: 'CLI',
  remote: 'Remote',
}

function defaultAvailableAgentKind(
  byKind: Record<AvailableAgentKind, readonly TeamAgent[]>,
): AvailableAgentKind {
  if (byKind.api.length > 0) return 'api'
  const firstNonEmpty = AVAILABLE_AGENT_KINDS.find((kind) => byKind[kind].length > 0)
  return firstNonEmpty ?? 'api'
}

export default function TeamComposer({ isOpen, onClose, initialMemberIds, initialSetup }: TeamComposerProps) {
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [members, setMembers] = useState<TeamRosterMember[]>([])
  const [chiefOfStaffId, setChiefOfStaffId] = useState<string | null>(null)
  const [leadFollowsFirst, setLeadFollowsFirst] = useState(true)
  const [cosInstructions, setCosInstructions] = useState(DEFAULT_COS_STARTER)
  // Sequential run mode is per roster, defaulting off: a roster that
  // predates the switch keeps its concurrent fan-out.
  const [sequential, setSequential] = useState(false)
  const [savedId, setSavedId] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [roleDragOver, setRoleDragOver] = useState(false)
  const [toolDragOver, setToolDragOver] = useState(false)
  const [roleSlots, setRoleSlots] = useState<RoleSlot[]>([])
  const [toolSlots, setToolSlots] = useState<ToolSlot[]>([])
  const [menu, setMenu] = useState<ContextMenuState | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [unavailableParticipant, setUnavailableParticipant] = useState(false)
  const initialMembersApplied = useRef(false)
  const [agentKindTab, setAgentKindTab] = useState<AvailableAgentKind>('api')
  const [agentKindTabTouched, setAgentKindTabTouched] = useState(false)
  const [agentSearch, setAgentSearch] = useState('')
  // #780: roster-first — the team's identity/membership is not a tab. The
  // roster block sits permanently above the facet tabs; tier selects which
  // configuration facet renders below it.
  const [tier, setTier] = useState<'roles' | 'tools' | 'topology' | 'catalog'>('roles')
  const [instructionsOpen, setInstructionsOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const agentSearchRef = useRef<HTMLInputElement | null>(null)
  const cosChoices = useMemo(() => eligibleCosMembers(members), [members])
  const rolesUnlocked = members.length > 0
  const toolsUnlocked = members.length > 0

  const agentsQuery = useQuery({
    queryKey: ['team-agents'],
    queryFn: fetchTeamAgents,
    enabled: isOpen,
    retry: 1,
  })
  const rostersQuery = useQuery({
    queryKey: ['team-rosters'],
    queryFn: fetchTeamRosters,
    enabled: isOpen,
    retry: 1,
  })
  const mcpQuery = useQuery({
    queryKey: ['mcp-plugins'],
    queryFn: fetchMcpPlugins,
    enabled: isOpen,
    retry: 1,
  })

  const availableAgents = useMemo(() => {
    const data = agentsQuery.data?.data
    if (data && data.length > 0) return data
    if (agentsQuery.isError || (agentsQuery.isSuccess && (!data || data.length === 0))) {
      return PLACEHOLDER_TEAM_AGENTS
    }
    return data ?? []
  }, [agentsQuery.data, agentsQuery.isError, agentsQuery.isSuccess])

  const agentsByKind = useMemo(() => {
    return {
      api: availableAgents.filter((agent) => agent.kind === 'api'),
      cli: availableAgents.filter((agent) => agent.kind === 'cli'),
      remote: availableAgents.filter((agent) => agent.kind === 'remote'),
    }
  }, [availableAgents])

  const matchingAgentsByKind = useMemo(() => {
    const query = agentSearch.trim().toLowerCase()
    const matches = (agent: TeamAgent) => !query ||
      [agentDisplayName(agent), agent.id].some((text) => text.toLowerCase().includes(query))
    return {
      api: agentsByKind.api.filter(matches),
      cli: agentsByKind.cli.filter(matches),
      remote: agentsByKind.remote.filter(matches),
    }
  }, [agentsByKind, agentSearch])

  const activeAgentKind = agentKindTabTouched
    ? agentKindTab
    : defaultAvailableAgentKind(agentsByKind)

  const mcpChoices = useMemo(() => {
    const configured = serversFromApi(mcpQuery.data).map((entry) => ({
      name: entry.id || newMcpServerId(entry.name),
      label: entry.name || entry.id,
    }))
    const seen = new Set(configured.map((entry) => entry.name.toLowerCase()))
    const catalog = MCP_SERVER_TEMPLATES.map((entry) => ({
      name: newMcpServerId(entry.name),
      label: entry.name,
    })).filter((entry) => {
      const key = entry.name.toLowerCase()
      const label = entry.label.toLowerCase()
      if (seen.has(key) || seen.has(label)) return false
      seen.add(key)
      return true
    })
    return [...configured, ...catalog]
  }, [mcpQuery.data])

  const resetDraft = useCallback(() => {
    const draft = emptyRosterDraft()
    setName(draft.name)
    setMembers(draft.members)
    setChiefOfStaffId(draft.chiefOfStaffId)
    setLeadFollowsFirst(true)
    setCosInstructions(draft.chiefOfStaffInstructions)
    setSequential(initialSetup?.sequential === true)
    setRoleSlots([])
    setToolSlots([])
    setSavedId(null)
    setStatus(null)
    setUnavailableParticipant(false)
    setAgentKindTab('api')
    setAgentKindTabTouched(false)
    setAgentSearch('')
    setMenu(null)
  }, [initialSetup])

  useEffect(() => {
    if (isOpen) resetDraft()
  }, [isOpen, resetDraft])

  const closeMenu = useCallback(() => setMenu(null), [])

  useEffect(() => {
    if (!menu) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMenu()
    }
    const onPointer = (event: Event) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeMenu()
      }
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointer)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointer)
    }
  }, [menu, closeMenu])

  const applyChiefOfStaff = useCallback((nextId: string | null, followsFirst = false) => {
    setLeadFollowsFirst(followsFirst)
    setChiefOfStaffId(nextId)
    // #739: leadership is the roster-level chief_of_staff_id only. Members are
    // merely scrubbed of legacy CoS stamps; no slot gymnastics remain.
    setMembers((prev) => stampCosRole(prev, nextId))
    setCosInstructions((prev) => (prev.trim() ? prev : DEFAULT_COS_STARTER))
    setStatus(null)
  }, [])

  const addFromAgent = useCallback((agent: TeamAgent) => {
    setMembers((prev) => {
      const next = addMember(prev, agent)
      if (!leadFollowsFirst) return next
      const lead = firstAgentLeadId(next)
      setChiefOfStaffId(lead)
      return stampCosRole(next, lead)
    })
    setStatus(null)
    closeMenu()
  }, [closeMenu, leadFollowsFirst])

  useEffect(() => {
    if (!isOpen) {
      initialMembersApplied.current = false
      return
    }
    if (initialMembersApplied.current || !initialMemberIds?.length || !agentsQuery.isFetched) return
    initialMembersApplied.current = true
    const registered = (agentsQuery.data?.data ?? []).filter((agent) => !agent.placeholder)
    for (const seatId of initialMemberIds) {
      // The rail names concrete CLI seats as "<cli>_agent", while the
      // roster's installed-agent catalog carries that CLI's literal id.
      const matches = registered.filter((agent) =>
        agent.id === seatId || agent.source === seatId ||
        (agent.kind === 'cli' && `${agent.id}_agent` === seatId),
      )
      if (matches.length === 1 && matches[0]) {
        addFromAgent(matches[0])
      } else {
        setUnavailableParticipant(true)
      }
    }
  }, [isOpen, initialMemberIds, agentsQuery.isFetched, agentsQuery.data, addFromAgent])

  const addFromRole = useCallback(
    (role: ComposableTeamRole) => {
      if (members.length === 0) return
      setRoleSlots((prev) => {
        if (!canAddRoleSlot(prev, role)) return prev
        return [...prev, newRoleSlot(role)]
      })
      closeMenu()
    },
    [members.length, closeMenu],
  )

  const addFromTool = useCallback(
    (addable: AddableTeamTool) => {
      if (members.length === 0) return
      setToolSlots((prev) => addToolSlot(prev, addable))
    },
    [members.length],
  )

  const removeFromAgent = useCallback((agent: Pick<TeamRosterMember, 'kind' | 'id' | 'source'>) => {
    setMembers((prev) => {
      const next = removeMember(prev, agent)
      if (next.length === 0) {
        setChiefOfStaffId(null)
        setLeadFollowsFirst(true)
        setRoleSlots([])
        setToolSlots([])
        return next
      }
      const lostLead = Boolean(chiefOfStaffId && agent.id === chiefOfStaffId)
      const followsFirst = leadFollowsFirst || lostLead
      if (followsFirst) {
        setLeadFollowsFirst(true)
        const lead = firstAgentLeadId(next)
        setChiefOfStaffId(lead)
        const stamped = stampCosRole(next, lead)
        setRoleSlots((slots) => unassignSlotsForMember(slots, agent))
        setToolSlots((slots) => pruneToolSlots(slots, stamped))
        return stamped
      }
      setRoleSlots((slots) => unassignSlotsForMember(slots, agent))
      setToolSlots((slots) => pruneToolSlots(slots, next))
      return next
    })
    closeMenu()
  }, [chiefOfStaffId, closeMenu, leadFollowsFirst])

  const removeSlot = useCallback(
    (slot: RoleSlot) => {
      if (slot.memberKey) {
        const prev = memberByKey(members, slot.memberKey)
        if (prev) setMembers((current) => setMemberRole(current, prev, 'default'))
      }
      setRoleSlots((slots) => removeRoleSlot(slots, slot.id))
    },
    [members],
  )

  const onAssignSlot = useCallback(
    (slot: RoleSlot, nextKey: string) => {
      const nextMember = memberByKey(members, nextKey) ?? null
      setMembers((prev) => applySlotMemberChange(prev, slot, nextMember))
      if (nextMember && chiefOfStaffId === nextMember.id) {
        applyChiefOfStaff(null, false)
      }
      setRoleSlots((slots) =>
        assignRoleSlot(slots, slot.id, nextMember ? memberKey(nextMember) : null),
      )
    },
    [applyChiefOfStaff, chiefOfStaffId, members],
  )

  // #840: matrix views derive from the same slots the card lists edit —
  // toggling a matrix cell mutates roleSlots/toolSlots directly.
  const roleMatrix = useMemo(() => deriveRoleMatrix(members, roleSlots), [members, roleSlots])
  const toolMatrix = useMemo(() => deriveToolMatrix(members, toolSlots), [members, toolSlots])
  // #1222: the topology reads the same members/tools the composer edits.
  const topology = useMemo(() => {
    const tools = serializeToolSlots(toolSlots)
    return buildRigTopology({
      id: savedId ?? '',
      name: name.trim(),
      members,
      tools,
      wires: deriveWiresFromTools(tools),
      chief_of_staff_id: chiefOfStaffId,
      sequential,
    })
  }, [savedId, name, members, toolSlots, chiefOfStaffId, sequential])

  // #1905: the relation the roster will actually be executed with, derived from
  // the stored `sequential` flag by the one shared rule. Not a local toggle and
  // not a type switch — `execute_roster` reads the same flag, so this cannot
  // disagree with what a send will do.
  const relation = relationForRoster({ sequential })
  const relationDisplay = RELATION_DISPLAY[relation]

  const clearForeignDrag = (event: React.DragEvent<HTMLElement>) => {
    try {
      event.dataTransfer.clearData('text/uri-list')
      event.dataTransfer.clearData('URL')
      event.dataTransfer.clearData('text/html')
    } catch {
      /* ignore */
    }
  }

  const onDragStart = (event: React.DragEvent<HTMLElement>, agent: TeamAgent) => {
    clearForeignDrag(event)
    event.dataTransfer.setData(DRAG_MIME, encodeDragAgent(agent))
    event.dataTransfer.setData('text/plain', encodeDragAgent(agent))
    event.dataTransfer.effectAllowed = 'copy'
    clearForeignDrag(event)
  }

  const onRoleDragStart = (event: React.DragEvent<HTMLElement>, role: ComposableTeamRole) => {
    if (members.length === 0) {
      event.preventDefault()
      return
    }
    clearForeignDrag(event)
    event.dataTransfer.setData(ROLE_DRAG_MIME, encodeDragRole(role))
    event.dataTransfer.setData('text/plain', encodeDragRole(role))
    event.dataTransfer.effectAllowed = 'copy'
    clearForeignDrag(event)
  }

  const onToolDragStart = (event: React.DragEvent<HTMLElement>, addable: AddableTeamTool) => {
    if (members.length === 0) {
      event.preventDefault()
      return
    }
    clearForeignDrag(event)
    event.dataTransfer.setData(TOOL_DRAG_MIME, encodeDragTool(addable))
    event.dataTransfer.setData('text/plain', encodeDragTool(addable))
    event.dataTransfer.effectAllowed = 'copy'
    clearForeignDrag(event)
  }

  const onDragOver = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault()
    if (dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, DRAG_MIME)) {
      event.dataTransfer.dropEffect = 'none'
      setDragOver(false)
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, TOOL_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, DRAG_MIME)
    ) {
      event.dataTransfer.dropEffect = 'none'
      setDragOver(false)
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, ROSTER_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, DRAG_MIME)
    ) {
      event.dataTransfer.dropEffect = 'none'
      setDragOver(false)
      return
    }
    event.dataTransfer.dropEffect = 'copy'
    setDragOver(true)
  }

  const onDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node)) return
    setDragOver(false)
  }

  const onDrop = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault()
    setDragOver(false)
    if (
      dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, DRAG_MIME)
    ) {
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, TOOL_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, DRAG_MIME)
    ) {
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, ROSTER_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, DRAG_MIME)
    ) {
      return
    }
    const raw = event.dataTransfer.getData(DRAG_MIME) || event.dataTransfer.getData('text/plain')
    if (parseDragRole(raw) && !parseDragAgent(raw)) return
    if (parseDragTool(raw) && !parseDragAgent(raw)) return
    if (parseDragRosterIndex(raw) !== null && !parseDragAgent(raw)) return
    const agent = parseDragAgent(raw)
    if (agent) addFromAgent(agent)
  }

  const onRosterDragStart = (event: React.DragEvent<HTMLElement>, index: number) => {
    event.stopPropagation()
    clearForeignDrag(event)
    event.dataTransfer.setData(ROSTER_DRAG_MIME, String(index))
    event.dataTransfer.setData('text/plain', String(index))
    event.dataTransfer.effectAllowed = 'move'
    clearForeignDrag(event)
  }

  const onRosterDragOver = (event: React.DragEvent<HTMLElement>) => {
    if (!dataTransferHasType(event.dataTransfer, ROSTER_DRAG_MIME)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
  }

  const onRosterDrop = (event: React.DragEvent<HTMLElement>, toIndex: number) => {
    const raw =
      event.dataTransfer.getData(ROSTER_DRAG_MIME) || event.dataTransfer.getData('text/plain')
    const fromIndex = parseDragRosterIndex(raw)
    if (fromIndex === null) return
    event.preventDefault()
    event.stopPropagation()
    setDragOver(false)
    const next = reorderMembers(members, fromIndex, toIndex)
    if (next === members) return
    setMembers(next)
    if (leadFollowsFirst) applyChiefOfStaff(firstAgentLeadId(next), true)
  }

  const onRoleDragOver = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault()
    if (!rolesUnlocked) {
      event.dataTransfer.dropEffect = 'none'
      setRoleDragOver(false)
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME)
    ) {
      event.dataTransfer.dropEffect = 'none'
      setRoleDragOver(false)
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, TOOL_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME)
    ) {
      event.dataTransfer.dropEffect = 'none'
      setRoleDragOver(false)
      return
    }
    event.dataTransfer.dropEffect = 'copy'
    setRoleDragOver(true)
  }

  const onRoleDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node)) return
    setRoleDragOver(false)
  }

  const onRoleDrop = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault()
    setRoleDragOver(false)
    if (!rolesUnlocked) return
    if (
      dataTransferHasType(event.dataTransfer, DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME)
    ) {
      return
    }
    if (
      dataTransferHasType(event.dataTransfer, TOOL_DRAG_MIME) &&
      !dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME)
    ) {
      return
    }
    const raw =
      event.dataTransfer.getData(ROLE_DRAG_MIME) || event.dataTransfer.getData('text/plain')
    if (parseDragAgent(raw) && !parseDragRole(raw)) return
    if (parseDragTool(raw) && !parseDragRole(raw)) return
    const role = parseDragRole(raw)
    if (role) addFromRole(role)
  }

  const onToolDragOver = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault()
    if (!toolsUnlocked) {
      event.dataTransfer.dropEffect = 'none'
      setToolDragOver(false)
      return
    }
    if (
      (dataTransferHasType(event.dataTransfer, DRAG_MIME) ||
        dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME) ||
        dataTransferHasType(event.dataTransfer, ROSTER_DRAG_MIME)) &&
      !dataTransferHasType(event.dataTransfer, TOOL_DRAG_MIME)
    ) {
      event.dataTransfer.dropEffect = 'none'
      setToolDragOver(false)
      return
    }
    event.dataTransfer.dropEffect = 'copy'
    setToolDragOver(true)
  }

  const onToolDragLeave = (event: React.DragEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node)) return
    setToolDragOver(false)
  }

  const onToolDrop = (event: React.DragEvent<HTMLElement>) => {
    event.preventDefault()
    setToolDragOver(false)
    if (!toolsUnlocked) return
    if (
      (dataTransferHasType(event.dataTransfer, DRAG_MIME) ||
        dataTransferHasType(event.dataTransfer, ROLE_DRAG_MIME) ||
        dataTransferHasType(event.dataTransfer, ROSTER_DRAG_MIME)) &&
      !dataTransferHasType(event.dataTransfer, TOOL_DRAG_MIME)
    ) {
      return
    }
    const raw =
      event.dataTransfer.getData(TOOL_DRAG_MIME) || event.dataTransfer.getData('text/plain')
    if (parseDragAgent(raw) && !parseDragTool(raw)) return
    if (parseDragRole(raw) && !parseDragTool(raw)) return
    const addable = parseDragTool(raw)
    if (addable) addFromTool(addable)
  }

  const saveMutation = useMutation({
    mutationFn: async () => {
      const trimmed = name.trim()
      if (!trimmed) {
        throw new Error('Group name is required.')
      }
      const stamped = stampCosRole(members, chiefOfStaffId)
      const tools = serializeToolSlots(toolSlots)
      const payload = {
        name: trimmed,
        members: stamped,
        tools,
        wires: deriveWiresFromTools(tools),
        chief_of_staff_id: chiefOfStaffId,
        chief_of_staff_instructions: chiefOfStaffId ? cosInstructions : '',
        sequential,
      }
      if (savedId) {
        return updateTeamRoster(savedId, payload)
      }
      return createTeamRoster(payload)
    },
    onSuccess: (roster: TeamRosterRecord) => {
      const nextMembers = (roster.members || [])
        .map(parseRosterMember)
        .filter((row): row is TeamRosterMember => row !== null)
      const nextCos = restoreCosId({
        members: nextMembers,
        chief_of_staff_id: roster.chief_of_staff_id,
      })
      setSavedId(roster.id)
      setName(roster.name)
      setMembers(stampCosRole(nextMembers, nextCos))
      setChiefOfStaffId(nextCos)
      setLeadFollowsFirst(!nextCos || nextCos === firstAgentLeadId(nextMembers))
      setCosInstructions(
        nextCos ? roster.chief_of_staff_instructions || DEFAULT_COS_STARTER : DEFAULT_COS_STARTER,
      )
      setRoleSlots(slotsFromMembers(stampCosRole(nextMembers, nextCos)))
      setToolSlots(slotsFromTools(parseTeamTools(roster.tools)))
      // `relationForRoster` reads the stored flag with `normalize_sequential`'s rules,
      // not JavaScript truthiness. `serialize_roster` publishes a real bool, but a
      // row that arrived with the string "false" would be read here as ON, shown
      // as a relay, and then written back as `sequential: true` on the next save
      // — a load turning a fan-out into a relay without anyone choosing to.
      setSequential(relationForRoster(roster) === 'sequential')
      queryClient.invalidateQueries({ queryKey: ['team-rosters'] })
      setStatus(
        `Saved roster “${roster.name}”. Relation: ${RELATION_DISPLAY[relationForRoster(roster)].name}.`,
      )
      if (!savedId) {
        // #793: creations (not saves of an existing roster) announce
        // themselves so the rail bumps the new team to the top.
        try {
          window.dispatchEvent(
            new CustomEvent(TEAM_CREATED_EVENT, { detail: { id: roster.id, name: roster.name } }),
          )
        } catch {
          /* non-window env */
        }
      }
    },
  })

  const loadRoster = (roster: TeamRosterRecord) => {
    setSavedId(roster.id)
    setName(roster.name)
    const nextMembers = (roster.members || [])
      .map(parseRosterMember)
      .filter((row): row is TeamRosterMember => row !== null)
    const nextCos = restoreCosId({
      members: nextMembers,
      chief_of_staff_id: roster.chief_of_staff_id,
    })
    setMembers(stampCosRole(nextMembers, nextCos))
    setChiefOfStaffId(nextCos)
    setLeadFollowsFirst(!nextCos || nextCos === firstAgentLeadId(nextMembers))
    setCosInstructions(
      nextCos ? roster.chief_of_staff_instructions || DEFAULT_COS_STARTER : DEFAULT_COS_STARTER,
    )
    setRoleSlots(slotsFromMembers(stampCosRole(nextMembers, nextCos)))
    setToolSlots(slotsFromTools(parseTeamTools(roster.tools)))
    // `relationForRoster` reads the stored flag with `normalize_sequential`'s rules,
    // not JavaScript truthiness. `serialize_roster` publishes a real bool, but a
    // row that arrived with the string "false" would be read here as ON, shown
    // as a relay, and then written back as `sequential: true` on the next save
    // — a load turning a fan-out into a relay without anyone choosing to.
    setSequential(relationForRoster(roster) === 'sequential')
    setStatus(null)
  }

  const savedRosters = Array.isArray(rostersQuery.data)
    ? rostersQuery.data
    : rostersQuery.data?.data ?? []

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Groups"
      size="2xl"
      className="max-h-[90vh]"
    >
      {/* #508/#780: the shell height is set once here; the pane content
          scrolls internally so switching facets never resizes the frame
          (REQ-910). */}
      <div className="flex h-[70vh] flex-col" data-testid="team-composer-body">
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
      <div className="space-y-4">
        <p className="text-sm text-base-content/60">
          Build a group: add API, CLI, and remote agents to collaborate on
          complex tasks.
        </p>

        <div className="flex flex-wrap items-end gap-2 pb-3 border-b border-base-300/60">
          <label className="flex flex-1 min-w-[14rem] flex-col gap-1 text-sm">
            <span className="font-medium text-xs text-base-content/70">Select group</span>
            <select
              className="select select-sm w-full"
              value={savedId ?? ''}
              aria-label="Select group"
              onChange={(event) => {
                const next = savedRosters.find((row) => row.id === event.target.value)
                if (next) loadRoster(next)
                else resetDraft()
              }}
            >
              <option value="" disabled={Boolean(savedId)}>Choose a group…</option>
              {savedRosters.map((row) => (
                <option key={row.id} value={row.id}>
                  {rosterOptionLabel(row)}
                </option>
              ))}
            </select>
          </label>

          {initialSetup?.goal && <p className="text-sm break-words min-w-0" data-testid="team-setup-goal">{initialSetup.goal}</p>}
          {/* The #892 Select-team redesign dropped the name input, but the
              save path still requires one — a new team could not be named
              at all. Restored alongside the team picker (#780 cluster). */}
          <label className="flex flex-1 min-w-[12rem] flex-col gap-1 text-sm">
            <span className="font-medium text-xs text-base-content/70">Group name</span>
            <input
              type="text"
              className="input input-sm w-full"
              value={name}
              aria-label="Group name"
              placeholder="e.g. Research Squad"
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={resetDraft}
          >
            <Plus className="h-4 w-4 mr-1" aria-hidden="true" />
            Create group
          </Button>
        </div>

        <fieldset
          className="rounded-lg border border-base-300 bg-base-200/40 px-3 py-2"
          data-testid="team-cos-fieldset"
        >
          <legend className="px-1 text-xs font-semibold uppercase tracking-[0.08em] text-base-content/45">
            Group lead
          </legend>
          <label className="flex flex-col gap-1 text-sm">
            <select
              className="select select-sm"
              value={
                leadFollowsFirst
                  ? FIRST_AGENT_VALUE
                  : (chiefOfStaffId ?? NO_COS_VALUE)
              }
              disabled={members.length === 0}
              aria-label="Chief of Staff"
              data-testid="team-cos-select"
              onChange={(event) => {
                const next = event.target.value
                if (next === FIRST_AGENT_VALUE) {
                  applyChiefOfStaff(firstAgentLeadId(members), true)
                  return
                }
                applyChiefOfStaff(next ? next : null, false)
              }}
            >
              <option value={FIRST_AGENT_VALUE}>First agent (roster #1)</option>
              {!leadFollowsFirst && !chiefOfStaffId ? (
                <option value={NO_COS_VALUE} hidden />
              ) : null}
              {cosChoices.map((member) => (
                <option key={`${member.kind}:${member.id}`} value={member.id}>
                  {agentDisplayName(member)}
                </option>
              ))}
            </select>
          </label>
          {members.length === 0 ? (
            <p className="mt-2 text-xs text-base-content/50">{COS_EMPTY_ROSTER_HINT}</p>
          ) : (
            <p className="mt-2 text-xs text-base-content/50" data-testid="team-lead-hint">
              The group lead is the primary agent you converse with directly.
              Other group members assist the lead either as internal tools or
              via direct handoff. Remotes stay off this list until runtime can inject a CoS brief.
            </p>
          )}          {instructionsOpen ? (
            <Textarea
              id="team-cos-instructions"
              data-testid="team-cos-instructions"
              label="How to use this group"
              size="sm"
              rows={3}
              disabled={!chiefOfStaffId}
              value={chiefOfStaffId ? cosInstructions : ''}
              onChange={(event) => setCosInstructions(event.target.value)}
              placeholder={COS_INSTRUCTIONS_HELPER}
              aria-label="Chief of Staff instructions"
            />
          ) : (
            <button
              type="button"
              className="btn btn-ghost btn-xs mt-2"
              onClick={() => setInstructionsOpen(true)}
            >
              Edit instructions…
            </button>
          )}
        </fieldset>

        <TeamSequentialToggle
          members={members}
          on={sequential}
          onChange={(next) => {
            setSequential(next)
            setStatus(null)
          }}
        />

        {/* Relation describes the saved mode even when some members do not
            support this control. Hiding the switch never changes that mode. */}
        <div className="os-composer-relation" data-testid="composer-relation" data-relation={relation}>
          <span className="os-composer-relation__name">{relationDisplay.name}</span>
          <span className="os-composer-relation__short">{relationDisplay.short}</span>
          <span className="os-composer-relation__summary">{relationDisplay.summary}</span>
          {!supportsSequentialRun(members) ? (
            <span className="os-composer-relation__note" data-testid="composer-relation-no-switch">
              {members.length === 0
                ? 'The one-at-a-time switch appears once the roster is made of API or CLI members.'
                : 'One-at-a-time controls require supported API or CLI members. This roster is saved to run ' +
                  (relation === 'sequential' ? 'one at a time in roster order.' : 'all at once.')}
            </span>
          ) : null}
        </div>

        {saveMutation.isError && (
          <Alert type="error">
            {saveMutation.error instanceof Error
              ? saveMutation.error.message
              : 'Failed to save roster.'}
          </Alert>
        )}
        {status && (
          <Alert type="success">{status}</Alert>
        )}
        {unavailableParticipant && !savedId ? (
          <Alert type="warning">A requested participant is unavailable in the group catalog.</Alert>
        ) : null}

        {/* #892 redesign dropped the save control entirely — saveMutation had
            no trigger, so no roster could ever be persisted. Restored (#780). */}
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => saveMutation.mutate()}
            disabled={saveMutation.isPending}
          >
            {saveMutation.isPending ? 'Saving…' : 'Save roster'}
          </Button>          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <section
            aria-label="Team roster drop zone"
            data-testid="team-drop-zone"
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            className={`min-h-[18rem] rounded-xl border-2 border-dashed px-4 py-4 transition-colors ${
              dragOver
                ? 'border-primary bg-base-200'
                : 'border-base-content/25 bg-base-200/70'
            }`
          }>
            <div className="mb-3 flex items-center gap-2 text-sm font-medium text-base-content/70">
              <Users className="h-4 w-4" aria-hidden="true" />
              <span>Group members</span>
              {members.length > 0 ? (
                <GroupAvatar
                  members={members}
                  size="sm"
                  label={`${members.length} member${members.length === 1 ? '' : 's'} in this group`}
                />
              ) : null}
              <span
                className="ml-auto text-xs font-normal text-base-content/45"
                data-testid="group-chat-member-count"
              >
                {members.length} {members.length === 1 ? 'member' : 'members'}
              </span>
            </div>
            {members.length === 0 ? (
              <div className="flex h-[13rem] flex-col items-center justify-center text-center text-base-content/45">
                <p className="text-sm font-medium tracking-wide">drop agents here</p>
                <p className="mt-1 max-w-xs text-xs">
                  Drag from the available list, or use the context menu Add action.
                </p>
              </div>
            ) : (
              <ul className="flex flex-col gap-2 os-scrollable-picker-list pr-1" aria-label="Roster members">
                {members.map((member, index) => {
                  const agent: TeamAgent = {
                    id: member.id,
                    name: member.id,
                    kind: member.kind,
                    source: member.source,
                  }
                  // #839: the roster's first agent IS the Team Lead while the
                  // lead follows roster order; otherwise the explicit CoS pick.
                  const isLead = leadFollowsFirst
                    ? index === 0
                    : Boolean(chiefOfStaffId) && member.id === chiefOfStaffId
                  return (
                    <li key={`${member.kind}:${member.source}`}>
                      <article
                        draggable
                        data-testid="roster-member"
                        data-index={index}
                        data-is-lead={isLead ? 'true' : 'false'}
                        className="flex flex-wrap items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2 cursor-grab active:cursor-grabbing"
                        onDragStart={(event) => onRosterDragStart(event, index)}
                        onDragOver={onRosterDragOver}
                        onDrop={(event) => onRosterDrop(event, index)}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          setMenu({
                            mode: 'remove',
                            agent,
                            x: event.clientX,
                            y: event.clientY,
                            host: contextMenuHost(event.currentTarget),
                          })
                        }}
                      >
                        <GripVertical className="h-4 w-4 shrink-0 text-base-content/40" aria-hidden="true" />
                        {/* The ordinal is NOT a scheduling claim here, so it stays for
                            every relation. It is the index the CoS picker refers
                            to — "First agent (roster #1)" — and `leadFollowsFirst`
                            resolves the lead from position 0 whichever relation
                            the roster has, so removing the number would leave
                            that label pointing at nothing. Where order really is
                            the run order, the diagram says `step n` instead, and
                            only when `sequential` is set. */}
                        <span
                          className="badge badge-ghost badge-sm font-mono"
                          data-testid="roster-index"
                        >
                          {index + 1}
                        </span>
                        <span className="font-medium">{agentDisplayName(member)}</span>
                        {isLead ? (
                          <span
                            className="badge badge-sm border-amber-300/60 bg-amber-100/70 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300"
                            data-testid="roster-lead-badge"
                          >
                            👑 Lead
                          </span>
                        ) : COS_ELIGIBLE_KINDS.includes(member.kind) ? (
                          <DelegationToggle
                            memberId={member.id}
                            toolSlots={toolSlots}
                            onSet={(next) =>
                              setToolSlots((prev) => {
                                const stripped = prev.filter(
                                  (slot) =>
                                    !(
                                      (slot.tool.type === 'as_tool' && slot.tool.agent === member.id) ||
                                      (slot.tool.type === 'handoff' && slot.tool.to === member.id)
                                    ),
                                )
                                return [...stripped, newToolSlot(next)]
                              })
                            }
                          />
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs ml-auto"
                          onClick={() => removeFromAgent(member)}
                        >
                          Remove
                        </button>
                      </article>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section aria-label="Available agents" className="min-h-[18rem]">
            <div className="mb-3 text-sm font-medium text-base-content/70">Add agents</div>
            {agentsQuery.isPending && availableAgents.length === 0 ? (
              <p className="text-sm text-base-content/45">Loading agents…</p>
            ) : (
              <>
                <div className="mb-2 flex min-w-0 items-center gap-2">
                  <label className="min-w-0 flex-1">
                    <span className="sr-only">Search available agents</span>
                    <input
                      ref={agentSearchRef}
                      type="search"
                      className="input input-sm w-full min-w-0"
                      placeholder="Name or ID"
                      value={agentSearch}
                      onChange={(event) => {
                        setAgentSearch(event.target.value)
                        closeMenu()
                      }}
                    />
                  </label>
                  {agentSearch && (
                    <button type="button" className="btn btn-ghost btn-sm shrink-0" aria-label="Clear agent search" onClick={() => {
                      setAgentSearch('')
                      closeMenu()
                      agentSearchRef.current?.focus()
                    }}>
                      Clear
                    </button>
                  )}
                </div>
                <Tabs
                  tabs={AVAILABLE_AGENT_KINDS.map((kind) => ({
                    key: kind,
                    label: (
                      <span data-testid={`available-agents-kind-${kind}`}>
                        {`${AVAILABLE_AGENT_KIND_LABEL[kind]} (${agentSearch.trim() ? `${matchingAgentsByKind[kind].length}/` : ''}${agentsByKind[kind].length})`}
                      </span>
                    ),
                  }))}
                  activeTab={activeAgentKind}
                  onChange={(key) => {
                    setAgentKindTabTouched(true)
                    setAgentKindTab(key as AvailableAgentKind)
                    closeMenu()
                  }}
                  size="sm"
                  className="mb-2"
                />
                <div
                  className="flex max-h-[22rem] flex-col overflow-y-auto pr-1"
                  data-testid="available-agents-scroller"
                >
                  <div data-testid={`available-agents-group-${activeAgentKind}`}>
                    <ul
                      className="flex flex-col gap-1 pr-1"
                      aria-label="Available agents list"
                      role="list"
                    >
                      {matchingAgentsByKind[activeAgentKind].length === 0 ? (
                        <li className="px-2 py-1 text-xs text-base-content/40" aria-live="polite">
                          {agentSearch.trim() ? `No ${AVAILABLE_AGENT_KIND_LABEL[activeAgentKind]} agents match your search.` : 'None'}
                        </li>
                      ) : (
                        matchingAgentsByKind[activeAgentKind].map((agent) => {
                          const already = rosterHasMember(members, agent)
                          return (
                            <li
                              key={`${agent.kind}:${agent.source}`}
                              draggable
                              onDragStart={(event) => onDragStart(event, agent)}
                              onContextMenu={(event) => {
                                event.preventDefault()
                                setMenu({
                                  mode: already ? 'remove' : 'add',
                                  agent,
                                  x: event.clientX,
                                  y: event.clientY,
                                  host: contextMenuHost(event.currentTarget),
                                })
                              }}
                              className="flex cursor-grab items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2 active:cursor-grabbing"
                            >
                              <div className="flex w-full items-center gap-2">
                                <span className="min-w-0 flex-1 truncate font-medium">
                                  {agentDisplayName(agent)}
                                </span>
                                {agent.placeholder && (
                                  <Badge type="ghost" size="xs">
                                    placeholder
                                  </Badge>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-xs"
                                  disabled={already}
                                  onClick={() => addFromAgent(agent)}
                                >
                                  Add
                                </button>
                              </div>
                            </li>
                          )
                        })
                      )}
                    </ul>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>

        {/* #780: facet tabs live BELOW the roster — switching swaps the
            configuration facet without the roster scrolling away. */}
        <Tabs
          tabs={[
            { key: 'roles', label: 'Roles' },
            { key: 'tools', label: 'Tools' },
            { key: 'topology', label: 'Topology' },
            { key: 'catalog', label: 'Catalog' },
          ]}
          activeTab={tier}
          onChange={(key) => setTier(key as typeof tier)}
          size="sm"
          className="my-3 shrink-0"
        />

        {tier === 'roles' && (
        <div
          className={`grid gap-4 lg:grid-cols-2 ${rolesUnlocked ? '' : 'opacity-60'}`}
          data-testid="team-roles-pane"
          aria-disabled={!rolesUnlocked}
        >
          {/* #840: Roles × Members matrix — one row per role, one column per
              operative (role-free) member. Radio cells keep single-assignment
              honest and the columns already exclude role holders. */}
          {rolesUnlocked && members.length > 0 && (
            <section className="lg:col-span-2 overflow-x-auto" aria-label="Roles assignment matrix" data-testid="team-roles-matrix">
              <table className="table table-xs">
                <thead>
                  <tr>
                    <th className="sticky left-0 bg-base-100">Role \ Member</th>
                    {roleMatrix.columns.map((member) => (
                      <th key={memberKey(member)} className="whitespace-nowrap">{agentDisplayName(member)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {roleMatrix.rows.map((row) => (
                    <tr key={row.role}>
                      <th className="sticky left-0 bg-base-100 whitespace-nowrap">{row.role}</th>
                      {roleMatrix.columns.map((member) => {
                        const checked = row.assignedKey === memberKey(member)
                        return (
                          <td key={memberKey(member)} className="text-center">
                            <input
                              type="radio"
                              name={`role-matrix-${row.role}`}
                              className="radio radio-xs"
                              checked={checked}
                              disabled={!row.slot}
                              aria-label={`Assign ${row.role} to ${agentDisplayName(member)}`}
                              data-testid={`team-role-cell-${row.role}-${member.id}`}
                              onChange={() => {
                                if (row.slot) onAssignSlot(row.slot, memberKey(member))
                              }}
                            />
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-1 text-[11px] text-base-content/50">
                Radio per row = one member per role. Members holding a role are excluded from columns.
              </p>
            </section>
          )}
          <section
            aria-label="Team roles drop zone"
            data-testid="team-roles-drop-zone"
            onDragOver={onRoleDragOver}
            onDragLeave={onRoleDragLeave}
            onDrop={onRoleDrop}
            className={`min-h-[12rem] rounded-xl border-2 border-dashed px-4 py-4 transition-colors ${
              roleDragOver && rolesUnlocked
                ? 'border-primary bg-base-200'
                : 'border-base-content/25 bg-base-200/70'
            }`}
          >
            <div className="mb-3 flex items-center gap-2 text-sm font-medium text-base-content/70">
              <Tags className="h-4 w-4" aria-hidden="true" />
              Roles
            </div>
            {!rolesUnlocked ? (
              <p className="text-sm text-base-content/45" data-testid="team-roles-locked-hint">
                {COS_EMPTY_ROSTER_HINT}
              </p>
            ) : roleSlots.length === 0 ? (
              <div className="flex h-[8rem] flex-col items-center justify-center text-center text-base-content/45">
                <p className="text-sm font-medium tracking-wide">drop roles here</p>
                <p className="mt-1 max-w-xs text-xs">
                  Drag from the available list, or use Add. Assign an unroled roster agent to each
                  slot.
                </p>
              </div>
            ) : (
              <ul className="flex flex-col gap-2 os-scrollable-picker-list pr-1" aria-label="Role slots">
                {roleSlots.map((slot) => {
                  const choices = assignableMembersForSlot(members, slot)
                  return (
                    <li key={slot.id}>
                      <article
                        className="flex flex-wrap items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2"
                        data-testid="team-role-slot"
                        data-role={slot.role}
                      >
                        <span className="font-medium">{slot.role}</span>
                        <label className="sr-only" htmlFor={`role-slot-${slot.id}`}>
                          Assign {slot.role}
                        </label>
                        <select
                          id={`role-slot-${slot.id}`}
                          className="select select-xs"
                          value={slot.memberKey ?? ''}
                          aria-label={`Assign ${slot.role}`}
                          data-testid={`team-role-assign-${slot.role}`}
                          onChange={(event) => onAssignSlot(slot, event.target.value)}
                        >
                          <option value="">Unassigned</option>
                          {choices.map((member) => (
                            <option key={memberKey(member)} value={memberKey(member)}>
                              {agentDisplayName(member)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs ml-auto"
                          aria-label={`Remove ${slot.role} role`}
                          onClick={() => removeSlot(slot)}
                        >
                          Remove
                        </button>
                      </article>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section aria-label="Available roles" className="min-h-[12rem]">
            <div className="mb-3 text-sm font-medium text-base-content/70">Available roles</div>
            {!rolesUnlocked ? (
              <p className="text-sm text-base-content/45">{COS_EMPTY_ROSTER_HINT}</p>
            ) : (
              <ul
                className="flex max-h-[14rem] flex-col gap-1 os-scrollable-picker-list overflow-y-auto pr-1"
                aria-label="Available roles list"
                role="list"
              >
                {COMPOSABLE_TEAM_ROLES.map((role) => {
                  const blocked = !canAddRoleSlot(roleSlots, role)
                  return (
                    <li
                      key={role}
                      draggable={!blocked}
                      onDragStart={(event) => onRoleDragStart(event, role)}
                      className="flex cursor-grab items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2 active:cursor-grabbing"
                      data-testid={`available-role-${role}`}
                    >
                      <span className="min-w-0 flex-1 truncate font-medium">{role}</span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        disabled={blocked}
                        aria-label={`Add ${role} role`}
                        onClick={() => addFromRole(role)}
                      >
                        Add
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        </div>
        )}

        {tier === 'tools' && (
        <div
          className={`grid gap-4 lg:grid-cols-2 ${toolsUnlocked ? '' : 'opacity-60'}`}
          data-testid="team-tools-pane"
          aria-disabled={!toolsUnlocked}
        >
          {/* #840: Tools × Members matrix — one row per tool slot, one column
              per member not exposed as a tool. mcp cells are checkboxes (empty
              agents = everyone); [All Members] toggles the whole row. */}
          {toolsUnlocked && toolMatrix.rows.length > 0 && (
            <section className="lg:col-span-2 overflow-x-auto" aria-label="Tools capability matrix" data-testid="team-tools-matrix">
              <table className="table table-xs">
                <thead>
                  <tr>
                    <th className="sticky left-0 bg-base-100">Tool \ Member</th>
                    <th className="text-center whitespace-nowrap">All Members</th>
                    {toolMatrix.columns.map((member) => (
                      <th key={memberKey(member)} className="text-center whitespace-nowrap">{agentDisplayName(member)}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {toolMatrix.rows.map((row) => {
                    const columnIds = toolMatrix.columns.map((m) => m.id)
                    if (row.toolType !== 'mcp') {
                      return (
                        <tr key={row.key}>
                          <th className="sticky left-0 bg-base-100 whitespace-nowrap">{row.label}</th>
                          <td className="text-center text-base-content/40" colSpan={toolMatrix.columns.length + 1}>—</td>
                        </tr>
                      )
                    }
                    const mcpTool = row.tool as Extract<TeamToolDraft, { type: 'mcp' }>
                    return (
                      <tr key={row.key}>
                        <th className="sticky left-0 bg-base-100 whitespace-nowrap">{row.label}</th>
                        <td className="text-center">
                          <input
                            type="checkbox"
                            className="checkbox checkbox-xs"
                            checked={row.allSelected}
                            aria-label={`${row.label} available to all members`}
                            data-testid={`team-tool-cell-all-${row.key}`}
                            onChange={() => {
                              // [All Members] = back to the empty (everyone) set.
                              setToolSlots((prev) =>
                                updateToolSlot(prev, row.slotId, { ...mcpTool, agents: [] }),
                              )
                            }}
                          />
                        </td>
                        {toolMatrix.columns.map((member) => (
                          <td key={memberKey(member)} className="text-center">
                            <input
                              type="checkbox"
                              className="checkbox checkbox-xs"
                              checked={row.allSelected || row.agents.includes(member.id)}
                              aria-label={`${row.label} available to ${agentDisplayName(member)}`}
                              data-testid={`team-tool-cell-${row.key}-${member.id}`}
                              onChange={() => {
                                setToolSlots((prev) =>
                                  updateToolSlot(prev, row.slotId,
                                    toggleToolMatrixCell(mcpTool, member.id, columnIds),
                                  ),
                                )
                              }}
                            />
                          </td>
                        ))}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <p className="mt-1 text-[11px] text-base-content/50">
                Empty set = available to everyone. Agents exposed as tools are excluded from columns.
              </p>
            </section>
          )}
          <section
            aria-label="Team tools drop zone"
            data-testid="team-tools-drop-zone"
            onDragOver={onToolDragOver}
            onDragLeave={onToolDragLeave}
            onDrop={onToolDrop}
            className={`min-h-[12rem] rounded-xl border-2 border-dashed px-4 py-4 transition-colors ${
              toolDragOver && toolsUnlocked
                ? 'border-primary bg-base-200'
                : 'border-base-content/25 bg-base-200/70'
            }`}
          >
            <div className="mb-3 flex items-center gap-2 text-sm font-medium text-base-content/70">
              <Wrench className="h-4 w-4" aria-hidden="true" />
              Tools
            </div>
            {!toolsUnlocked ? (
              <p className="text-sm text-base-content/45" data-testid="team-tools-locked-hint">
                {COS_EMPTY_ROSTER_HINT}
              </p>
            ) : toolSlots.length === 0 ? (
              <div className="flex h-[8rem] flex-col items-center justify-center text-center text-base-content/45">
                <p className="text-sm font-medium tracking-wide">drop tools here</p>
                <p className="mt-1 max-w-xs text-xs">
                  Add handoff, as_tool, or an MCP server. Empty MCP agents means every roster
                  member.
                </p>
              </div>
            ) : (
              <ul className="flex flex-col gap-2 os-scrollable-picker-list pr-1" aria-label="Tool slots">
                {toolSlots.map((slot) => {
                  const tool = slot.tool
                  return (
                    <li key={slot.id}>
                      <article
                        className="flex flex-col gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2"
                        data-testid="team-tool-slot"
                        data-tool-type={tool.type}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">
                            {tool.type === 'mcp' ? `mcp:${tool.server}` : tool.type}
                          </span>
                          <button
                            type="button"
                            className="btn btn-ghost btn-xs ml-auto"
                            aria-label={`Remove ${tool.type} tool`}
                            onClick={() => setToolSlots((prev) => removeToolSlot(prev, slot.id))}
                          >
                            Remove
                          </button>
                        </div>
                        {tool.type === 'handoff' ? (
                          <div className="flex flex-wrap gap-2">
                            <label className="flex min-w-[8rem] flex-1 flex-col gap-1 text-xs">
                              <span>Target</span>
                              <select
                                className="select select-xs"
                                value={tool.to}
                                aria-label="Handoff target agent"
                                data-testid="team-tool-handoff-to"
                                onChange={(event) =>
                                  setToolSlots((prev) =>
                                    updateToolSlot(prev, slot.id, {
                                      ...tool,
                                      to: event.target.value,
                                    }),
                                  )
                                }
                              >
                                <option value="">Select agent</option>
                                {members.map((member) => (
                                  <option key={memberKey(member)} value={member.id}>
                                    {agentDisplayName(member)}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="flex min-w-[8rem] flex-1 flex-col gap-1 text-xs">
                              <span>From</span>
                              <select
                                className="select select-xs"
                                value={tool.from ?? ''}
                                aria-label="Handoff from agent"
                                data-testid="team-tool-handoff-from"
                                onChange={(event) => {
                                  const nextFrom = event.target.value
                                  const next = nextFrom
                                    ? { type: 'handoff' as const, to: tool.to, from: nextFrom }
                                    : { type: 'handoff' as const, to: tool.to }
                                  setToolSlots((prev) => updateToolSlot(prev, slot.id, next))
                                }}
                              >
                                <option value="">First agent</option>
                                {members.map((member) => (
                                  <option key={memberKey(member)} value={member.id}>
                                    {agentDisplayName(member)}
                                  </option>
                                ))}
                              </select>
                            </label>
                          </div>
                        ) : null}
                        {tool.type === 'as_tool' ? (
                          <label className="flex min-w-[8rem] flex-col gap-1 text-xs">
                            <span>Agent as tool</span>
                            <select
                              className="select select-xs"
                              value={tool.agent}
                              aria-label="Agent exposed as a tool"
                              data-testid="team-tool-as-tool-agent"
                              onChange={(event) =>
                                setToolSlots((prev) =>
                                  updateToolSlot(prev, slot.id, {
                                    type: 'as_tool',
                                    agent: event.target.value,
                                  }),
                                )
                              }
                            >
                              <option value="">Select agent</option>
                              {members.map((member) => (
                                <option key={memberKey(member)} value={member.id}>
                                  {agentDisplayName(member)}
                                </option>
                              ))}
                            </select>
                          </label>
                        ) : null}
                        {tool.type === 'mcp' ? (
                          <fieldset className="flex flex-col gap-1" data-testid="team-tool-mcp-agents">
                            <legend className="text-xs">Agents</legend>
                            <p className="text-[11px] text-base-content/50">
                              Unset / empty = available to all roster agents.
                            </p>
                            {members.map((member) => {
                              const checked = tool.agents.includes(member.id)
                              return (
                                <label
                                  key={memberKey(member)}
                                  className="flex items-center gap-2 text-xs"
                                >
                                  <input
                                    type="checkbox"
                                    className="checkbox checkbox-xs"
                                    checked={checked}
                                    aria-label={`Lock ${tool.server} to ${agentDisplayName(member)}`}
                                    onChange={(event) => {
                                      const nextAgents = event.target.checked
                                        ? [...tool.agents, member.id]
                                        : tool.agents.filter((id) => id !== member.id)
                                      setToolSlots((prev) =>
                                        updateToolSlot(prev, slot.id, {
                                          type: 'mcp',
                                          server: tool.server,
                                          agents: nextAgents,
                                        }),
                                      )
                                    }}
                                  />
                                  {agentDisplayName(member)}
                                </label>
                              )
                            })}
                          </fieldset>
                        ) : null}
                      </article>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>

          <section aria-label="Available tools" className="min-h-[12rem]">
            <div className="mb-3 text-sm font-medium text-base-content/70">Available tools</div>
            {!toolsUnlocked ? (
              <p className="text-sm text-base-content/45">{COS_EMPTY_ROSTER_HINT}</p>
            ) : (
              <ul
                className="flex max-h-[14rem] flex-col gap-1 os-scrollable-picker-list overflow-y-auto pr-1"
                aria-label="Available tools list"
                role="list"
              >
                {BUILTIN_TEAM_TOOLS.map((type) => (
                  <li
                    key={type}
                    draggable
                    onDragStart={(event) => onToolDragStart(event, { type })}
                    className="flex cursor-grab items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2 active:cursor-grabbing"
                    data-testid={`available-tool-${type}`}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">{type}</span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      aria-label={`Add ${type} tool`}
                      onClick={() => addFromTool({ type })}
                    >
                      Add
                    </button>
                  </li>
                ))}
                {mcpChoices.map((server) => (
                  <li
                    key={`mcp:${server.name}`}
                    draggable
                    onDragStart={(event) =>
                      onToolDragStart(event, { type: 'mcp', server: server.name })
                    }
                    className="flex cursor-grab items-center gap-2 rounded-lg border border-base-300 bg-base-100 px-3 py-2 active:cursor-grabbing"
                    data-testid={`available-tool-mcp-${server.name}`}
                  >
                    <span className="min-w-0 flex-1 truncate font-medium">
                      mcp:{server.label}
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      aria-label={`Add ${server.label} MCP tool`}
                      onClick={() => addFromTool({ type: 'mcp', server: server.name })}
                    >
                      Add
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
        )}

        {tier === 'topology' && (
          <div data-testid="team-topology-pane">
            <RigTopologyView topology={topology} />
          </div>
        )}

        {tier === 'catalog' && (
          <div className="border-t border-base-300 pt-3" aria-label="Get more groups">
            <InstallCatalog surface="teams" />
          </div>
        )}
      </div>
      </div>

      {menu && menu.host
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label={`Actions for ${agentDisplayName(menu.agent)}`}
              className="fixed z-[80] min-w-[10rem] rounded-lg border border-base-300 bg-neutral py-1 text-sm text-neutral-content shadow-xl"
              style={(() => {
                const vw = typeof window !== 'undefined' ? window.innerWidth : 1024
                const vh = typeof window !== 'undefined' ? window.innerHeight : 768
                return {
                  left: Math.max(8, Math.min(menu.x, vw - CONTEXT_MENU_W - 8)),
                  top: Math.max(8, Math.min(menu.y, vh - CONTEXT_MENU_H - 8)),
                }
              })()}
            >
              {menu.mode === 'add' ? (
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-base-300/50"
                  onClick={() => addFromAgent(menu.agent)}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-base-300/50"
                  onClick={() => removeFromAgent(menu.agent)}
                >
                  Remove
                </button>
              )}
            </div>,
            menu.host,
          )
        : null}
      </div>
    </Modal>
  )
}

/**
 * #839 — per-member delegation toggle in the roster list: `as tool` (the
 * lead calls the member via its tool) or `handoff` (the lead passes the turn
 * over). Inline segmented control replacing the old hidden-in-Tools-tab
 * wiring; the choice lands in the same toolSlots the Tools pane serializes,
 * so both views stay one source of truth.
 */
function DelegationToggle({
  memberId,
  toolSlots,
  onSet,
}: {
  memberId: string
  toolSlots: ToolSlot[]
  onSet: (next: TeamToolDraft) => void
}) {
  const current: 'as_tool' | 'handoff' | null = toolSlots.some(
    (slot) => slot.tool.type === 'as_tool' && slot.tool.agent === memberId,
  )
    ? 'as_tool'
    : toolSlots.some((slot) => slot.tool.type === 'handoff' && slot.tool.to === memberId)
      ? 'handoff'
      : null
  const setMode = (mode: 'as_tool' | 'handoff') => {
    if (current === mode) return
    onSet(mode === 'as_tool' ? { type: 'as_tool', agent: memberId } : { type: 'handoff', to: memberId })
  }
  return (
    <span
      className="inline-flex overflow-hidden rounded-full border border-base-300 text-[11px] leading-none"
      data-testid="delegation-toggle"
      data-member={memberId}
      role="group"
      aria-label={`How the lead uses ${memberId}`}
    >
      <button
        type="button"
        className={`px-2 py-1 transition-colors ${
          current === 'as_tool'
            ? 'bg-primary/15 font-semibold text-primary'
            : 'text-base-content/55 hover:bg-base-200'
        }`}
        aria-pressed={current === 'as_tool'}
        data-testid="delegation-as-tool"
        onClick={() => setMode('as_tool')}
      >
        as tool
      </button>
      <button
        type="button"
        className={`px-2 py-1 transition-colors ${
          current === 'handoff'
            ? 'bg-primary/15 font-semibold text-primary'
            : 'text-base-content/55 hover:bg-base-200'
        }`}
        aria-pressed={current === 'handoff'}
        data-testid="delegation-handoff"
        onClick={() => setMode('handoff')}
      >
        handoff
      </button>
    </span>
  )
}
