/**
 * #1252 — dismissable chat-pane tips for `openai-agents` and `team` blueprints.
 *
 * Mirrors the roleAgentTip (REQ-191) / defaultLlmTip (REQ-853) pattern:
 * localStorage is immediate, and a "Never show this again" opt-out also syncs
 * to Django prefs extras via the arbitrary `values` bag — no registry key.
 *
 * A plain dismiss (checkbox unchecked) suppresses the tip for the current
 * mount only; checking "Never show this again" writes localStorage and PATCHes
 * `/v1/preferences/`, so the tip stays gone across reloads and devices.
 */

import { fetchUserPrefs, saveUserPrefs } from './userPrefs'
import { isOpenAiAgentsMember } from './teamRoster'

export type BlueprintTipKind = 'openai-agents' | 'team' | 'openai-agents-team'

export const OPENAI_AGENTS_TIP_STORAGE_KEY = 'swarm_openai_agents_tip_dismissed'
export const OPENAI_AGENTS_TIP_PREF_KEY = 'openai_agents_tip_dismissed'
export const TEAM_BLUEPRINT_TIP_STORAGE_KEY = 'swarm_team_blueprint_tip_dismissed'
export const TEAM_BLUEPRINT_TIP_PREF_KEY = 'team_blueprint_tip_dismissed'
export const OPENAI_AGENTS_TEAM_TIP_STORAGE_KEY = 'swarm_openai_agents_team_tip_dismissed'
export const OPENAI_AGENTS_TEAM_TIP_PREF_KEY = 'openai_agents_team_tip_dismissed'

export const OPENAI_AGENTS_TIP_TITLE = 'Talking to an openai-agents rig'
export const OPENAI_AGENTS_TIP_BODY =
  'You are chatting with a rig of agents that dynamically hand off tasks and change roles as needed to handle your request.'

export const OPENAI_AGENTS_TEAM_TIP_TITLE = 'Talking to an openai-agents team'
export const OPENAI_AGENTS_TEAM_TIP_BODY =
  'You are chatting with a team of agents that dynamically hand off tasks and change roles as needed to handle your request.'

export const TEAM_BLUEPRINT_TIP_TITLE = 'Talking to a workspace rig'
export const TEAM_BLUEPRINT_TIP_BODY =
  'This rig blueprint makes use of existing agents configured elsewhere in your workspace (API, CLI, and Remote agents) to collaborate on your tasks.'

const STORAGE_BY_KIND: Record<BlueprintTipKind, string> = {
  'openai-agents': OPENAI_AGENTS_TIP_STORAGE_KEY,
  team: TEAM_BLUEPRINT_TIP_STORAGE_KEY,
  'openai-agents-team': OPENAI_AGENTS_TEAM_TIP_STORAGE_KEY,
}

const PREF_BY_KIND: Record<BlueprintTipKind, string> = {
  'openai-agents': OPENAI_AGENTS_TIP_PREF_KEY,
  team: TEAM_BLUEPRINT_TIP_PREF_KEY,
  'openai-agents-team': OPENAI_AGENTS_TEAM_TIP_PREF_KEY,
}

export const BLUEPRINT_TIP_KINDS: readonly BlueprintTipKind[] = [
  'openai-agents',
  'team',
  'openai-agents-team',
]

export interface TipMember {
  id?: string | null
  name?: string | null
  kind?: string | null
  source?: string | null
  role?: string | null
}

export interface TipTeam {
  id?: string | null
  name?: string | null
  kind?: string | null
  blueprintId?: string | null
  blueprint?: string | null
  personas?: unknown[] | null
  persona_count?: number | null
  members?: TipMember[] | null
}

interface TipAgent {
  id?: string | null
  name?: string | null
  kind?: string | null
  personas?: unknown[] | null
  persona_count?: number | null
}

interface TipBlueprint {
  id?: string | null
  name?: string | null
  kind?: string | null
  personas?: unknown[] | null
  persona_count?: number | null
}

/**
 * A seat runs the openai-agents coordinator when its blueprint id/name names
 * the SDK, when the seat kind is `swarm`, or when it coordinates two or more
 * specialist personas that hand off dynamically.
 */
export function isOpenAiAgentsBlueprint(
  agent?: TipAgent | null,
  blueprint?: TipBlueprint | null,
): boolean {
  const haystack = [blueprint?.id, blueprint?.name, agent?.id, agent?.name]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()
  if (haystack.includes('openai-agents') || haystack.includes('openai agents')) return true
  if (agent?.kind === 'swarm' || blueprint?.kind === 'swarm') return true
  const personaCount =
    agent?.personas?.length ??
    agent?.persona_count ??
    blueprint?.personas?.length ??
    blueprint?.persona_count ??
    0
  return personaCount >= 2
}

export function isTeamBlueprint(
  teamId?: string | null,
  agent?: TipAgent | null,
  team?: TipTeam | null,
): boolean {
  return Boolean(teamId) || agent?.kind === 'team' || Boolean(team?.id)
}

/**
 * True when a team is backed by the openai-agents runtime rather than a
 * heterogeneous workspace rig (CLI/remote/external seats).
 *
 * If members are present, all must be openai-agents seats (API seats backed
 * by a blueprint). Otherwise, the team blueprint, swarm kind, or declared
 * personas determine the classification.
 */
export function isOpenAiAgentsTeam(opts: {
  teamId?: string | null
  team?: TipTeam | null
  agent?: TipAgent | null
  blueprint?: TipBlueprint | null
}): boolean {
  if (!isTeamBlueprint(opts.teamId, opts.agent, opts.team)) return false

  const members = opts.team?.members
  if (members && members.length > 0) {
    return members.every((m) =>
      isOpenAiAgentsMember({
        kind: (m.kind ?? 'api') as any,
        source: m.source ?? '',
      }),
    )
  }

  const haystack = [
    opts.blueprint?.id,
    opts.blueprint?.name,
    opts.agent?.id,
    opts.agent?.name,
    opts.team?.id,
    opts.team?.name,
    opts.team?.blueprintId,
    opts.team?.blueprint,
  ]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase()

  if (haystack.includes('openai-agents') || haystack.includes('openai agents')) return true
  if (
    opts.agent?.kind === 'swarm' ||
    opts.blueprint?.kind === 'swarm' ||
    opts.team?.kind === 'swarm'
  ) {
    return true
  }

  const personaCount =
    opts.team?.personas?.length ??
    opts.team?.persona_count ??
    opts.agent?.personas?.length ??
    opts.agent?.persona_count ??
    opts.blueprint?.personas?.length ??
    opts.blueprint?.persona_count ??
    0
  return personaCount >= 2
}

/**
 * Which tip (if any) applies to this seat.
 *
 * A team seat backed by an openai-agents roster receives the openai-agents-team
 * copy ('Talking to an openai-agents team'), while a heterogeneous workspace
 * rig receives the workspace-team copy ('Talking to a workspace rig').
 * Non-team seats using openai-agents receive 'openai-agents'.
 */
export function blueprintTipKindFor(opts: {
  teamId?: string | null
  team?: TipTeam | null
  agent?: TipAgent | null
  blueprint?: TipBlueprint | null
}): BlueprintTipKind | null {
  if (isTeamBlueprint(opts.teamId, opts.agent, opts.team)) {
    return isOpenAiAgentsTeam(opts) ? 'openai-agents-team' : 'team'
  }
  if (isOpenAiAgentsBlueprint(opts.agent, opts.blueprint)) return 'openai-agents'
  return null
}

export function isBlueprintTipDismissed(kind: BlueprintTipKind): boolean {
  try {
    return localStorage.getItem(STORAGE_BY_KIND[kind]) === '1'
  } catch {
    return false
  }
}

export function prefsBlueprintTipDismissed(
  prefs: { values?: Record<string, unknown> } | null | undefined,
  kind: BlueprintTipKind,
): boolean {
  return prefs?.values?.[PREF_BY_KIND[kind]] === true
}

export function persistBlueprintTipDismissedLocal(kind: BlueprintTipKind): void {
  try {
    localStorage.setItem(STORAGE_BY_KIND[kind], '1')
  } catch {
    /* persistence is best-effort */
  }
}

export async function persistBlueprintTipDismissed(
  kind: BlueprintTipKind,
  neverShowAgain: boolean,
): Promise<void> {
  if (!neverShowAgain) return
  persistBlueprintTipDismissedLocal(kind)
  await saveUserPrefs({ values: { [PREF_BY_KIND[kind]]: true } })
}

/**
 * Server bag wins when present. A local-only dismiss imports to the server
 * once when the extras key is missing (same as roleAgentTip).
 */
export async function hydrateBlueprintTipsDismissed(): Promise<Record<BlueprintTipKind, boolean>> {
  const local: Record<BlueprintTipKind, boolean> = {
    'openai-agents': isBlueprintTipDismissed('openai-agents'),
    team: isBlueprintTipDismissed('team'),
    'openai-agents-team': isBlueprintTipDismissed('openai-agents-team'),
  }
  const server = await fetchUserPrefs()
  if (!server) return local
  const merged = { ...local }
  for (const kind of BLUEPRINT_TIP_KINDS) {
    if (prefsBlueprintTipDismissed(server, kind)) {
      persistBlueprintTipDismissedLocal(kind)
      merged[kind] = true
      continue
    }
    const extras = server.values || {}
    const missing = extras[PREF_BY_KIND[kind]] === undefined
    if (local[kind] && (server.empty || missing)) {
      await saveUserPrefs({ values: { [PREF_BY_KIND[kind]]: true } })
    }
  }
  return merged
}
