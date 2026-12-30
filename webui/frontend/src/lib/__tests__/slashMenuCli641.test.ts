/**
 * #641 — the composer slash popup derives CLI-seat commands from the backend
 * catalog (never a hardcoded JSX list) and greys out commands the CLI cannot
 * run non-interactively, carrying the provider's own reason.
 */
import { describe, expect, it } from 'vitest'
import {
  buildSlashCatalog,
  filterSlashItems,
  nextSelectableSlashIndex,
  type CliSlashCommandSpec,
} from '../slashMenu'

const ompSlash: CliSlashCommandSpec[] = [
  {
    name: 'compress',
    description: "Compact this omp session's context",
    available: false,
    unavailable_reason: 'omp cannot compress in non-interactive (print) mode',
  },
]

describe('#641 buildSlashCatalog with CLI commands', () => {
  it('adds CLI commands as kind "cli" items', () => {
    const items = buildSlashCatalog(undefined, ompSlash)
    const item = items.find((entry) => entry.id === 'cli-compress')
    expect(item).toBeDefined()
    expect(item?.kind).toBe('cli')
    expect(item?.command).toBe('/compress')
    expect(item?.title).toBe('Compress')
  })

  it('passes the provider reason through as the description', () => {
    const items = buildSlashCatalog(undefined, ompSlash)
    const item = items.find((entry) => entry.id === 'cli-compress')
    expect(item?.description).toBe(
      'omp cannot compress in non-interactive (print) mode',
    )
  })

  it('deduplicates against default actions by command verb', () => {
    const items = buildSlashCatalog(undefined, [
      { name: 'compact', description: 'CLI-native compaction', available: true },
    ])
    const ids = items.filter((i) => i.command === '/compact')
    expect(ids).toHaveLength(1)
    expect(ids[0].kind).toBe('cli')
  })

  it('marks unimplemented OS actions unavailable without suppressing native CLI support', () => {
    const osItems = buildSlashCatalog()
    for (const verb of ['clear', 'approval', 'history']) {
      const osAction = osItems.find((item) => item.id === verb)
      expect(osAction?.kind).toBe('action')
      expect(osAction?.unavailableReason).toMatch(/not implemented/i)

      const nativeItems = buildSlashCatalog(undefined, [
        { name: verb, description: 'Provider implementation', available: true },
      ])
      const matches = nativeItems.filter((item) => item.command === `/${verb}`)
      expect(matches).toHaveLength(1)
      expect(matches[0].kind).toBe('cli')
      expect(matches[0].unavailableReason).toBeUndefined()
    }
  })

  it('adds no CLI items when the payload is absent (API seats unchanged)', () => {
    const items = buildSlashCatalog(undefined, undefined)
    expect(items.some((i) => i.kind === 'cli')).toBe(false)
  })

  it('is stable against junk rows (missing name)', () => {
    const items = buildSlashCatalog(undefined, [
      { name: '', description: 'x', available: true },
      { name: 'compress', description: 'ok', available: true },
    ])
    expect(items.filter((i) => i.kind === 'cli')).toHaveLength(1)
  })
})

describe('#641 filterSlashItems keeps CLI items query-reachable', () => {
  const catalog = buildSlashCatalog(undefined, ompSlash)

  it('matches /compress by command and greyed state travels with the item', () => {
    const filtered = filterSlashItems(catalog, 'compress', [])
    const item = filtered.find((entry) => entry.id === 'cli-compress')
    expect(item).toBeDefined()
    expect(item?.unavailableReason).toBe(
      'omp cannot compress in non-interactive (print) mode',
    )
  })

  it('filters out unrelated CLI commands', () => {
    const filtered = filterSlashItems(catalog, 'zzzz', [])
    expect(filtered.some((i) => i.kind === 'cli')).toBe(false)
  })
})

describe('slash picker keyboard selection', () => {
  it('starts on a usable command and skips disabled Operating Swarm placeholders', () => {
    const items = filterSlashItems(buildSlashCatalog(), '', [])
    const compact = items.findIndex((item) => item.id === 'compact')
    const help = items.findIndex((item) => item.id === 'help')
    const model = items.findIndex((item) => item.id === 'model')
    const firstSkill = items.findIndex((item) => item.kind === 'skill')
    const lastSkill = items.map((item) => item.kind).lastIndexOf('skill')

    expect(items[0].id).toBe('approval')
    expect(items[0].unavailableReason).toBeTruthy()
    expect(nextSelectableSlashIndex(items, -1, 1)).toBe(compact)
    expect(nextSelectableSlashIndex(items, compact, 1)).toBe(help)
    expect(nextSelectableSlashIndex(items, help, 1)).toBe(model)
    // The catalog includes skills after OS actions. Do not mistake the end of
    // the action group for the end of the keyboard-selectable catalog.
    expect(nextSelectableSlashIndex(items, model, 1)).toBe(firstSkill)
    expect(nextSelectableSlashIndex(items, lastSkill, 1)).toBe(compact)
    expect(nextSelectableSlashIndex(items, compact, -1)).toBe(lastSkill)
  })

  it('reports no keyboard target when all matches are unavailable', () => {
    const items = filterSlashItems(buildSlashCatalog(), 'approval', [])
    expect(items).toHaveLength(1)
    expect(nextSelectableSlashIndex(items, -1, 1)).toBe(-1)
    expect(nextSelectableSlashIndex(items, 0, -1)).toBe(-1)
  })

  it('can select a CLI-native action that replaces a disabled OS entry', () => {
    const items = filterSlashItems(buildSlashCatalog(undefined, [
      { name: 'approval', available: true, description: 'Provider-native approval' },
    ]), 'approval', [])
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('cli')
    expect(nextSelectableSlashIndex(items, -1, 1)).toBe(0)
  })
})
