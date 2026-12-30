import RoleAvatarDefaultPicker from './RoleAvatarDefaultPicker'
import {
  Component,
  useEffect,
  useMemo,
  useReducer,
  useState,
  type ErrorInfo,
  type ReactNode,
} from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  deleteRole as apiDeleteRole,
  fetchBlueprints,
  fetchCustomBlueprints,
  fetchRoles,
  fetchTeamRosters,
  type RoleDescriptor,
} from '../lib/api'
import { AGENT_EDITS_CHANGED_EVENT, editedAgentLabel, loadAgentEdits, saveAgentEdit } from '../lib/agentEdits'
import { agentRole, isRetiredRole, isSingletonRole, normalizeAgentRole, primaryRoleTakenBy, resolveRoleIdentity,
  roleAllowedOnSeatKind, roleEditableForSeat, roleSingletonReason } from '../lib/agentRoles'
import { BLUEPRINTS_STALE_TIME_MS } from '../lib/blueprintsCatalog'
import {
  CUSTOM_ROLES_UPDATED_EVENT,
  deleteCustomRole,
  loadCustomRoles,
} from '../lib/customRoles'
import CreateRoleModal from './CreateRoleModal'
import { RoleBadgeIcon } from './RoleBadgeIcon'
import { RoleBadgeGallery, roleBadgeIconOverrideCount } from './RoleBadgeGallery'
import { clearRoleBadgeIconOverrides, ROLE_BADGE_ICON_EVENT } from '../lib/roleIcons'
import { ConfirmDialog, type ConfirmOutcome } from './settings/ConfirmDialog'

const ROLES_SECTION = 'roles'

const MECHANISM_LABEL: Record<string, string> = {
  none: 'No wiring',
  intercept: 'Intercepts',
  parse: 'Parses',
  allow: 'Allow-all',
  implement: 'Implements',
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function listFromPayload(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload
  const rec = asRecord(payload)
  return Array.isArray(rec?.data) ? rec.data : []
}

/** Drop incomplete /v1/roles/ rows instead of throwing in render. */
export function normalizeRoleDescriptor(raw: unknown): RoleDescriptor | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const name = typeof rec.name === 'string' ? rec.name.trim() : ''
  if (!name) return null
  const aliases = Array.isArray(rec.aliases)
    ? rec.aliases.filter((alias): alias is string => typeof alias === 'string')
    : []
  const desc: RoleDescriptor = {
    name,
    label: typeof rec.label === 'string' ? rec.label : '',
    aliases,
    allow_all: Boolean(rec.allow_all),
    mechanism: typeof rec.mechanism === 'string' ? rec.mechanism : 'none',
    mechanism_detail: typeof rec.mechanism_detail === 'string' ? rec.mechanism_detail : '',
    css_class: typeof rec.css_class === 'string' ? rec.css_class : '',
  }
  if (rec.custom !== undefined) {
    desc.custom = Boolean(rec.custom)
  }
  return desc
}

function rolesFromPayload(payload: unknown): RoleDescriptor[] {
  const out: RoleDescriptor[] = []
  for (const item of listFromPayload(payload)) {
    const role = normalizeRoleDescriptor(item)
    if (role) out.push(role)
  }
  return out
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return 'Could not load roles.'
}

class RolesPaneErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Roles settings pane failed:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <div className="space-y-3" data-testid="settings-roles-pane">
          <p className="text-sm text-error">Could not load roles: {this.state.error.message}</p>
        </div>
      )
    }
    return this.props.children
  }
}

interface RoleUser {
  key: string
  agentId: string | null
  label: string
  canDetach: boolean
}

/** Settings pane: role implementation instances, their mechanism, custom role creation, and agent attachment. */
function RolesSettingsPaneInner() {
  const rolesQuery = useQuery({ queryKey: ['settings-roles'], queryFn: fetchRoles, retry: 1 })
  const blueprintsQuery = useQuery({
    queryKey: ['blueprints'],
    queryFn: fetchBlueprints,
    staleTime: BLUEPRINTS_STALE_TIME_MS,
    retry: 1,
  })
  const customQuery = useQuery({
    queryKey: ['custom-blueprints'],
    queryFn: fetchCustomBlueprints,
    retry: 1,
  })
  const rostersQuery = useQuery({ queryKey: ['team-rosters', 'grouping-raw'], queryFn: fetchTeamRosters, retry: 1 })

  const [customRoles, setCustomRoles] = useState<RoleDescriptor[]>(() => loadCustomRoles())
  const [editsRevision, setEditsRevision] = useState(0)
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false)
  const [badgeRole, setBadgeRole] = useState<string | null>(null)
  const [attachingRoleName, setAttachingRoleName] = useState<string | null>(null)
  // #1830 — the custom role awaiting a delete confirmation, or null.
  const [pendingDeleteRole, setPendingDeleteRole] = useState<string | null>(null)
  // The badge-icon reset-all awaiting a confirmation, or null. Separate from
  // `pendingDeleteRole` so the two dialogs cannot be the same dialog: one loses
  // a role definition, the other loses a display choice, and a control that can
  // reach both has no consequence to state.
  const [pendingIconResetAll, setPendingIconResetAll] = useState(false)

  useEffect(() => {
    const handleCustomRolesUpdated = () => {
      setCustomRoles(loadCustomRoles())
      rolesQuery.refetch()
    }
    const handleEditsChanged = () => {
      setEditsRevision((r) => r + 1)
    }
    window.addEventListener(CUSTOM_ROLES_UPDATED_EVENT, handleCustomRolesUpdated)
    window.addEventListener(AGENT_EDITS_CHANGED_EVENT, handleEditsChanged)
    return () => {
      window.removeEventListener(CUSTOM_ROLES_UPDATED_EVENT, handleCustomRolesUpdated)
      window.removeEventListener(AGENT_EDITS_CHANGED_EVENT, handleEditsChanged)
    }
  }, [rolesQuery])

  const roles = useMemo(() => {
    const serverRoles = rolesFromPayload(rolesQuery.data)
    const serverNames = new Set(serverRoles.map((r) => r.name))
    const merged = [...serverRoles]
    for (const cr of customRoles) {
      if (!serverNames.has(cr.name)) {
        merged.push(cr)
      }
    }
    return merged
  }, [rolesQuery.data, customRoles])

  const availableAgents = useMemo(() => {
    const items: { id: string; name: string; kind?: string; role?: unknown }[] = []
    const seen = new Set<string>()
    for (const bp of [
      ...listFromPayload(blueprintsQuery.data),
      ...listFromPayload(customQuery.data),
    ]) {
      const rec = asRecord(bp)
      const id = typeof rec?.id === 'string' ? rec.id : ''
      const name = typeof rec?.name === 'string' ? rec.name : id
      if (!id || seen.has(id)) continue
      seen.add(id)
      if (rec?.rail === false || rec?.seat_listed === false || rec?.webui) continue
      items.push({ id, name, kind: typeof rec?.kind === 'string' ? rec.kind : undefined, role: rec?.role })
    }
    return items.sort((a, b) => a.name.localeCompare(b.name))
  }, [blueprintsQuery.data, customQuery.data])

  const usage = useMemo(() => {
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    editsRevision // Trigger dependency on edits revision change
    const byRole = new Map<string, RoleUser[]>()
    const push = (role: string, user: RoleUser) => {
      const key = normalizeAgentRole(role)
      if (!byRole.has(key)) byRole.set(key, [])
      const list = byRole.get(key)!
      if (!list.some((u) => u.key === user.key)) list.push(user)
    }
    const rosters = listFromPayload(rostersQuery.data)
    for (const rawRoster of rosters) {
      const roster = asRecord(rawRoster)
      const members = Array.isArray(roster?.members) ? roster.members : []
      for (const rawMember of members) {
        const member = asRecord(rawMember)
        if (member?.kind === 'team') continue
        const role = typeof member?.role === 'string' ? member.role : 'default'
        const memberName = typeof member?.name === 'string' ? member.name : (typeof member?.id === 'string' ? member.id : 'agent')
        const rosterName = typeof roster?.name === 'string' ? roster.name : (typeof roster?.id === 'string' ? roster.id : 'roster')
        const memberId = typeof member?.id === 'string' ? member.id : null
        push(role, { key: JSON.stringify([roster?.id ?? rosterName, memberId ?? memberName]), agentId: memberId, label: `${memberName} (${rosterName})`, canDetach: false })
      }
    }
    const edits = loadAgentEdits()
    const seats = new Map<string, { id: string; name: string; role?: unknown }>()
    for (const blueprint of [
      ...listFromPayload(blueprintsQuery.data),
      ...listFromPayload(customQuery.data),
    ]) {
      const row = asRecord(blueprint)
      if (!row || typeof row.id !== 'string' || !row.id || row.webui || row.seat_listed === false) continue
      const name = typeof row.name === 'string' && row.name ? row.name : row.id
      if (row.rail === true || row.id === 'support' || edits[row.id]?.role) {
        if (!seats.has(row.id)) seats.set(row.id, { id: row.id, name, role: row.role })
      }
    }
    for (const [id, edit] of Object.entries(edits)) {
      if (edit.role && !seats.has(id)) seats.set(id, { id, name: id })
    }
    for (const seat of seats.values()) {
      const storedRole = agentRole(seat)
      const role = edits[seat.id]?.role ? storedRole : resolveRoleIdentity(storedRole)
      if (role === 'default') continue
      push(role, {
        key: seat.id,
        agentId: seat.id,
        label: editedAgentLabel({ ...seat, role }),
        canDetach: Boolean(edits[seat.id]?.role),
      })
    }
    return byRole
  }, [rostersQuery.data, blueprintsQuery.data, customQuery.data, editsRevision])

  const roleHolders = availableAgents.map(agent => ({ id: agent.id, role: agentRole(agent) }))
  function canAttachRole(roleName: string, agent: (typeof availableAgents)[number]) {
    if (isSingletonRole(roleName) && !blueprintsQuery.isSuccess) return false
    const fields = roleEditableForSeat(agent.id, agent.kind)
    return !isRetiredRole(roleName) && fields.editable && roleAllowedOnSeatKind(roleName, fields.seatKind)
      && !roleSingletonReason(roleName, primaryRoleTakenBy(roleHolders, agent.id))
  }

  const handleAttachAgent = (roleName: string, agentId: string) => {
    const agent = availableAgents.find(row => row.id === agentId)
    if (!agent || !canAttachRole(roleName, agent)) return
    saveAgentEdit(agentId, { role: roleName, roleOverridden: true })
    setAttachingRoleName(null)
    setEditsRevision((r) => r + 1)
  }

  const handleDetachAgent = (agentId: string | null) => {
    if (!agentId) return
    saveAgentEdit(agentId, { role: 'default', roleOverridden: true })
    setEditsRevision((r) => r + 1)
  }

  const handleDeleteRole = async (roleName: string): Promise<ConfirmOutcome | void> => {
    deleteCustomRole(roleName)
    try {
      await apiDeleteRole(roleName)
    } catch {
      /* ignore server error if offline or dev */
    }
    setPendingDeleteRole(null)
    rolesQuery.refetch()
  }

  /* Reset-all DELETES every stored choice, so each role goes back to whatever its
     own default resolves to — and a role whose default later changes moves with
     it, which is the whole reason reset is a deletion and not a write. */
  const handleResetAllBadgeIcons = (): ConfirmOutcome | void => {
    clearRoleBadgeIconOverrides()
    setPendingIconResetAll(false)
  }

  /* Read on each render rather than held in state: the count is a property of the
     store, and a mirror of it here would need the store's event to keep in step
     for no benefit — and would still be wrong, because a pick made in one of the
     galleries below fires that event without re-rendering this pane. Hence the
     subscription: without it the reset-all button sits grey beside a rail full of
     chosen icons until something else happens to re-render the pane. */
  const [, onBadgeIconsChanged] = useReducer((n: number) => n + 1, 0)
  const chosenIconCount = roleBadgeIconOverrideCount()

  useEffect(() => {
    window.addEventListener(ROLE_BADGE_ICON_EVENT, onBadgeIconsChanged)
    return () => window.removeEventListener(ROLE_BADGE_ICON_EVENT, onBadgeIconsChanged)
  }, [])

  if (rolesQuery.isPending) {
    return (
      <p className="text-sm text-base-content/60" data-testid="settings-roles-pane">
        Loading roles…
      </p>
    )
  }

  if (rolesQuery.isError) {
    return (
      <div className="space-y-3" data-testid="settings-roles-pane">
        <p className="text-sm text-error">{errorMessage(rolesQuery.error)}</p>
      </div>
    )
  }

  return (
    <div className="space-y-4" data-testid="settings-roles-pane">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-base-300/60 pb-3">
        <div>
          <h3 className="text-sm font-semibold text-base-content">Agent Roles</h3>
          <p className="text-xs text-base-content/60 max-w-xl mt-0.5">
            Role instances shape execution mechanisms — intercept (tool calls), parse
            (output), allow (mailbox scope), implement (work), or none. Create custom
            roles and attach them to any agent seat.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0 self-start sm:self-center">
          {/* Reset-ALL is the one reset here that is confirmed, and the reason is
              the number of things it discards rather than the difficulty of
              putting one back: it drops every role's deliberate choice at once,
              including roles whose cards are scrolled out of view. The per-role
              reset in each gallery is immediate, because it acts on the one role
              in front of the operator and one tile click undoes it. */}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            /* Disabled rather than hidden when there is nothing chosen: a control
               that appears and disappears is a control whose absence has to be
               explained, and "there is nothing to reset" is the better answer to
               a visible button. */
            disabled={chosenIconCount === 0}
            onClick={() => setPendingIconResetAll(true)}
            title={
              chosenIconCount === 0
                ? 'No role has a chosen badge icon'
                : `Delete the badge icon chosen for ${chosenIconCount} role(s) and go back to the defaults`
            }
            data-testid="role-icon-reset-all"
          >
            Reset badge icons
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm shrink-0"
            onClick={() => setIsCreateModalOpen(true)}
            data-testid="create-role-open-btn"
          >
            + Create Role
          </button>
        </div>
      </div>

      {roles.length === 0 ? (
        <p className="text-sm text-base-content/60">No roles returned.</p>
      ) : null}

      <div className="space-y-3">
        {roles.map((role) => {
          const users = usage.get(role.name) ?? []
          const isAttaching = attachingRoleName === role.name
          const eligible = isAttaching ? availableAgents.filter(agent => canAttachRole(role.name, agent)) : []
          /* #1762 — a retired role (Support, CoS) stays listed, because an
           * install that still carries one must be able to see and detach it.
           * What it must not offer is a way to *give* it to another seat: the
           * durable write refuses a new retired-role assignment, so this button
           * could only ever produce a 400. The marker says which of the two
           * situations this row is in rather than hiding the row. */
          const retired = isRetiredRole(role.name)

          return (
            <div
              key={role.name}
              className="rounded-xl border border-base-300 p-3 relative bg-base-100/50"
              data-testid={`role-row-${role.name}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {role.label ? (
                    <RoleBadgeIcon
                      role={role.name}
                      label={role.label}
                      roleAttr={role.name}
                      className={role.css_class}
                      size={14}
                    />
                  ) : (
                    <span className="text-sm font-semibold text-base-content/70">
                      Worker (no badge)
                    </span>
                  )}
                  <span
                    className="badge badge-ghost badge-sm"
                    data-testid={`role-mechanism-${role.name}`}
                  >
                    {MECHANISM_LABEL[role.mechanism] ?? role.mechanism}
                  </span>
                  {retired ? (
                    <span
                      className="badge badge-warning badge-sm"
                      data-testid={`role-retired-${role.name}`}
                      title="Retired role. Seats that already carry it keep it; it cannot be assigned to a new seat."
                    >
                      retired
                    </span>
                  ) : null}
                  {role.allow_all ? (
                    <span className="badge badge-info badge-sm">allow-all</span>
                  ) : null}
                  {role.custom ? (
                    <span
                      className="badge badge-secondary badge-sm"
                      data-testid={`role-custom-badge-${role.name}`}
                    >
                      custom
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-2">
                  {/* #1762 — no attach affordance for a retired role. Detach
                   * stays reachable below: retiring a legacy seat must not
                   * require the assign path that is now refused. */}
                  {retired ? null : (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs text-primary font-medium"
                      onClick={() =>
                        setAttachingRoleName(isAttaching ? null : role.name)
                      }
                      data-testid={`role-attach-btn-${role.name}`}
                    >
                      {isAttaching ? 'Cancel' : '+ Attach to agent'}
                    </button>
                  )}

                  {role.custom && !retired ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs text-error"
                      onClick={() => setPendingDeleteRole(role.name)}
                      /* #1830 — the consequence tooltip comes *before* the
                         click; the dialog is the second gate, not the first. */
                      title={`Delete custom role "${role.name}"? Its definition cannot be restored from Settings.`}
                      data-testid={`role-delete-${role.name}`}
                    >
                      Delete
                    </button>
                  ) : null}
                </div>
              </div>

              {isAttaching && !retired ? (
                <div
                  className="mt-2.5 p-2 bg-base-200/60 rounded-lg flex items-center gap-2"
                  data-testid={`role-attach-picker-${role.name}`}
                >
                  <span className="text-xs font-medium text-base-content/70">
                    {eligible.length ? 'Attach to agent' : 'No eligible agents'}
                  </span>
                  <select
                    className="select select-bordered select-xs flex-1"
                    defaultValue=""
                    disabled={!eligible.length}
                    onChange={(e) => handleAttachAgent(role.name, e.target.value)}
                    data-testid={`role-attach-select-${role.name}`}
                  >
                    <option value="" disabled>
                      Choose an agent…
                    </option>
                    {eligible.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name} ({agent.id})
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}

              {role.mechanism_detail ? (
                <p className="mt-1.5 text-xs text-base-content/70">{role.mechanism_detail}</p>
              ) : null}
              {!retired && <RoleAvatarDefaultPicker role={role.name} label={role.label||role.name}/> }
              {role.label && !retired && (
                <div className="mt-1">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm min-h-11"
                    aria-expanded={badgeRole === role.name}
                    aria-controls={badgeRole === role.name ? `role-icon-panel-${role.name}` : undefined}
                    onClick={() => setBadgeRole(badgeRole === role.name ? null : role.name)}
                    aria-label={`Change badge icon for ${role.label}`}
                  >
                    Badge icon
                  </button>
                  {badgeRole === role.name && (
                    <div id={`role-icon-panel-${role.name}`} data-testid={`role-icon-gallery-${role.name}`}>
                      <RoleBadgeGallery role={role.name} />
                    </div>
                  )}
                </div>
              )}
              <p className="mt-1 text-[11px] text-base-content/50">
                aliases: {role.aliases.join(', ') || '—'}
              </p>

              <div className="mt-2 pt-2 border-t border-base-200">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-base-content/50">
                  Used by {users.length ? `(${users.length})` : ''}
                </p>
                {users.length ? (
                  <ul className="mt-1 flex flex-wrap gap-1.5" data-testid={`role-users-${role.name}`}>
                    {users.map((u) => (
                      <li
                        key={u.key}
                        className="flex min-w-0 max-w-full items-center gap-1 rounded-md bg-base-200 px-2 py-1 text-xs break-words"
                      >
                        <span>{u.label}</span>
                        {u.canDetach ? (
                          <button
                            type="button"
                            className="btn btn-ghost btn-circle btn-xs text-base-content/50 hover:text-error w-3.5 h-3.5 min-h-0 text-[10px] leading-none"
                            onClick={() => handleDetachAgent(u.agentId)}
                            title={`Detach ${role.name} role`}
                            aria-label={`Detach role from ${u.label}`}
                            data-testid={`detach-role-${role.name}-${u.agentId}`}
                          >
                            ×
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-base-content/50">{blueprintsQuery.isPending || customQuery.isPending || rostersQuery.isPending
                    ? 'Checking assignments…'
                    : blueprintsQuery.isError || customQuery.isError || rostersQuery.isError
                      ? 'Assignments could not be fully checked.' : 'No agents assigned.'}</p>
                )}
              </div>
            </div>
          )
        })}
      </div>

      <CreateRoleModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        section={ROLES_SECTION}
      />

      {/* Reset-ALL is confirmed, and the consequence says what is lost and what
          survives — the two halves matter: the choices are gone, the DEFAULTS are
          not, so a role whose default later changes will move with it. That is
          the behaviour the confirmation exists to make legible, because it is the
          part an operator cannot reverse by looking. */}
      <ConfirmDialog
        isOpen={pendingIconResetAll}
        testId="role-icon-reset-all-confirm"
        title="Reset every chosen badge icon?"
        confirmLabel="Reset all"
        onCancel={() => setPendingIconResetAll(false)}
        onConfirm={handleResetAllBadgeIcons}
        consequence={
          <>
            <p>
              Deletes the badge icon chosen for{' '}
              <strong>{chosenIconCount}</strong> role{chosenIconCount === 1 ? '' : 's'}.
            </p>
            <p>
              Each affected role goes back to the default icon the product derives
              for it. The roles themselves, their seats and their wiring are not
              touched. A role you then change the default for will move with it,
              which is what a stored choice would have prevented.
            </p>
          </>
        }
      />

      {/* #1830 — a custom role is a definition an operator typed, and it is the
          only copy: there is no server-side schema to fall back on. Say that,
          and say what the agents wearing it will do (revert to the default
          role) rather than leaving the operator to guess. */}
      <ConfirmDialog
        isOpen={pendingDeleteRole !== null}
        testId="role-delete-confirm"
        title={pendingDeleteRole ? `Delete custom role "${pendingDeleteRole}"?` : ''}
        confirmLabel="Delete role"
        onCancel={() => setPendingDeleteRole(null)}
        onConfirm={() => (pendingDeleteRole ? handleDeleteRole(pendingDeleteRole) : undefined)}
        consequence={
          pendingDeleteRole ? (
            <>
              <p>
                Deletes the custom role <strong>{pendingDeleteRole}</strong> and its
                definition. Anything assigned to it falls back to the default role.
              </p>
              <p>
                This cannot be undone: the role exists only as what was typed here, so
                recovering it means writing it again.
              </p>
            </>
          ) : null
        }
      />
    </div>
  )
}

export default function RolesSettingsPane() {
  return (
    <RolesPaneErrorBoundary>
      <RolesSettingsPaneInner />
    </RolesPaneErrorBoundary>
  )
}
