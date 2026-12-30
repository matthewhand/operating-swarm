/**
 * #1743 — the two boolean filter seats reach the rail, the header pill and the
 * badge, and their ids are reachable at all.
 *
 * The hyphenated spelling is the point of half of this file. `normalizeAgentRole`
 * folds `-` to `_` *before* the alias map is consulted, so `filter-in` resolves
 * through the folded key — and a role registered under a hyphenated canonical id
 * would be unreachable and silently read as `default`. These assertions pin the
 * underscore as the canonical id and the hyphen as an accepted spelling.
 */
import { describe, expect, it } from 'vitest'

import { normalizeAgentRole, roleBadgeLabel } from '../agentRoles'

describe('#1743 filter roles', () => {
  it.each([
    ['filter_in', 'filter_in'],
    ['filter-in', 'filter_in'],
    ['FILTER-IN', 'filter_in'],
    ['filterin', 'filter_in'],
    ['prompt_filter', 'filter_in'],
    ['filter_out', 'filter_out'],
    ['filter-out', 'filter_out'],
    ['FILTER-OUT', 'filter_out'],
    ['filterout', 'filter_out'],
    ['output_filter', 'filter_out'],
  ])('normalises %s to %s', (input, expected) => {
    expect(normalizeAgentRole(input)).toBe(expected)
  })

  it('labels both seats in the badge word the backend uses', () => {
    expect(roleBadgeLabel('filter_in')).toBe('Filter in')
    expect(roleBadgeLabel('filter-out')).toBe('Filter out')
  })

  it('never folds an unknown role onto a filter seat', () => {
    expect(normalizeAgentRole('filter')).toBe('default')
    expect(normalizeAgentRole('filtering')).toBe('default')
    expect(normalizeAgentRole('output')).toBe('default')
  })
})