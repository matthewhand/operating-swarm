import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Monitor } from 'lucide-react'
import { Button, Modal, Select } from './DaisyUI'
import {
  addTeamRosterMember,
  removeTeamRosterMember,
  fetchBlueprints,
  fetchTeamAgents,
  fetchTeamRoster,
  type Blueprint,
  type TeamRosterRecord,
} from '../lib/api'
import { relationForRoster } from '../lib/groupingTaxonomy'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
import { catalogLabel } from '../lib/supportAgent'
import {
  assignedTeamBlueprintId,
  saveTeamEdit,
} from '../lib/teamEdits'
import { fetchTeamRosters, parseTeamRosters } from '../lib/teamRosters'
import { openSettingsSheet } from './settings/kernel'
import PersonaRoster from './PersonaRoster'
import { declaredRosterForTeam } from '../lib/declaredRoster'
import { LibraryScopeBar } from './LibraryScopeBar'
import {
  AgentEditDescriptor,
  resolveEditDescriptor,
  type AgentEditKind,
  type AgentEditTabId,
} from '../lib/agentEditCapabilities'

export {
  OPEN_TEAM_EDITOR_EVENT,
  openTeamEditor,
} from './teamEditorKernel'
export type { OpenTeamEditorDetail } from './teamEditorKernel'

const EMPTY_BLUEPRINTS: Blueprint[] = []

export interface TeamEditorProps {
  isOpen: boolean
  onClose: () => void
  teamId: string | null
  teamName?: string | null
  kind?: AgentEditKind | AgentEditDescriptor
  initialTab?: AgentEditTabId
}

/**
 * Team-scoped editor overlay (REQ-81 / #433 / #2289).
 *
 * Uses the AgentEditDescriptor capability hierarchy:
 *   - Chat / discussion agents: Details | Library | Members
 *   - Computer-capable agents: Details | Library | Computer
 *   - No-computer agents: Details | Library
 */
export function TeamEditor({
  isOpen,
  onClose,
  teamId,
  teamName,
  kind,
  initialTab,
}: TeamEditorProps) {
  const id = (teamId || '').trim()
  const label = teamName?.trim() || id || 'team'
  const [blueprintId, setBlueprintId] = useState('')

  const rosterQuery = useQuery({
    queryKey: ['team-roster', id],
    queryFn: () => fetchTeamRoster(id),
    enabled: isOpen && Boolean(id),
    retry: false,
  })
  const savedRoster = rosterQuery.data
  const groupChat = Boolean(
    savedRoster && savedRoster.id === id && Array.isArray(savedRoster.members) &&
    relationForRoster(savedRoster) === 'concurrent',
  )
  const descriptor = useMemo(() => {
    if (groupChat) return resolveEditDescriptor('members_capable')
    if (kind instanceof AgentEditDescriptor && !kind.hasMembers) return kind
    return resolveEditDescriptor(kind === 'computer_capable' ? kind : 'no_computer')
  }, [groupChat, kind])

  const [requestedTab, setActiveTab] = useState<AgentEditTabId>(initialTab ?? 'details')
  const activeTab = descriptor.supportsTab(requestedTab) ? requestedTab : 'details'

  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    enabled: isOpen,
    retry: 1,
  })
  const teamsQuery = useQuery({
    queryKey: ['team-rosters'],
    queryFn: fetchTeamRosters,
    enabled: isOpen,
    retry: 1,
  })

  const catalog = useMemo(
    () => blueprintsQuery.data?.data ?? EMPTY_BLUEPRINTS,
    [blueprintsQuery.data],
  )
  const rosterTeam = useMemo(
    () => parseTeamRosters(teamsQuery.data).find((team) => team.id === id),
    [teamsQuery.data, id],
  )

  useEffect(() => {
    if (!isOpen || !id) return
    setBlueprintId(
      assignedTeamBlueprintId(
        { id, blueprintId: rosterTeam?.blueprintId || rosterTeam?.blueprint || '' },
        catalog.map((item) => item.id),
      ),
    )
  }, [isOpen, id, catalog, rosterTeam?.blueprintId, rosterTeam?.blueprint])

  const persistBlueprint = (nextId: string) => {
    setBlueprintId(nextId)
    saveTeamEdit(id, { blueprintId: nextId })
  }

  const roster = useMemo(
    () =>
      declaredRosterForTeam(
        { id, blueprintId, blueprint: blueprintId },
        catalog,
      ),
    [id, blueprintId, catalog],
  )

  const openBlueprintInSettings = () => {
    const assigned = blueprintId || assignedTeamBlueprintId({ id }, catalog.map((item) => item.id))
    if (!assigned) return
    onClose()
    openSettingsSheet({ section: 'blueprint', blueprintId: assigned })
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`Edit ${label}`}
      placement="end"
      size="lg"
      className="flex min-h-0 flex-col"
    >
      <div
        id="os-team-editor"
        className="space-y-4 max-h-[calc(var(--os-viewport-h)-12rem)] overflow-y-auto pr-1"
        data-team-id={id || undefined}
        data-testid="team-editor"
      >
        {rosterQuery.isError ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert" className="text-sm">Could not load the roster.</p>
            <button type="button" className="btn btn-ghost min-h-11" onClick={() => void rosterQuery.refetch()}>
              Retry
            </button>
          </div>
        ) : null}
        {/* Dynamic tab strip conforming to the capability descriptor */}
        <div
          role="tablist"
          className="tabs tabs-boxed mb-3 shrink-0"
          aria-label="Agent edit tabs"
          data-testid="agent-edit-tab-strip"
        >
          {descriptor.tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`tab ${activeTab === tab.id ? 'tab-active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
              data-testid={`agent-edit-tab-${tab.id}`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* DETAILS TAB PANEL */}
        <div
          role="tabpanel"
          data-testid="agent-edit-details-panel"
          hidden={activeTab !== 'details' ? true : undefined}
          className="space-y-4"
        >
          <div
            className="rounded-box border border-base-300 bg-base-200/50 p-3 text-xs text-base-content/70"
            data-testid="details-routines-copy"
          >
            <span className="font-semibold text-base-content/90 block mb-1">
              Routines & Trigger Config
            </span>
            Routines configured under blueprint. Triggers and execution run within this chat discussion context.
          </div>

          <p className="text-sm text-base-content/70">
            This pane is only about this rig. Blueprint picks a catalog recipe
            — it is not the Rigs drop-zone and not Settings Remotes.
          </p>

          <Select
            label="Blueprint"
            aria-label="Blueprint"
            value={blueprintId}
            onChange={(event) => persistBlueprint(event.target.value)}
            disabled={!id}
          >
            <option value="">Select a blueprint</option>
            {catalog.map((item) => (
              <option key={item.id} value={item.id}>
                {catalogLabel(item)}
              </option>
            ))}
          </Select>

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!id || !blueprintId}
              onClick={openBlueprintInSettings}
            >
              Edit blueprint…
            </Button>
          </div>

          {roster ? (
            <div data-testid="team-editor-roster" className="space-y-2">
              <p className="text-sm font-medium">Declared roster</p>
              <PersonaRoster roster={roster} groupId={id} label={`${label} declared members`} />
              {roster.parsed ? (
                <ul className="text-sm text-base-content/70" aria-label="Persona names">
                  {roster.personas.map((persona) => (
                    <li key={persona.name}>{persona.name}</li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-base-content/50">One generic seat — source has no named personas.</p>
              )}
            </div>
          ) : null}
        </div>

        {/* LIBRARY TAB PANEL */}
        {activeTab === 'library' && (
          <div
            role="tabpanel"
            data-testid="agent-edit-library-panel"
            className="space-y-4"
          >
            <LibraryScopeBar
              surface="team"
              rosterId={id || undefined}
              itemTitle={label}
              teamId={id || undefined}
            />

            <div className="flex flex-wrap gap-2 pt-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={!id || !blueprintId}
                onClick={openBlueprintInSettings}
              >
                Edit blueprint…
              </Button>
            </div>
          </div>
        )}

        {descriptor.hasMembers && activeTab === 'members' && rosterQuery.data && (
          <GroupMembersPanel key={id} roster={rosterQuery.data} />
        )}

        {/* COMPUTER TAB PANEL (Computer-capable only) */}
        {descriptor.hasComputer && activeTab === 'computer' && (
          <div
            role="tabpanel"
            data-testid="agent-edit-computer-panel"
            className="space-y-4"
          >
            <div className="flex items-center gap-2 text-sm font-medium">
              <Monitor className="h-4 w-4 text-primary" />
              <span>Computer Control & Screen Session</span>
            </div>
            <div className="rounded-box border border-base-300 bg-base-200/50 p-4 text-center text-xs text-base-content/70">
              Screen session, routines execution, and microVM sandbox controls active for this seat.
            </div>
          </div>
        )}
      </div>

      <div className="modal-action mt-4">
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    </Modal>
  )
}

export const AgentEditModal = TeamEditor
function GroupMembersPanel({ roster }: { roster: TeamRosterRecord }) {
  const queryClient = useQueryClient()
  const [source, setSource] = useState('')
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null)
  const agents = useQuery({
    queryKey: ['team-agents'],
    queryFn: fetchTeamAgents,
  })
  const addMember = useMutation({
    mutationFn: (nextSource: string) => addTeamRosterMember(roster.id, nextSource),
    onSuccess: (updated) => {
      queryClient.setQueryData(['team-roster', updated.id], updated)
      void queryClient.invalidateQueries({ queryKey: ['team-rosters'] })
      setSource('')
    },
  })
  const removeMember = useMutation({
    mutationFn: (memberId: string) => removeTeamRosterMember(roster.id, memberId),
    onSuccess: (updated) => {
      queryClient.setQueryData(['team-roster', updated.id], updated)
      void queryClient.invalidateQueries({ queryKey: ['team-rosters'] })
      setPendingRemoval(null)
    },
  })
  const busy = addMember.isPending || removeMember.isPending
  const existingIds = new Set(roster.members.map((member) => member.id))
  const available = (agents.data?.data ?? []).filter(
    (agent) => !agent.placeholder && !existingIds.has(agent.id),
  )
  const selectedSource = available.some((agent) => agent.source === source) ? source : ''
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (selectedSource && !busy) addMember.mutate(selectedSource)
  }

  return (
    <div role="tabpanel" data-testid="agent-edit-members-panel" className="space-y-4">
      <h4 className="text-sm font-medium">Group members</h4>
      <div data-testid="members-list">
        {roster.members.length ? (
          <ul className="divide-y divide-base-300 rounded-box border border-base-300 bg-base-100">
            {roster.members.map((member) => (
              <li key={member.id} className="px-3 py-2 text-sm" data-testid={`member-row-${member.id}`}>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="min-w-0 truncate" title={member.name || member.id}>{member.name || member.id}</span>
                  <button type="button" className="btn btn-ghost btn-sm shrink-0"
                    aria-label={`Remove ${member.name || member.id}`} disabled={busy}
                    onClick={() => { removeMember.reset(); setPendingRemoval(member.id) }}>
                    Remove
                  </button>
                </div>
                {pendingRemoval === member.id ? (
                  <div className="mt-2 space-y-2" aria-live="polite">
                    <p>Remove this member from the channel? Links to them will be removed; their bot and sessions are unchanged.</p>
                    <div className="flex flex-wrap justify-end gap-2">
                      <button type="button" className="btn btn-ghost btn-sm" disabled={busy}
                        onClick={() => { removeMember.reset(); setPendingRemoval(null) }}>Cancel</button>
                      <button type="button" className="btn btn-error btn-sm" disabled={busy}
                        onClick={() => removeMember.mutate(member.id)}>
                        {removeMember.isPending ? 'Removing…' : 'Confirm removal'}
                      </button>
                    </div>
                    {removeMember.isError ? <p role="alert">{removeMember.error.message || 'Could not remove member.'}</p> : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-base-content/70">No members in this group.</p>
        )}
      </div>

      <form onSubmit={submit} className="space-y-2">
        <label className="block text-sm font-medium" htmlFor="group-member-agent">Agent</label>
        <div className="flex flex-wrap items-center gap-2">
          <select
            id="group-member-agent"
            className="select select-bordered min-h-11 min-w-0 flex-1"
            value={selectedSource}
            onChange={(event) => {
              setSource(event.target.value)
              addMember.reset()
            }}
            disabled={!available.length || busy}
          >
            <option value="">
              {agents.isPending ? 'Loading agents…' : available.length ? 'Select an agent' : 'No agents available'}
            </option>
            {available.map((agent) => (
              <option key={agent.source} value={agent.source}>{agent.name} ({agent.kind})</option>
            ))}
          </select>
          <button
            type="submit"
            className="btn btn-primary min-h-11 gap-1"
            disabled={!selectedSource || busy}
            data-testid="add-member-btn"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {addMember.isPending ? 'Adding…' : 'Add member'}
          </button>
        </div>
      </form>
      {agents.isError ? <p role="alert">Could not load available agents.</p> : null}
      {addMember.isError ? <p role="alert">{addMember.error.message || 'Could not add member.'}</p> : null}
    </div>
  )
}

export default TeamEditor
