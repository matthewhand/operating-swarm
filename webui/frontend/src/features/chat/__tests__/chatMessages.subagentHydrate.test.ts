import { afterEach, describe, expect, it } from 'vitest'
import { clearDynamicSubagents, loadDynamicSubagents } from '../../../lib/dynamicSubagents'
import { hydrateThreadRowsAndRegister } from '../chatMessages'

describe('hydrateThreadRowsAndRegister', () => {
  afterEach(() => {
    clearDynamicSubagents()
    window.localStorage.clear()
  })

  it('rebuilds the Subagents run store from persisted lifecycle rows', () => {
    const rows = hydrateThreadRowsAndRegister(
      [
        { role: 'user', content: 'fan out' },
        {
          role: 'status',
          kind: 'subagent_lifecycle',
          content: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'started',
            names: ['Research', 'Critique', 'Summary'],
            ids: ['r', 'c', 's'],
            parent_id: 'support',
            children: [
              { id: 'r', name: 'Research', status: 'running', started_at: 1700000000 },
              { id: 'c', name: 'Critique', status: 'running', started_at: 1700000000 },
              { id: 's', name: 'Summary', status: 'running', started_at: 1700000000 },
            ],
          }),
        },
        {
          role: 'status',
          kind: 'subagent_lifecycle',
          content: JSON.stringify({
            type: 'subagent_lifecycle',
            phase: 'finished',
            names: ['Research', 'Critique', 'Summary'],
            ids: ['r', 'c', 's'],
            parent_id: 'support',
            children: [
              {
                id: 'r',
                name: 'Research',
                status: 'completed',
                result: 'ok',
                started_at: 1700000000,
                finished_at: 1700000012,
              },
              {
                id: 'c',
                name: 'Critique',
                status: 'completed',
                result: 'ok',
                started_at: 1700000001,
                finished_at: 1700000010,
              },
              {
                id: 's',
                name: 'Summary',
                status: 'completed',
                result: 'ok',
                started_at: 1700000002,
                finished_at: 1700000011,
              },
            ],
          }),
        },
      ],
      'other',
    )
    expect(rows.filter((row) => row.subagentLifecycle)).toHaveLength(2)
    const stored = loadDynamicSubagents()
    expect(stored).toHaveLength(3)
    expect(stored.every((item) => item.parentAgentId === 'support')).toBe(true)
    expect(stored.every((item) => item.status === 'completed')).toBe(true)
    expect(stored[0]?.startedAt).toBe(1_700_000_000_000)
    expect(stored[0]?.finishedAt).toBe(1_700_000_012_000)
  })
})
