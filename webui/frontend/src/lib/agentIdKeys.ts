/**
 * One rule for the seat ids the wire actually uses.
 *
 * The same agent reaches the client under more than one spelling, and two of
 * them matter for animation:
 *
 * - a kind-prefixed seat id — `team:demo-team`, `blueprint:sdlc_handoff`,
 *   `remote:hermes`, `agent:codey`;
 * - a team-member lock key — `<seat>#<member>`, e.g. `team:demo-team#codey`.
 *   Inside a team conversation a member-targeted send serialises on the member
 *   rather than on the whole team, so two members' turns interleave while an
 *   "all members" compose keeps the team-wide lock. The key that lock uses is
 *   the `agent_id` on that turn's `turn_started` / `turn_finished` bookends.
 *
 * A member is a real, animatable seat: the rail row and the chat header must
 * light up for `codey` while its turn is keyed `team:demo-team#codey`. Both
 * spellings are ordinary ids here so that one lookup resolves a member turn
 * the same way everywhere — the turn registry, the running cards and the
 * rail's working predicate must never disagree about who is running.
 */

const KIND_PREFIX_RE = /^(team|remote|agent|blueprint):/

/**
 * The seat a lock key points at, else the id with its kind prefix removed.
 *
 * `team:demo-team#codey` → `codey`, `blueprint:sdlc_handoff` → `sdlc_handoff`.
 * `all` is the fan-out sentinel, not a seat, so a key whose member segment is
 * `all` falls back to the whole key rather than resolving to nothing.
 */
export function openAgentId(agentId?: string | null): string {
  const raw = String(agentId ?? '').trim()
  if (!raw) return ''
  const hash = raw.lastIndexOf('#')
  if (hash >= 0) {
    const member = raw.slice(hash + 1).trim()
    if (member && member !== 'all') return member
  }
  return raw.replace(KIND_PREFIX_RE, '')
}

/**
 * Every id spelling one agent may be stored under, most specific first: the
 * literal id, the kind-stripped id, and — for a lock key — the member.
 *
 * The seat half of a lock key is deliberately **not** offered. A member
 * answering must not paint the whole team as working: for a single-active
 * team exactly one member answers, and the roster around it is idle.
 */
export function agentIdCandidates(agentId?: string | null): string[] {
  const raw = String(agentId ?? '').trim()
  if (!raw) return []
  const candidates = [raw]
  const add = (value: string) => {
    if (value && !candidates.includes(value)) candidates.push(value)
  }
  add(raw.replace(KIND_PREFIX_RE, ''))
  const hash = raw.lastIndexOf('#')
  if (hash >= 0) {
    const member = raw.slice(hash + 1).trim()
    if (member && member !== 'all') add(member)
  }
  return candidates
}

/**
 * True when two ids name the same seat.
 *
 * Both sides are expanded, so a registry keyed by the lock key
 * `team:demo-team#codey` still matches a row that looks itself up as
 * `codey` — and a row that looks itself up as the team does not, because the
 * seat half of a lock key is offered by neither side.
 */
export function agentIdMatches(left?: string | null, right?: string | null): boolean {
  const a = agentIdCandidates(left)
  if (a.length === 0) return false
  const b = new Set(agentIdCandidates(right))
  return a.some((id) => b.has(id))
}