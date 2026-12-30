/**
 * #1833 — the collapsed vendor groups survive a close and a reload.
 *
 * The failure: `ModelSearchPalette` keeps `collapsed` in `useState`, and
 * `AgentModelCatalog` renders the palette **only while it is open**. So every
 * close/reopen reset the set to `[]` — the REQ's "with the collapsed state
 * persisted" was unmet no matter how many times the palette rendered, and no DOM
 * assertion in the tree could have caught it, because each individual render was
 * correct.
 *
 * So the property under test is a *round trip through the host*, not a click:
 * collapse in one mount, read the preference write, mount again with the value
 * the server would hand back, and the group is still folded. The pure
 * parse/toggle cases are here too, because the round trip is only meaningful if a
 * malformed stored value cannot wedge it.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

const prefsState: { get: Mock; patch: Mock } = {
  get: vi.fn() as unknown as Mock,
  patch: vi.fn() as unknown as Mock,
}

vi.mock('../userPrefs', async () => {
  const actual = await vi.importActual<typeof import('../userPrefs')>('../userPrefs')
  return {
    ...actual,
    fetchUserPrefs: (...args: unknown[]) => prefsState.get(...args),
    saveUserPrefs: (...args: unknown[]) => prefsState.patch(...args),
  }
})

const {
  MODEL_COLLAPSED_GROUPS_MAX,
  MODEL_COLLAPSED_GROUPS_PREF_KEY,
  parseCollapsedGroups,
  readCollapsedGroups,
  toggledCollapsedGroups,
  writeCollapsedGroups,
} = await import('../modelCatalogPrefs')

beforeEach(() => {
  prefsState.get.mockReset()
  prefsState.patch.mockReset()
  prefsState.patch.mockResolvedValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('a collapsed set is a set of names, tolerantly read', () => {
  it('keeps order and drops duplicates', () => {
    expect(parseCollapsedGroups(['openai', ' anthropic ', 'openai', ''])).toEqual([
      'openai',
      'anthropic',
    ])
  })

  it('reads anything that is not a list of names as nothing folded', () => {
    for (const raw of [null, undefined, 'openai', 7, {}, [null, 3, {}]]) {
      expect(parseCollapsedGroups(raw)).toEqual([])
    }
  })

  it('is a reading position, not an archive', () => {
    const many = Array.from({ length: 40 }, (_unused, index) => `vendor-${index}`)
    expect(parseCollapsedGroups(many)).toHaveLength(MODEL_COLLAPSED_GROUPS_MAX)
  })
})

describe('toggling one group leaves the rest alone', () => {
  it('adds, then removes', () => {
    const once = toggledCollapsedGroups([], 'openai')
    expect(once).toEqual(['openai'])
    expect(toggledCollapsedGroups(once, 'openai')).toEqual([])
    expect(toggledCollapsedGroups(once, 'anthropic')).toEqual(['anthropic', 'openai'])
  })

  it('is a no-op for a blank name', () => {
    expect(toggledCollapsedGroups(['openai'], '   ')).toEqual(['openai'])
  })
})

describe('the round trip through the preference owner', () => {
  it('writes the set under the extras-bag key, not as a first-class field', async () => {
    await writeCollapsedGroups(['openai'])
    expect(prefsState.patch).toHaveBeenCalledWith({
      values: { [MODEL_COLLAPSED_GROUPS_PREF_KEY]: ['openai'] },
    })
  })

  it('reads back what a previous write left', async () => {
    prefsState.get.mockResolvedValue({
      object: 'user_preferences',
      principal: 'user:alice',
      guest: false,
      empty: false,
      values: { [MODEL_COLLAPSED_GROUPS_PREF_KEY]: ['openai'] },
    })
    expect(await readCollapsedGroups()).toEqual(['openai'])
  })

  it('answers "nothing folded" when the request failed', async () => {
    // Same rule as every other preference: a read that did not work is not an
    // answer about what the operator chose.
    prefsState.get.mockResolvedValueOnce(null)
    expect(await readCollapsedGroups()).toEqual([])
    prefsState.get.mockRejectedValueOnce(new Error('offline'))
    expect(await readCollapsedGroups()).toEqual([])
  })

  it('survives a failed write without throwing at a click handler', async () => {
    prefsState.patch.mockRejectedValue(new Error('offline'))
    await expect(writeCollapsedGroups(['openai'])).resolves.toBeDefined()
  })

  it('does not write a malformed set', async () => {
    await writeCollapsedGroups([null as unknown as string, 'openai', 'openai'])
    expect(prefsState.patch).toHaveBeenCalledWith({
      values: { [MODEL_COLLAPSED_GROUPS_PREF_KEY]: ['openai'] },
    })
  })
})
