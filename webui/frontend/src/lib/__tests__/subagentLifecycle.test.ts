import { describe, expect, it } from 'vitest'
import {
  collapseToolCalls,
  finishedLine,
  joinEnglish,
  mergeFinishedLifecycle,
  parseSubagentLifecycle,
  registrationsForLifecycle,
  startedWorkingLine,
} from '../subagentLifecycle'

describe('subagent lifecycle wording (#2559)', () => {
  it('groups two and three names the way the harness line reads', () => {
    expect(joinEnglish(['Research'])).toBe('Research')
    expect(joinEnglish(['Research', 'Critique'])).toBe('Research and Critique')
    expect(joinEnglish(['Research', 'Critique', 'Summary'])).toBe(
      'Research, Critique and Summary',
    )
    expect(startedWorkingLine(['Research', 'Critique', 'Summary'])).toBe(
      'Research, Critique and Summary started working',
    )
    expect(finishedLine(['Research'])).toBe('Research finished')
    expect(finishedLine(['Summary'], true)).toBe('Summary failed')
    expect(finishedLine(['Research'], false, true)).toBe('Research cancelled')
  })

  it('collapses consecutive tool calls into one summary line', () => {
    expect(collapseToolCalls(['write_file', 'run_command'])).toBe(
      'Edited a file, ran commands',
    )
  })

  it('merges consecutive finished names into one harness line', () => {
    const first = parseSubagentLifecycle({
      type: 'subagent_lifecycle',
      phase: 'finished',
      names: ['Research'],
      ids: ['r'],
    })
    const second = parseSubagentLifecycle({
      type: 'subagent_lifecycle',
      phase: 'finished',
      names: ['Critique', 'Summary'],
      ids: ['c', 's'],
    })
    expect(first && second && mergeFinishedLifecycle(first, second)?.text).toBe(
      'Research, Critique and Summary finished',
    )
    expect(
      mergeFinishedLifecycle(first!, {
        type: 'subagent_lifecycle',
        phase: 'started',
        names: ['Research'],
        ids: ['r'],
        text: 'Research started working',
      }),
    ).toBeNull()
  })

  it('parses a harness lifecycle event and never treats missing phase as one', () => {
    const parsed = parseSubagentLifecycle({
      type: 'subagent_lifecycle',
      phase: 'started',
      names: ['Research', 'Critique', 'Summary'],
      ids: ['sub-web-input', 'sub-web-controls', 'sub-grid'],
    })
    expect(parsed?.text).toBe('Research, Critique and Summary started working')
    expect(parseSubagentLifecycle({ type: 'subagent_lifecycle', names: ['A'] })).toBeNull()
  })

  it('keeps a child result off the harness sentence', () => {
    const parsed = parseSubagentLifecycle({
      type: 'subagent_lifecycle',
      phase: 'finished',
      names: ['Research'],
      ids: ['sub-research'],
      text: 'Research finished',
      parent_id: 'codey',
      children: [
        {
          id: 'sub-research',
          name: 'Research',
          prompt: 'Look up the API',
          result: 'Research completed.',
          status: 'completed',
          events: [{ kind: 'tool', name: 'write_file', output: 'notes' }],
        },
      ],
    })
    expect(parsed?.text).toBe('Research finished')
    const [row] = registrationsForLifecycle(parsed!, 1_700_000_000_000, 'other')
    expect(row.prompt).toBe('Look up the API')
    expect(row.result).toBe('Research completed.')
    expect(row.summary).toBe('Research completed.')
    expect(row.summary).not.toBe('Research finished')
    expect(row.parentAgentId).toBe('codey')
    expect(row.events?.[0]?.name).toBe('write_file')
    expect(row.finishedAt).toBe(1_700_000_000_000)
    expect(row.startedAt).toBeUndefined()
  })

  it('converts per-child epoch seconds into millisecond run timestamps', () => {
    const parsed = parseSubagentLifecycle({
      type: 'subagent_lifecycle',
      phase: 'finished',
      names: ['Research'],
      ids: ['sub-research'],
      children: [
        {
          id: 'sub-research',
          name: 'Research',
          status: 'completed',
          started_at: 1_700_000_000,
          finished_at: 1_700_000_012.5,
        },
      ],
    })
    const [row] = registrationsForLifecycle(parsed!, 9_999, 'codey')
    expect(row.startedAt).toBe(1_700_000_000_000)
    expect(row.finishedAt).toBe(1_700_000_012_500)
  })

  it('parses a cancelled stop without painting the child completed', () => {
    const parsed = parseSubagentLifecycle({
      type: 'subagent_lifecycle',
      phase: 'cancelled',
      names: ['Research'],
      ids: ['sub-research'],
      parent_id: 'support',
      children: [{ id: 'sub-research', name: 'Research', status: 'cancelled' }],
    })
    expect(parsed?.text).toBe('Research cancelled')
    const [row] = registrationsForLifecycle(parsed!, 1_700_000_000_000, 'other')
    expect(row.status).toBe('cancelled')
    expect(row.parentAgentId).toBe('support')
  })
})
