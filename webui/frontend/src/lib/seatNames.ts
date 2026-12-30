/**
 * #2037 — one seat-name resolver, covering every seat kind.
 *
 * A transcript row's attribution line names two seats: the one whose turn wrote
 * it and the one it speaks as. Both are looked up by id here, and an id this
 * index does not know renders **as itself**. That last part is the contract, not
 * a shrug: a raw id is ugly and honest, and borrowing the presenter's name for
 * an unknown producer is the substitution the whole two-field design exists to
 * refuse.
 *
 * The gap this closes
 * -------------------
 * The index used to be built from `blueprints` and `cliAgents` only. Those two
 * rosters are the `api` and `cli` kinds. `team` and `remote` seats live in
 * neither, so a team member's or a remote seat's id reached the reader as
 * `a3f1c9e2`:
 *
 *     Written by a3f1c9e2 · Answering as Codey
 *
 * `AGENTS.md` §3 makes four seat kinds first class — `api`, `cli`, `remote`,
 * `team` — so "resolves for two of them" was never a finished state.
 *
 * Precedence, and why it is first-wins
 * -----------------------------------
 * The order below is `api → cli → team → remote`, and the first roster to claim
 * an id keeps it. Two reasons, both about never showing a wrong name:
 *
 *   - It is the order the rail's own row-identity lookup uses (a pin rename, then
 *     the agent catalog, then `team:` rows, then `remote:` rows), so a seat is
 *     named the same way in the rail and in the transcript.
 *   - Because it is first-wins rather than merge-wins, an id claimed by a roster
 *     can never be re-claimed by a later one. That is what makes it safe for the
 *     remote source to answer to two spellings of one seat (below): the looser
 *     source is last, so anything a stricter roster already named keeps its name.
 *
 * A remote seat is written down under two ids in this codebase — bare in the
 * chat URL (`?remote=<id>`) and `remote:`-prefixed in the rail (`remoteHideId`)
 * — so the remote source answers to both. It is one name for one row, not a
 * choice between two candidates: there is no second remote to confuse it with,
 * and every roster that could have claimed the id already got its turn.
 */
import { remoteHideId } from './remotesCatalog'

/**
 * The four first-class seat kinds (`AGENTS.md` §3). Declared so a call site can
 * be told apart from a roster, and so the tests can state that all four resolve
 * rather than two.
 */
export const SEAT_KINDS = ['api', 'cli', 'remote', 'team'] as const
export type SeatKind = (typeof SEAT_KINDS)[number]

type Row = Record<string, unknown>

export interface SeatNameSources {
  /** `api` seats — the blueprint catalog. */
  blueprints?: readonly unknown[] | null
  /** `cli` seats — configured CLI agents. */
  cliAgents?: readonly unknown[] | null
  /** `team` seats — the open team's members, in roster order. */
  teamMembers?: readonly unknown[] | null
  /** `remote` seats — configured remote connections. */
  remotes?: readonly unknown[] | null
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * A remote row's display name, from the row's own fields.
 *
 * A remote row with no name of its own gets **no entry**, and so renders as its
 * id. `remoteDisplayName` would synthesise the literal string "Remote" here, which
 * is not this seat's name: it would replace a readable id with a word that looks
 * like a name and tells the reader nothing.
 */
function remoteRowName(row: Row): string {
  return trimmedString(row.title) || trimmedString(row.name)
}

/** The ids one roster row answers to, in the order they should be tried. */
function entriesFor(row: Row, remote: boolean): Array<{ id: string; name: string }> {
  const rawId = trimmedString(row.id)
  if (!rawId) return []
  const name = remote ? remoteRowName(row) : trimmedString(row.name)
  // No name means no entry. A row with an id and no display name is not a seat we
  // can talk about, and writing `''` would put an empty label on a line that is
  // supposed to be readable.
  if (!name) return []
  if (!remote) return [{ id: rawId, name }]
  return [{ id: remoteHideId(rawId), name }, { id: rawId, name }]
}

function addRows(
  index: Map<string, string>,
  rows: readonly unknown[] | null | undefined,
  remote: boolean,
) {
  if (!Array.isArray(rows)) return
  for (const candidate of rows as Row[]) {
    if (!candidate || typeof candidate !== 'object') continue
    for (const { id, name } of entriesFor(candidate, remote)) {
      if (!index.has(id)) index.set(id, name)
    }
  }
}

/**
 * Every seat id this machine can name, mapped to the name it answers to.
 *
 * Never mutates its input, never invents an entry, and never resolves an id to a
 * name belonging to a different row.
 */
export function seatNameIndex(sources: SeatNameSources): Map<string, string> {
  const index = new Map<string, string>()
  addRows(index, sources.blueprints, false)
  addRows(index, sources.cliAgents, false)
  addRows(index, sources.teamMembers, false)
  // Last, and therefore only ever for ids nothing stricter already claimed.
  addRows(index, sources.remotes, true)
  return index
}

/**
 * The lookup a renderer hands to `rowAttribution`: a seat id, or the id itself
 * when no roster knows it.
 *
 * The `?? id` is the whole point of the widening. A resolver that filled an
 * unknown id from anywhere else — the page's seat, the presenter, a prefix
 * stripped off a `remote:` id — would render a name for a seat it never
 * identified. An unresolved id stays legible as an id, which is the honest
 * rendering and the one the rest of the feature is built to allow. A blank id
 * answers with the empty string rather than with itself.
 */
export function seatNameFromIndex(
  index: ReadonlyMap<string, string>,
): (agentId: string) => string {
  return (agentId: string) => {
    const id = trimmedString(agentId)
    if (!id) return ''
    return index.get(id) ?? id
  }
}
