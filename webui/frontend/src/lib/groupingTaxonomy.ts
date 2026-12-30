/**
 * Grouping taxonomy — what a group of seats *relates* like, and therefore what
 * the UI has to make visible.
 *
 * Three grouping behaviours are all rendered as "some seats in a group", so a
 * view built from a member list teaches nothing. They differ in the relation
 * between members, and that relation is the only thing worth drawing:
 *
 * | grouping            | relation                     | visible                    |
 * | ------------------- | ---------------------------- | -------------------------- |
 * | Section             | none — siblings in a bucket  | grouping; no arrows, no order |
 * | Group, concurrent   | simultaneity                 | one transcript, all at once |
 * | Group, sequential   | direction and order          | A -> B, and the order      |
 *
 * **A sequential group is a chain, not a box.** The stored flag is
 * `sequential` (`src/swarm/core/team_rosters.py`), which selects fan-out versus
 * relay, and the order it runs in is `members` array order — so the order is
 * load-bearing and has to be drawn rather than left to array position.
 *
 * **Why concurrent and sequential share one kind.** A `ChatConversation` is
 * bound to exactly one seat: `conversation_agent_mismatch`
 * (`src/swarm/core/chat_db.py`) refuses a thread whose recorded `agent_id`
 * differs from the caller, because letting two seats share an id corrupted
 * transcripts irrecoverably. Concurrency therefore cannot be a property of a
 * *conversation* — there is no per-conversation membership to store, so a
 * transient third rig family would have nothing to resolve against. What
 * concurrency actually is today is `sequential: false` on a roster:
 * `team_roster_executor.execute_roster` gathers one task per member and
 * `respond_with_roster_run` records the combined result as a single assistant
 * turn. So the middle and last rows above are *one object in two modes*, which
 * is why they share a kind here and are told apart by the stored flag — never by
 * a type switch the operator flips.
 *
 * Two families, three relations. The relation comes from the data, so the view
 * cannot disagree with what the executor will do.
 *
 * **Edges are derived, never flattened.** `handoff` and `as_tool` are different
 * relationships — `rig_topology.py` maps them to `delegates_to` and
 * `collaborates_with`, and `team_rosters.py` keeps `wires` as derived booleans
 * for old readers on purpose. Collapsing both into "members" would throw away
 * the distinction the store went out of its way to keep, so a parsed edge keeps
 * its kind and its channel.
 *
 * **Unknown keys are rejected, not ignored.** A typo'd field that silently
 * no-ops is worse than an error: the operator believes they configured a
 * handoff that does not exist. `parseRosterForGrouping` therefore names every
 * unrecognised key, and callers surface the problems rather than rendering a
 * half-understood group as a working one. This mirrors the writer/reader split
 * in `src/swarm/core/role_assignments.py` — validate on the way in, normalise
 * and *report* on the way out, so a damaged row cannot wedge the pane.
 */
import { type RigEdgeKind } from './rigLabels'

/**
 * The relation between members. `none` is a Section: siblings in a container
 * with nothing between them.
 */
export const GROUPING_RELATIONS = ['none', 'concurrent', 'sequential'] as const
export type GroupingRelation = (typeof GROUPING_RELATIONS)[number]

/**
 * The two stored rig families (`src/swarm/core/rig_addresses.py`: dynamic
 * Sections, static rosters). Deliberately not a third value — see the module
 * note on why a conversation cannot be one.
 */
export const GROUPING_KINDS = ['section', 'roster'] as const
export type GroupingKind = (typeof GROUPING_KINDS)[number]

/** Names that distinguish the three by relation, never by colour or position. */
export const RELATION_DISPLAY: Record<
  GroupingRelation,
  { name: string; short: string; summary: string }
> = {
  none: {
    name: 'Section',
    short: 'Grouping',
    summary: 'Seats sit side by side. Nothing links them, so nothing orders them.',
  },
  concurrent: {
    name: 'Concurrent group',
    short: 'Simultaneity',
    summary:
      'Every member answers at once and all of it lands in one transcript. Member order means nothing here.',
  },
  sequential: {
    name: 'Sequential group',
    short: 'Direction and order',
    summary:
      'One member hands off to the next and each reply is carried forward. The order decides the result.',
  },
}

/**
 * Whether a member order is meaningful for a relation. A Section has no edges,
 * so an order control there would be a lie about what the thing is; a
 * concurrent group draws its members from `asyncio.gather`, so its order is not
 * read by anything. Only the sequential chain has an order to change.
 */
export function relationHasOrder(relation: GroupingRelation): boolean {
  return relation === 'sequential'
}

/** Whether a relation is drawn with arrows between members. */
export function relationHasEdges(relation: GroupingRelation): boolean {
  return relation === 'sequential'
}

/**
 * Coerce a stored `sequential` flag the way the backend does.
 *
 * This is a transcription of `normalize_sequential`
 * (`src/swarm/core/team_rosters.py:71`), which is the only thing that decides
 * how a roster is scheduled. It matters that the two agree on **strings**:
 * `normalize_sequential("false")` is `False`, because it only accepts
 * `{"1","true","yes","on","sequential"}`. A JavaScript truthiness test would
 * say `true` for the same value, so the UI would draw a chain for a roster the
 * executor runs as a fan-out — the view disagreeing with the behaviour, which
 * is the one thing this whole taxonomy exists to prevent. `serialize_roster`
 * publishes a real bool, so this only bites a row that arrived some other way;
 * it still has to be right, because "the flag is always a bool" is exactly the
 * assumption that makes the disagreement possible.
 */
function normalizeSequential(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (value === null || value === undefined) return false
  if (typeof value === 'number') return Boolean(value)
  return ['1', 'true', 'yes', 'on', 'sequential'].includes(String(value).trim().toLowerCase())
}

/**
 * The relation a stored roster will actually be executed with.
 *
 * The TypeScript half of `relation_for_roster`
 * (`src/swarm/core/grouping.py`), and deliberately the same signature: the
 * caller hands over the data and gets the behaviour's name back, so no caller
 * can pass a label where a relation belongs. Both roster relations come from
 * this one flag; a Section is not a roster, so `none` cannot come out of here.
 */
export function relationForRoster(roster: unknown): GroupingRelation {
  if (!roster || typeof roster !== 'object' || Array.isArray(roster)) return 'concurrent'
  return normalizeSequential((roster as { sequential?: unknown }).sequential)
    ? 'sequential'
    : 'concurrent'
}

/**
 * Why a relation cannot be drawn as configured, or `undefined` when it can.
 *
 * The verdict is **relation-specific**, and the two relations fail for
 * opposite reasons, which is why one flat "does it have edges?" check would be
 * wrong in both directions:
 *
 * * a **sequential** group with no declared edge has a direction it never
 *   stated — its order would be array position masquerading as a handoff;
 * * a **concurrent** group has no edges *by definition*, because simultaneity
 *   is not expressed as arrows, so demanding them would flag every correct
 *   concurrent group as broken.
 *
 * Two callers need this verdict and must not each grow their own copy:
 * `parseRosterForGrouping` for the read-only taxonomy pane, and
 * `buildRigTopology` for the composer's topology. One rule, two callers.
 */
export function unconfiguredRelationReason(
  relation: GroupingRelation,
  memberCount: number,
  edgeCount: number,
): string | undefined {
  if (memberCount === 0) return 'This group has no members yet.'
  if (relation === 'sequential' && edgeCount === 0) {
    return (
      'A sequential group needs at least one handoff or as-tool slot. Without one ' +
      'there is no declared direction, so the order is not doing anything.'
    )
  }
  return undefined
}

export interface GroupingMember {
  id: string
  name: string
  kind: string
  role: string
  /** A `kind=team` slot names a child roster, not a seat. */
  nested?: boolean
  runnable?: boolean
}

export interface GroupingEdge {
  from: string
  to: string
  kind: RigEdgeKind
  /** The Tools-pane slot this edge came from: `handoff` or `as_tool`. */
  channel: string
}

/** A roster projected onto one of the three relations. */
export interface GroupingRoster {
  id: string
  name: string
  kind: 'roster'
  relation: GroupingRelation
  members: GroupingMember[]
  /** Declaration order. Load-bearing only when `relation` is `sequential`. */
  edges: GroupingEdge[]
  decision?: string
  /** True when the relation is drawn but the data cannot support it. */
  unconfigured: boolean
  /** Why it is unconfigured, in words an operator can act on. */
  unconfiguredReason?: string
  /** Source keys this parser did not recognise. Empty for a clean row. */
  problems: string[]
}

/** A Section projected onto the `none` relation. */
export interface GroupingSection {
  id: string
  name: string
  kind: 'section'
  relation: 'none'
  members: GroupingMember[]
  problems: string[]
}

export type GroupingEntry = GroupingRoster | GroupingSection

// Keys `serialize_roster` and the OpenAPI schema actually publish. A key
// outside this set is a typo or a field from a newer backend, and either way it
// must not be dropped in silence.
const ROSTER_KEYS = new Set([
  'id',
  'object',
  'name',
  'members',
  'wires',
  'decision',
  'tools',
  'sequential',
  'chief_of_staff_id',
  'chief_of_staff_instructions',
  'blueprint_id',
  'persona_count',
  'personas',
])

const MEMBER_KEYS = new Set(['id', 'name', 'kind', 'role', 'source', 'team_id', 'description'])

const TOOL_KEYS: Record<string, Set<string>> = {
  handoff: new Set(['type', 'to', 'from']),
  as_tool: new Set(['type', 'agent']),
  mcp: new Set(['type', 'server', 'agents']),
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function asId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The lead an edge hangs off when a slot names no source: the declared chief of
 * staff, else the first member. Mirrors `rig_topology.build_rig_topology`, so a
 * chain drawn here starts where the stored topology starts.
 */
function leadIdFor(raw: Record<string, unknown>, memberIds: string[]): string {
  const declared = asId(raw.chief_of_staff_id)
  if (declared && memberIds.includes(declared)) return declared
  return memberIds[0] ?? ''
}

/**
 * Derive edges from the Tools pane slots, falling back to the legacy `wires`
 * booleans **only** when the roster declares no tools — the same precedence
 * `rig_topology.py` uses, so the two never double-count.
 *
 * `handoff` becomes `delegates_to`; `as_tool` becomes `collaborates_with`. An
 * `mcp` slot is a server grant, not a member-to-member relation, so it produces
 * no edge: the topology view never invents an edge the data does not carry.
 */
function deriveEdges(
  raw: Record<string, unknown>,
  memberIds: string[],
  problems: string[],
): GroupingEdge[] {
  const edges: GroupingEdge[] = []
  const seen = new Set<string>()
  const lead = leadIdFor(raw, memberIds)

  const add = (from: string, to: string, kind: RigEdgeKind, channel: string) => {
    if (!from || !to || from === to) return
    if (!memberIds.includes(from) || !memberIds.includes(to)) return
    const key = `${from} ${to} ${kind}`
    if (seen.has(key)) return
    seen.add(key)
    edges.push({ from, to, kind, channel })
  }

  const tools = Array.isArray(raw.tools) ? raw.tools : []
  if (tools.length > 0) {
    for (const tool of tools) {
      if (!isRecord(tool)) {
        problems.push('tools[]: expected an object')
        continue
      }
      const type = asId(tool.type)
      const allowed = TOOL_KEYS[type]
      if (!allowed) {
        problems.push(`tools[].type: unknown tool type ${JSON.stringify(tool.type)}`)
        continue
      }
      for (const key of Object.keys(tool)) {
        if (!allowed.has(key)) problems.push(`tools[${type}].${key}: unknown key`)
      }
      if (type === 'handoff') {
        add(asId(tool.from) || lead, asId(tool.to), 'delegates_to', 'handoff')
      } else if (type === 'as_tool') {
        add(lead, asId(tool.agent), 'collaborates_with', 'as_tool')
      }
    }
    return edges
  }

  // No declared tools: the legacy booleans are the only edge information there
  // is. Every non-lead member gets the relations the roster switches on.
  const wires = isRecord(raw.wires) ? raw.wires : {}
  if (!lead) return edges
  for (const id of memberIds.slice(1)) {
    if (wires.handoff === true) add(lead, id, 'delegates_to', 'handoff')
    if (wires.as_tool === true) add(lead, id, 'collaborates_with', 'as_tool')
  }
  return edges
}

/**
 * Project one roster row onto its relation.
 *
 * An absent or falsy `sequential` means **concurrent**, which is what
 * `normalize_sequential` stores and what `execute_roster` reads. That default is
 * not an inference here — an existing roster that predates the toggle really
 * does fan out, so rendering it as concurrent reports the truth rather than
 * reclassifying it. The coercion itself lives in `relationForRoster`, so the
 * settings pane and the composer's topology cannot each invent their own.
 */
function decisionLabel(value: unknown, relation: GroupingRelation): string | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value) || value.invalid === true) return 'Decision routing is invalid.'
  if (value.signal === 'off') return 'Decision routing off.'
  if (value.signal !== 'service' && value.signal !== 'llm') return 'Decision routing is unrecognized.'
  if (relation === 'sequential') return 'Decision routing conflicts with sequential execution.'
  if (value.signal === 'llm') return 'An LLM chooses who answers the group.'
  return value.endpoint_configured === true
    ? 'A configured service chooses who answers the group.'
    : 'Decision service is not configured.'
}

export function parseRosterForGrouping(raw: unknown): GroupingRoster {
  const problems: string[] = []
  if (!isRecord(raw)) {
    return {
      id: '',
      name: '',
      kind: 'roster',
      relation: 'concurrent',
      members: [],
      edges: [],
      unconfigured: true,
      unconfiguredReason: 'This group row is not an object, so nothing about it could be read.',
      problems: ['roster: expected an object'],
    }
  }

  for (const key of Object.keys(raw)) {
    if (!ROSTER_KEYS.has(key)) problems.push(`${key}: unknown key`)
  }

  const id = asId(raw.id)
  const name = asId(raw.name) || id

  const members: GroupingMember[] = []
  const memberIds: string[] = []
  const memberRows = Array.isArray(raw.members) ? raw.members : []
  const memberSeen = new Set<string>()
  for (const row of memberRows) {
    if (!isRecord(row)) {
      problems.push('members[]: expected an object')
      continue
    }
    for (const key of Object.keys(row)) {
      if (!MEMBER_KEYS.has(key)) problems.push(`members[].${key}: unknown key`)
    }
    const memberId = asId(row.id)
    if (!memberId || memberSeen.has(memberId)) continue
    memberSeen.add(memberId)
    memberIds.push(memberId)
    const source = asId(row.source)
    const kind = asId(row.kind) || 'unknown'
    members.push({
      id: memberId,
      name: asId(row.name) || memberId,
      kind,
      runnable: source ? /^(blueprint|cli|remote|placeholder:remote):\s*\S/i.test(source)
        : ['api', 'cli', 'remote'].includes(kind),
      role: asId(row.role) || 'default',
      nested: asId(row.kind) === 'team',
    })
  }

  const relation = relationForRoster(raw)
  const edges = deriveEdges(raw, memberIds, problems)

  const unconfiguredReason = members.some(member => member.runnable)
    ? undefined : 'This group has no runnable members yet.'
  const unconfigured = unconfiguredReason !== undefined

  return {
    id,
    name,
    kind: 'roster',
    relation,
    members,
    edges,
    unconfigured,
    unconfiguredReason,
    decision: decisionLabel(raw.decision, relation),
    problems,
  }
}

/**
 * Project one Section. Membership is the whole of it: a Section has no edges,
 * so there is no order to read out of it.
 */
export function parseSectionForGrouping(
  raw: unknown,
  membersById: Readonly<Record<string, { name: string; kind?: string }>> = {},
): GroupingSection {
  const problems: string[] = []
  if (!isRecord(raw)) {
    return { id: '', name: '', kind: 'section', relation: 'none', members: [], problems: ['section: expected an object'] }
  }
  const id = asId(raw.id)
  const name = asId(raw.name) || id
  const listed = Array.isArray((raw as { members?: unknown }).members) ? ((raw as { members: unknown[] }).members) : []
  const members: GroupingMember[] = []
  const seen = new Set<string>()
  for (const entry of listed) {
    const memberId = asId(entry)
    if (!memberId || seen.has(memberId)) continue
    seen.add(memberId)
    const known = membersById[memberId]
    members.push({
      id: memberId,
      name: known?.name || memberId,
      kind: known?.kind || (/^remote:.+/.test(memberId) ? 'remote' :
        /^team:.+/.test(memberId) ? 'team' : 'unknown'),
      role: 'default',
    })
  }
  return { id, name, kind: 'section', relation: 'none', members, problems }
}

/**
 * The chain a sequential group runs in: its members in declaration order.
 * Returns an empty list for any relation without an order, so a caller cannot
 * accidentally render a concurrent group as a chain.
 */
export function sequentialOrder(roster: GroupingRoster): GroupingMember[] {
  return roster.relation === 'sequential' ? roster.members.filter(member => member.runnable !== false) : []
}

/**
 * Move the member at *index* by *delta* positions, returning a new id list.
 * A no-op at either end rather than a wrap, because a silently wrapping list
 * looks like a working reorder while moving the wrong seat.
 */
export function reorderMembers(ids: readonly string[], index: number, delta: number): string[] {
  const next = [...ids]
  const to = index + delta
  if (index < 0 || index >= next.length || to < 0 || to >= next.length) return ids.slice()
  const [moved] = next.splice(index, 1)
  next.splice(to, 0, moved)
  return next
}

export { RIG_EDGE_KINDS, RIG_EDGE_LABEL, type RigEdgeKind } from './rigLabels'
