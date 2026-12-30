import { describe, expect, it } from 'vitest'
import {
  AGENT_MODEL_DEFAULT_SOURCES,
  resolveAgentModelDefault,
  UNSET_AGENT_MODEL_DEFAULT,
} from '../agentModelDefault'

/**
 * Every rung set at once, so the assertion names the winner.
 *
 * A round-trip test cannot do this: with three stores holding the same value,
 * "the value came back" passes whichever store happened to be written first.
 * The property under test is *which* store answers, so every rung is populated
 * and the expected `source` is asserted.
 */
const ALL_RUNGS = {
  agent: { provider: 'vendor-a', model: 'chosen' },
  dropdown: { api: 'from-dropdown' },
  store: 'from-store',
  edits: { seats: [{ id: 'from-edits', kind: 'llm' }] },
  installationDefault: 'from-installation',
}

describe('resolveAgentModelDefault — the precedence ladder', () => {
  it('declares the rungs it walks, most specific first', () => {
    expect(AGENT_MODEL_DEFAULT_SOURCES).toEqual([
      'agent',
      'dropdown',
      'store',
      'edits',
      'installation',
      'unset',
    ])
  })

  it('the server home outranks every legacy store', () => {
    expect(resolveAgentModelDefault(ALL_RUNGS)).toEqual({
      provider: 'vendor-a',
      model: 'chosen',
      source: 'agent',
      explicit: true,
    })
  })

  it('the dropdown bag outranks the agent store and the editor edits', () => {
    const { agent: _agent, ...rest } = ALL_RUNGS
    expect(resolveAgentModelDefault(rest).source).toBe('dropdown')
    expect(resolveAgentModelDefault(rest).model).toBe('from-dropdown')
  })

  it('the agent store outranks the editor edits', () => {
    const { agent: _a, dropdown: _d, ...rest } = ALL_RUNGS
    expect(resolveAgentModelDefault(rest).source).toBe('store')
    expect(resolveAgentModelDefault(rest).model).toBe('from-store')
  })

  it('the editor edits are read, and the first llm: seat is the value', () => {
    const { agent: _a, dropdown: _d, store: _s, ...rest } = ALL_RUNGS
    expect(resolveAgentModelDefault(rest).source).toBe('edits')
    expect(resolveAgentModelDefault(rest).model).toBe('from-edits')
  })

  it('the installation default is the floor and is never explicit', () => {
    const got = resolveAgentModelDefault({ installationDefault: 'from-installation' })
    expect(got.source).toBe('installation')
    expect(got.explicit).toBe(false)
  })

  it('nothing configured is unset, which is not the same as inherited', () => {
    expect(resolveAgentModelDefault({})).toEqual(UNSET_AGENT_MODEL_DEFAULT)
    expect(resolveAgentModelDefault({}).source).not.toBe('installation')
  })

  it('an inherited value is never reported as explicit', () => {
    for (const rungs of [
      { dropdown: { api: 'x' } },
      { store: 'x' },
      { edits: { profileOverride: 'x' } },
      { installationDefault: 'x' },
    ]) {
      expect(resolveAgentModelDefault(rungs).explicit).toBe(false)
    }
  })
})

describe('resolveAgentModelDefault — the shapes each store actually holds', () => {
  it('a profile id with no provider stays a bare profile id', () => {
    expect(resolveAgentModelDefault({ agent: { model: 'some-profile' } })).toEqual({
      provider: '',
      model: 'some-profile',
      source: 'agent',
      explicit: true,
    })
  })

  it('a provider with no model does not answer, and the walk continues', () => {
    const got = resolveAgentModelDefault({
      agent: { provider: 'vendor-a' },
      installationDefault: 'from-installation',
    })
    expect(got.source).toBe('installation')
    expect(got.provider).toBe('')
  })

  it('whitespace-only values are not values', () => {
    expect(
      resolveAgentModelDefault({
        agent: { model: '   ' },
        dropdown: { api: '  ' },
        store: '',
        edits: { llmOverride: '\t' },
        installationDefault: ' from-installation ',
      }),
    ).toEqual({
      provider: '',
      model: 'from-installation',
      source: 'installation',
      explicit: false,
    })
  })

  it('only an llm: inference seat counts — a cli: seat is a different namespace', () => {
    expect(
      resolveAgentModelDefault({ edits: { seats: [{ id: 'codex', kind: 'cli' }] } }).source,
    ).toBe('unset')
    expect(
      resolveAgentModelDefault({
        edits: { seats: [{ id: 'codex', kind: 'cli' }, { id: 'p', kind: 'llm' }] },
      }).model,
    ).toBe('p')
  })

  it('profileOverride is read when there is no inference seat to read', () => {
    expect(resolveAgentModelDefault({ edits: { profileOverride: ' from-profile ' } }).model).toBe(
      'from-profile',
    )
  })

  it('llmOverride is the last of the three edit fields, not the first', () => {
    expect(
      resolveAgentModelDefault({
        edits: { profileOverride: 'from-profile', llmOverride: 'from-llm' },
      }).model,
    ).toBe('from-profile')
  })

  it('the CLI model id in the dropdown bag is never read as an api default', () => {
    expect(
      resolveAgentModelDefault({ dropdown: { model: 'cli-only' } as never }).source,
    ).toBe('unset')
  })

  it('null and undefined rungs are no rungs', () => {
    expect(
      resolveAgentModelDefault({
        agent: null,
        dropdown: null,
        store: null,
        edits: null,
        installationDefault: null,
      }),
    ).toEqual(UNSET_AGENT_MODEL_DEFAULT)
  })
})
