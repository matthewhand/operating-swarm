/**
 * Declared team roster from a team blueprint (REQ-81 / #433).
 *
 * Distinct from the live “currently working” stack (#394 / #398). Faces come
 * from a static openai-agents parse (count + names). Unknown / unparsable
 * source is one generic face and no invented names.
 */

import type { StackFace } from './avatarStack'
import { assignedTeamBlueprintId } from './teamEdits'
import {
  UNPARSED_PERSONAS,
  normalizePersonaResult,
  type BlueprintPersona,
  type PersonaParseResult,
} from './personaParse'

export interface DeclaredTeamRoster extends PersonaParseResult {
  blueprintId: string
  generic: boolean
  /**
   * The roster's own member ids, kept so a declared persona face can be bound
   * to a seat the runtime can actually report as running. Persona names are
   * display names from a static parse, so binding is by agreement (a member
   * whose id or name slugifies to the persona) and never by guesswork — a
   * persona with no agreeing member keeps no seat and so never animates.
   */
  seats: DeclaredSeat[]
}

export interface DeclaredSeat {
  id: string
  name?: string
}

export function personasFromBlueprint(
  blueprint:
    | { id?: string; persona_count?: number; personas?: BlueprintPersona[] }
    | null
    | undefined,
): PersonaParseResult {
  if (!blueprint) return { ...UNPARSED_PERSONAS }
  return normalizePersonaResult({
    count: blueprint.persona_count,
    personas: blueprint.personas,
  })
}

export function declaredRosterForTeam(
  team: {
    id: string
    blueprintId?: string | null
    blueprint?: string | null
    personas?: BlueprintPersona[]
    members?: { id: string; name?: string }[]
  },
  catalog: Array<{ id: string; persona_count?: number; personas?: BlueprintPersona[] }>,
): DeclaredTeamRoster | null {
  const catalogIds = catalog.map((item) => item.id)
  const blueprintId = assignedTeamBlueprintId(team, catalogIds)
  if (!blueprintId) return null
  const fromTeam = team.personas?.length
    ? normalizePersonaResult({ count: team.personas.length, personas: team.personas })
    : null
  const fromCatalog = personasFromBlueprint(catalog.find((item) => item.id === blueprintId))
  const parsed = fromTeam?.parsed ? fromTeam : fromCatalog
  return {
    blueprintId,
    ...parsed,
    generic: !parsed.parsed,
    seats: declaredSeats(team.members),
  }
}

function declaredSeats(members: { id: string; name?: string }[] | undefined): DeclaredSeat[] {
  const seats: DeclaredSeat[] = []
  for (const member of members ?? []) {
    const id = typeof member?.id === 'string' ? member.id.trim() : ''
    if (!id || seats.some((seat) => seat.id === id)) continue
    seats.push({ id, name: member.name })
  }
  return seats
}

/**
 * The roster seat a declared persona names, or `null`.
 *
 * A persona is a display name from a static parse and a member is an id, so
 * the only binding that is safe is the one where the two already say the same
 * thing: the persona slug equals the member id, or the member's name. Anything
 * else stays unbound, and an unbound face never animates — the right failure
 * for a row that cannot prove which seat is working.
 */
export function declaredSeatForPersona(
  personaName: string,
  seats: readonly DeclaredSeat[],
): DeclaredSeat | null {
  const slug = slugPersona(personaName)
  return (
    seats.find((seat) => slugPersona(seat.id) === slug) ??
    seats.find((seat) => (seat.name ? slugPersona(seat.name) === slug : false)) ??
    null
  )
}

/**
 * Declared persona faces for the rail / header group avatar.
 *
 * `isWorking` is the caller's own "is this seat running right now" predicate —
 * the rail's live working registry, the header's turn snapshot. Passing it is
 * what lets a single-active team light up the one member that answered: with
 * no predicate a declared face carries no working state at all, so neither
 * pane can show who is working.
 */
export function facesFromDeclaredRoster(
  roster: DeclaredTeamRoster,
  groupId: string,
  isWorking?: (seatId: string) => boolean,
): StackFace[] {
  if (!roster.parsed || roster.personas.length === 0) {
    return [
      {
        id: `${groupId}:generic`,
        name: '',
        startedAt: 0,
        markId: groupId,
      },
    ]
  }
  const seats = roster.seats ?? []
  return roster.personas.map((persona, index) => {
    const seat = declaredSeatForPersona(persona.name, seats)
    return {
      id: `${groupId}:${slugPersona(persona.name)}`,
      // `agentId` is what a working predicate resolves. Without a bound seat it
      // stays unset, so the face is themed by name and never animates.
      agentId: seat?.id,
      name: persona.name,
      startedAt: index,
      markId: persona.name,
      working: Boolean(seat && isWorking && isWorking(seat.id)),
    }
  })
}

export function slugPersona(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'persona'
}
