import { describe, expect, it } from 'vitest'
import { openSlotKey } from '../responseSlots'
import { insertSubagentLifecycleRow } from '../subagentLifecycleRows'
import type { ChatMessage } from '../chatMessages'
import { finishedLine, startedWorkingLine } from '../../../lib/subagentLifecycle'

function started(): ChatMessage[] {
  return insertSubagentLifecycleRow(
    [],
    {
      type: 'subagent_lifecycle',
      phase: 'started',
      names: ['Research', 'Critique', 'Summary'],
      ids: ['r', 'c', 's'],
      text: startedWorkingLine(['Research', 'Critique', 'Summary']),
    },
    'life-start',
  )
}

describe('insertSubagentLifecycleRow', () => {
  it('groups finished names and places them before the parent follow-up slot', () => {
    const slotKey = openSlotKey(1, 1)
    const rows: ChatMessage[] = [
      ...started(),
      { key: slotKey, role: 'assistant', text: '', streaming: true, ts: 't' },
    ]
    const afterOne = insertSubagentLifecycleRow(
      rows,
      {
        type: 'subagent_lifecycle',
        phase: 'finished',
        names: ['Research'],
        ids: ['r'],
        text: finishedLine(['Research']),
      },
      'life-r',
    )
    const afterAll = insertSubagentLifecycleRow(
      afterOne,
      {
        type: 'subagent_lifecycle',
        phase: 'finished',
        names: ['Critique', 'Summary'],
        ids: ['c', 's'],
        text: finishedLine(['Critique', 'Summary']),
      },
      'life-rest',
    )
    const phases = afterAll.map((row) => row.subagentLifecycle?.phase || row.role)
    expect(phases).toEqual(['started', 'finished', 'assistant'])
    expect(afterAll[1]?.subagentLifecycle?.text).toBe(
      'Research, Critique and Summary finished',
    )
    expect(afterAll[2]?.key).toBe(slotKey)
  })
})
