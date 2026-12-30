/**
 * #2558 — parent-scoped Active/Done grouping and compact timestamps.
 */
import { describe, expect, it } from 'vitest'
import type { DynamicSubagent } from '../dynamicSubagents'
import {
  agentCanSpawnSubagents,
  formatSubagentElapsed,
  formatSubagentRelative,
  groupSubagentsForParent,
  isSubagentActive,
  parentHasSubagentHistory,
  shouldShowSubagentsEditorTab,
  truncateSubagentStatus,
} from '../subagentHistory'

function row(partial: Partial<DynamicSubagent> & { id: string }): DynamicSubagent {
  return {
    name: partial.name || partial.id,
    ...partial,
  }
}

describe('groupSubagentsForParent', () => {
  it('keeps only the parent\'s children and splits Active / Done', () => {
    const grouped = groupSubagentsForParent(
      [
        row({ id: 'a1', parentAgentId: 'codey', status: 'running', name: 'Web input' }),
        row({ id: 'a2', parentAgentId: 'codey', status: 'working', name: 'Web controls' }),
        row({ id: 'd1', parentAgentId: 'codey', status: 'completed', name: 'Ha client' }),
        row({ id: 'd2', parentAgentId: 'codey', status: 'failed', name: 'Ha bridge' }),
        row({ id: 'other', parentAgentId: 'stewie', status: 'running', name: 'Other' }),
      ],
      'codey',
    )
    expect(grouped.active.map((item) => item.id)).toEqual(['a1', 'a2'])
    expect(grouped.done.map((item) => item.id)).toEqual(['d1', 'd2'])
  })

  it('treats completed, done, finished, failed as Done and running as Active', () => {
    expect(isSubagentActive('running')).toBe(true)
    expect(isSubagentActive('in_progress')).toBe(true)
    expect(isSubagentActive('completed')).toBe(false)
    expect(isSubagentActive('done')).toBe(false)
    expect(isSubagentActive('failed')).toBe(false)
    expect(isSubagentActive('cancelled')).toBe(false)
  })
})

describe('Subagents editor tab visibility', () => {
  it('shows for Primary even with an empty history', () => {
    expect(agentCanSpawnSubagents('primary')).toBe(true)
    expect(agentCanSpawnSubagents('osbot')).toBe(true)
    expect(agentCanSpawnSubagents('support')).toBe(true)
    expect(agentCanSpawnSubagents('helper')).toBe(true)
    expect(agentCanSpawnSubagents('engineer')).toBe(false)
    expect(agentCanSpawnSubagents('default', 'support')).toBe(true)
    expect(shouldShowSubagentsEditorTab('primary', 'codey', [])).toBe(true)
    expect(shouldShowSubagentsEditorTab('support', 'support', [])).toBe(true)
    expect(shouldShowSubagentsEditorTab('default', 'support', [])).toBe(true)
    expect(shouldShowSubagentsEditorTab('default', 'codey', [])).toBe(false)
  })

  it('shows for a worker that already has history', () => {
    const items = [row({ id: 'a1', parentAgentId: 'codey', status: 'completed' })]
    expect(parentHasSubagentHistory('codey', items)).toBe(true)
    expect(shouldShowSubagentsEditorTab('default', 'codey', items)).toBe(true)
    expect(shouldShowSubagentsEditorTab('default', 'stewie', items)).toBe(false)
  })
})

describe('subagent timestamps', () => {
  it('formats a running elapsed clock and a done relative time', () => {
    const now = Date.parse('2026-10-23T18:30:00Z')
    expect(formatSubagentElapsed(now - (2 * 60 + 9) * 1000, now)).toBe('2m 9s')
    expect(formatSubagentRelative(now - 26 * 60 * 1000, now)).toBe('26 min ago')
    expect(formatSubagentRelative(now - 18 * 60 * 60 * 1000, now)).toBe('18 hr ago')
  })

  it('truncates a one-line status', () => {
    const long = 'clarifying ControlsGuide logic I need to use a source and avoid browsing unless uncertain'
    const clipped = truncateSubagentStatus(long, 42)
    expect(clipped.length).toBeLessThanOrEqual(43)
    expect(clipped.endsWith('…')).toBe(true)
  })
})
