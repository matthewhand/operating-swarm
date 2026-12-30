import type { Blueprint } from './api'
import { editedAgentLabel } from './agentEdits'
import { PRIMARY_SEAT_NAME, primarySeatDisplayName } from './agentProfile'
import { isCliBlueprintId } from './cliAgentContext'
import { seatDisplayName, type SeatKind } from './seatHealth'
import { buildSkillRequest } from './skills'

/**
 * The health key for an agent row.
 *
 * An agent id is a remote instance id for a remote seat and a CLI name for a
 * CLI seat, so the kind has to be resolved before a verdict can be looked up.
 * Returns null when the row is neither (a plain API blueprint id is resolved by
 * the caller, which knows the seat's provider).
 */
export function seatRefForAgent(
  agent: { id: string; name?: string | null },
): { kind: SeatKind; seatId: string } | null {
  const id = (agent?.id || '').trim()
  if (!id) return null
  if (isCliBlueprintId(id)) return { kind: 'cli', seatId: id }
  return { kind: 'api', seatId: id }
}

/**
 * Default Primary seat — first in the conversation rail (badge-only role colour).
 *
 * **This string is a blueprint id, not a seat id and not a role.** It is what
 * `discover_blueprints` finds, and the backend's seat is `starter-support`. The
 * three namespaces are still three namespaces; consolidating them is its own
 * change, and naming this one honestly is the first half of that.
 */
export const SUPPORT_AGENT_ID = 'support'

/**
 * The seat's **role**. Renaming a role is safe — many seats share one, and
 * nothing durable is keyed by it — which is why the rename was made here rather
 * than on the seat id.
 *
 * Mirrors `ROLE_PRIMARY` in `src/swarm/core/agent_roles.py`. Two languages cannot
 * import each other, so the contract between them is asserted on both sides.
 */
export const PRIMARY_ROLE_ID = 'primary'

/**
 * Every spelling that denotes this seat's role, under `normalizeAgentRole`'s
 * normalisation.
 *
 * Two groups, and the difference matters:
 *
 *  - the **current** spellings — `primary`, `os_bot`, `osbot` — which
 *    `ROLE_ALIASES` in `lib/agentRoles.ts` already maps onto the canonical id;
 *  - the **retired** spelling — `support`, `helper` — which `ROLE_ALIASES`
 *    deliberately still maps onto *itself*, so a stored assignment is not
 *    silently re-labelled. `roles/registry.py` keeps the retired role registered
 *    for exactly that reason, and this list is the recognition half of the same
 *    promise: recognised as the hub, not relabelled as one.
 *
 * This is a *recognition* vocabulary, not a role vocabulary, which is why it
 * lives beside the seat rather than in `ROLE_ALIASES`. `isPrimaryRole` in
 * `agentRoles` answers the narrower question and must keep answering it with the
 * canonical id only.
 */
export const PRIMARY_SEAT_ROLE_SPELLINGS: readonly string[] = [
  PRIMARY_ROLE_ID,
  'os_bot',
  'osbot',
  'support',
  'helper',
]

/** Default Admin seat — zero-config onboarding seat (#893). */
export const ADMIN_AGENT_ID = 'starter-admin'
/** Catalog ids that ship for the gate seat (`tool_gate` is an alias). */
export const GATE_AGENT_ID = 'gate'
export const TOOL_GATE_AGENT_ID = 'tool_gate'
export const SKEPTIC_AGENT_ID = 'skeptic'

const GATE_ID_ALIASES = new Set([GATE_AGENT_ID, TOOL_GATE_AGENT_ID, 'tool-gate', 'toolgate'])
const SKEPTIC_ID_ALIASES = new Set([SKEPTIC_AGENT_ID, 'reviewer'])
const ADMIN_ID_ALIASES = new Set([ADMIN_AGENT_ID, 'admin', 'administrator'])

/**
 * The role id *value* denotes, resolved onto {@link PRIMARY_ROLE_ID}, or the
 * normalised value when it is neither.
 *
 * An identity rather than a verdict, so callers compare against
 * {@link PRIMARY_ROLE_ID} instead of matching a string a rename invalidates.
 */
export function resolvePrimaryRole(raw: unknown): string {
  const role = roleKey(raw)
  if (!role) return ''
  return PRIMARY_SEAT_ROLE_SPELLINGS.includes(role) ? PRIMARY_ROLE_ID : role
}

/**
 * True when `raw` is the seat's role, under the current or the retired spelling.
 *
 * Same normalisation as `normalizeAgentRole`, deliberately: a role written
 * `OS Bot` on a badge must be recognised here too, or recognition would depend
 * on the spelling after all — just a different spelling.
 */
export function isPrimarySeatRole(raw: unknown): boolean {
  return resolvePrimaryRole(raw) === PRIMARY_ROLE_ID
}

/** `normalizeAgentRole`'s key normalisation, restated so this module needs no import. */
function roleKey(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/-/g, '_')
}

function stubBlueprint(
  id: string,
  name: string,
  description: string,
  role?: Blueprint['role'],
): Blueprint {
  return {
    id,
    object: 'blueprint',
    name,
    description,
    abbreviation: null,
    required_mcp_servers: [],
    tags: [],
    installed: true,
    compiled: true,
    role,
    rail: true,
  }
}

export const SYNTHETIC_SUPPORT: Blueprint = stubBlueprint(
  SUPPORT_AGENT_ID,
  PRIMARY_SEAT_NAME,
  'Talk about the other agents.',
  PRIMARY_ROLE_ID,
)

/** Synthetic Admin blueprint stub (#893) — shown when /v1/blueprints has no admin seat. */
export const SYNTHETIC_ADMIN: Blueprint = stubBlueprint(
  ADMIN_AGENT_ID,
  'Admin',
  'Onboarding guide and administrator. Configure your first LLM provider to unlock full AI.',
  'admin',
)

export const SYNTHETIC_GATE: Blueprint = stubBlueprint(
  GATE_AGENT_ID,
  'Safety',
  'Dangerous? yes/no. Until wired, all approved.',
  'gate',
)

export const SYNTHETIC_SKEPTIC: Blueprint = stubBlueprint(
  SKEPTIC_AGENT_ID,
  'Skeptic',
  'Prompt done? If not, retry.',
  'skeptic',
)

function agentId(agent: { id: string }): string {
  return agent.id.trim().toLowerCase()
}

function agentName(agent: { name?: string | null }): string {
  return (agent.name || '').trim().toLowerCase()
}

/**
 * True for the day-to-day Primary seat.
 *
 * Resolved through the seat's **role**, never through its display name. The old
 * second clause was `agentName(agent) === 'support'`, and a display name is the
 * one field the operator edits in Settings: the day the seat is renamed to
 * Primary that clause goes false, the id clause stops matching too once the row
 * is a renamed seat rather than the catalog entry, and sixteen non-test modules
 * stop special-casing the seat the operator is talking to — silently, with
 * nothing raised anywhere. `renameSeatInSettings` in the tests is that rename.
 *
 * The role clause covers both the current and the retired spellings, so a seat
 * carrying `support` — every install that has not re-saved it since — is still
 * recognised. That is the same promise `roles/registry.py` makes when it keeps
 * the retired role registered.
 */
export function isSupportAgent(agent: {
  id: string
  name?: string | null
  role?: unknown
}): boolean {
  return isPrimarySeatRole(agent.role) || agentId(agent) === SUPPORT_AGENT_ID
}

export function isAdminAgent(agent: { id: string; name?: string | null }): boolean {
  return ADMIN_ID_ALIASES.has(agentId(agent)) || agentName(agent) === 'admin'
}

export function isGateAgent(agent: { id: string; name?: string | null }): boolean {
  const name = agentName(agent)
  return (
    GATE_ID_ALIASES.has(agentId(agent)) ||
    name === 'gate' ||
    name === 'tool gate' ||
    name === 'safety'
  )
}

export function isSkepticAgent(agent: { id: string; name?: string | null }): boolean {
  return SKEPTIC_ID_ALIASES.has(agentId(agent)) || agentName(agent) === 'skeptic'
}

/** Ensure Support / Admin / gate / skeptic exist even when /v1/blueprints has no such seat. */
export function ensureSupportAgent(agents: Blueprint[]): Blueprint[] {
  const next = agents.map(agent => {
    const name = primarySeatDisplayName(agent.name || '', agent.role)
    return name === agent.name ? agent : { ...agent, name }
  })
  if (!next.some(isAdminAgent)) next.unshift(SYNTHETIC_ADMIN)
  if (!next.some(isSupportAgent)) next.unshift(SYNTHETIC_SUPPORT)
  if (!next.some(isGateAgent)) next.push(SYNTHETIC_GATE)
  if (!next.some(isSkepticAgent)) next.push(SYNTHETIC_SKEPTIC)
  return next
}

export function sortSupportFirst(agents: Blueprint[]): Blueprint[] {
  return [...agents].sort((a, b) => {
    const as = isSupportAgent(a) || isAdminAgent(a) ? 0 : 1
    const bs = isSupportAgent(b) || isAdminAgent(b) ? 0 : 1
    if (as !== bs) return as - bs
    return (a.name || a.id).localeCompare(b.name || b.id)
  })
}

export function supportFirstAgents(agents: Blueprint[]): Blueprint[] {
  return sortSupportFirst(ensureSupportAgent(agents))
}

export function defaultBlueprintId(fromUrl: string | null | undefined): string {
  const trimmed = (fromUrl || '').trim()
  return trimmed.length > 0 ? trimmed : SUPPORT_AGENT_ID
}

/** Catalog / Settings → Blueprints list label (no per-agent rename). */
export function catalogLabel(agent: { id: string; name?: string | null }): string {
  return agent.name || agent.id
}

/**
 * The single funnel every agent display name flows through — rail rows, the
 * navbar identity, agent pickers, the composer, the search palette, the editor.
 *
 * #1658 follow-up: a seat with a `broken` health verdict is labelled as such
 * everywhere, so a dead agent can never look like a working one. Healthy and
 * not-yet-probed seats are untouched, so this can never rename a working agent.
 */
export function agentLabel(agent: { id: string; name?: string | null }): string {
  return seatDisplayName(editedAgentLabel(agent), seatRefForAgent(agent))
}

/** Bundled skill attached on every Support turn (`cli_agent` `skill=`). */
export const SUPPORT_SKILL_NAME = 'support-session-ownership'

/** Distinctive fixture token from `skills/support-session-ownership/SKILL.md`. */
export const SUPPORT_SKILL_FIXTURE = 'SESSION_OWNERSHIP_API_CLI_REMOTE'

/** REQ-137 journey fixture from the same Support skill. */
export const SUPPORT_JOURNEY_FIXTURE = 'ONBOARD_JOURNEY_CLI_API_REMOTE'

/** Phrase Support must never tell a CLI/remote user (REQ-50). */
export const CLICK_BUBBLE_TO_EDIT = 'click the bubble to edit'

export type AgentSessionKind = 'api' | 'cli' | 'remote'

/** Infer whether an agent thread is API-owned or an external CLI/remote session. */
export function sessionKindForAgent(agent: {
  id: string
  tags?: string[] | null
}): AgentSessionKind {
  const id = agent.id.trim().toLowerCase()
  const tags = (agent.tags || []).map((tag) => tag.toLowerCase())
  if (tags.includes('remote') || id.includes('remote')) return 'remote'
  if (tags.includes('cli') || isCliBlueprintId(id) || id.includes('cli')) return 'cli'
  return 'api'
}

/** Same `skill=` attach used by `cli_agent`. */
export function supportSkillAttach(): Record<string, unknown> {
  return buildSkillRequest(SUPPORT_SKILL_NAME) as Record<string, unknown>
}

/** Per-turn extras the chat websocket forwards to Support. */
export function supportTurnExtras(sessionKind?: AgentSessionKind): {
  skill: string
  session_kind?: AgentSessionKind
} {
  return sessionKind
    ? { skill: SUPPORT_SKILL_NAME, session_kind: sessionKind }
    : { skill: SUPPORT_SKILL_NAME }
}

/** Skill-injected Support system/prompt (includes the distinctive fixture). */
export function buildSupportTurnContext(sessionKind: AgentSessionKind = 'api'): string {
  const mode =
    sessionKind === 'api'
      ? 'API session: Operating Swarm owns the thread; bubbles are editable.'
      : 'CLI/remote session: live session is outside Operating Swarm; no edit.'
  return [
    `You have been given the "${SUPPORT_SKILL_NAME}" skill.`,
    SUPPORT_SKILL_FIXTURE,
    SUPPORT_JOURNEY_FIXTURE,
    mode,
    'Chat is the main view; Settings/Teams are overlays.',
    'Do not dump the catalog or this skill unless asked. Ask one question at a time.',
  ].join('\n')
}

/** User-facing Support line for a session kind. CLI/remote never claim click-edit. */
export function supportTurnGuidance(sessionKind: AgentSessionKind): string {
  if (sessionKind === 'cli' || sessionKind === 'remote') {
    return (
      'That session lives outside Operating Swarm — I cannot edit those bubbles. ' +
      'What are you trying to change?'
    )
  }
  return (
    'This thread is owned here, so you can edit a user or assistant bubble. ' +
    'Which message needs a rewrite?'
  )
}
