import { describe, expect, it } from 'vitest'
import {
  activeCliRailAgentId,
  activeRailId,
  activeRailIdFromParams,
  isHerdrRowActive,
  railSelectionFromParams,
  railSelectionKind,
} from '../railActive'

const params = (query: string) => new URLSearchParams(query.replace(/^\?/, ''))

describe('railActive (#542)', () => {
  it('resolves a team scope to the team: pin id shape, not the bare id', () => {
    const selection = railSelectionFromParams(params('?team=research'))
    expect(selection.teamId).toBe('research')
    expect(railSelectionKind(selection)).toBe('team')
    // The pin/row ids are stored as `team:<id>` while the query param is bare,
    // so a plain equality would silently never match.
    expect(activeRailId(selection)).toBe('team:research')
    expect(activeRailId(selection)).not.toBe('research')
  })

  it('resolves a remote scope to the remote: pin id shape', () => {
    const selection = railSelectionFromParams(params('?remote=herdr'))
    expect(railSelectionKind(selection)).toBe('remote')
    expect(activeRailId(selection)).toBe('remote:herdr')
  })

  it('resolves a seat scope to the blueprint id', () => {
    const selection = railSelectionFromParams(params('?blueprint=codey'))
    expect(railSelectionKind(selection)).toBe('seat')
    expect(activeRailId(selection)).toBe('codey')
  })

  it('gives team precedence over remote over blueprint', () => {
    // A team/remote selection may also carry a stale `?blueprint=`; precedence
    // is what keeps the team row active instead of a leftover seat row.
    expect(activeRailIdFromParams(params('?team=t1&remote=r1&blueprint=codey'))).toBe('team:t1')
    expect(activeRailIdFromParams(params('?remote=r1&blueprint=codey'))).toBe('remote:r1')
    expect(activeRailIdFromParams(params('?blueprint=codey'))).toBe('codey')
  })

  it('never returns an empty id — no scope falls back to the support seat', () => {
    // Matches `defaultBlueprintId`, which is what the seat scope has always
    // resolved to. An empty id would make `Boolean(activeRail && ...)` guards
    // silently disable every highlight again.
    expect(activeRailIdFromParams(params(''))).not.toBe('')
    expect(activeRailIdFromParams(null)).not.toBe('')
  })

  it('ignores blank and whitespace-only params instead of selecting a blank scope', () => {
    const selection = railSelectionFromParams(params('?team=&remote=%20&blueprint=codey'))
    expect(selection.teamId).toBe('')
    expect(selection.remoteId).toBe('')
    expect(railSelectionKind(selection)).toBe('seat')
  })

  it('tolerates a missing search-params object', () => {
    expect(() => railSelectionFromParams(undefined)).not.toThrow()
    expect(railSelectionKind(railSelectionFromParams(undefined))).toBe('seat')
  })

  // #543: herdr seats are URL-addressable now — `?remote=herdr&session=<agent>`
  // names exactly one row, so that row (and only that row) goes active.
  it('names the targeted herdr row from a herdr chat URL (#543)', () => {
    expect(isHerdrRowActive(params('?remote=herdr&session=w3%3Ap1'))).toBe('herdr:w3:p1')
    expect(isHerdrRowActive(params('?remote=herdr'))).toBe('')
    expect(isHerdrRowActive(params('?remote=herdr&session='))).toBe('')
    expect(isHerdrRowActive(params('?remote=omb&session=x'))).toBe('')
    expect(isHerdrRowActive(undefined)).toBe('')
  })

  // #1203: when the herdr URL names a session, `activeRailId` must resolve to
  // the herdr AGENT row (`herdr:<session>`), never the bare remote scope —
  // otherwise both the agent row (via `activeHerdrRow`) and the local Herdr
  // remote row (via `remote:herdr`) highlight at the same time.
  describe('#1203: a named herdr session owns the active row', () => {
    it('resolves ?remote=herdr&session=<agent> to herdr:<agent>, not remote:herdr', () => {
      expect(activeRailIdFromParams(params('?remote=herdr&session=w3%3Ap2'))).toBe('herdr:w3:p2')
    })

    it('keeps the bare ?remote=herdr scope on the remote row', () => {
      expect(activeRailIdFromParams(params('?remote=herdr'))).toBe('remote:herdr')
    })

    it('leaves non-herdr remotes on the remote row even with a session', () => {
      // OMB sessions are bots on the far side — the seat row is the remote,
      // so ?remote=omb&session=x must keep highlighting `remote:omb`.
      expect(activeRailIdFromParams(params('?remote=omb&session=x'))).toBe('remote:omb')
    })
  })

  // A derived CLI row id is `<cli>_agent`, but its chat URL is
  // `?blueprint=cli_agent&cli=<cli>` — the `<cli>_agent` id alone classifies as
  // an API seat client-side. This resolver is what lights the derived row.
  describe('activeCliRailAgentId — the derived CLI row a ?cli= URL names', () => {
    it('maps blueprint=cli_agent&cli=<name> to <name>_agent', () => {
      expect(activeCliRailAgentId(params('?blueprint=cli_agent&cli=agy'))).toBe('agy_agent')
      expect(activeCliRailAgentId(params('?blueprint=cli_agent&cli=opencode'))).toBe(
        'opencode_agent',
      )
    })

    it('accepts a legacy <name>_agent blueprint id too', () => {
      expect(activeCliRailAgentId(params('?blueprint=agy_agent&cli=agy'))).toBe('agy_agent')
    })

    it('returns "" without a cli param', () => {
      expect(activeCliRailAgentId(params('?blueprint=cli_agent'))).toBe('')
      expect(activeCliRailAgentId(params('?blueprint=cli_agent&cli='))).toBe('')
      expect(activeCliRailAgentId(params('?blueprint=cli_agent&cli=%20'))).toBe('')
    })

    it('returns "" when the blueprint scope is not a CLI', () => {
      expect(activeCliRailAgentId(params('?blueprint=codey&cli=agy'))).toBe('')
      expect(activeCliRailAgentId(params('?team=t1&cli=agy'))).toBe('')
      expect(activeCliRailAgentId(undefined)).toBe('')
    })

    it('returns "" when team or remote scope wins over a stale cli query', () => {
      expect(activeCliRailAgentId(params('?team=alpha&blueprint=cli_agent&cli=agy'))).toBe('')
      expect(activeCliRailAgentId(params('?remote=openmuse&blueprint=cli_agent&cli=agy'))).toBe('')
      expect(activeCliRailAgentId(params('?team=alpha&remote=openmuse&blueprint=cli_agent&cli=agy'))).toBe('')
    })
  })
})
