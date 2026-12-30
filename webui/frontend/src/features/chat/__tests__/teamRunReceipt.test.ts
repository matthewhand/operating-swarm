import { expect, it } from 'vitest'
import { parseThreadMessage } from '../../../lib/agentChat'
import { parseTeamRun } from '../../../lib/teamRunReceipt'
import { chatMessageFromThreadRow } from '../chatMessages'

const worker = { id: 'reader', label: 'Reader', status: 'done' }
const run = { roster_id: 'pair', batch_id: 'one', legs: [worker, { id: 'writer', label: 'Writer', status: 'error' }] }

it('restores a completed team run in roster order only on its assistant answer', () => {
  const row = { role: 'assistant', content: 'summary', team_run: run }
  const parsed = parseThreadMessage(row)!
  expect(parsed.team_run).toEqual(run)
  expect(chatMessageFromThreadRow(parsed, 0).teamRun).toEqual(run)
  expect(parseThreadMessage({ ...row, role: 'user' })?.team_run).toBeUndefined()
  expect(chatMessageFromThreadRow({ ...parsed, role: 'user' }, 1).teamRun).toBeUndefined()
})

it('drops an entire partial, live, duplicated or malformed worker list', () => {
  for (const legs of [[], [null], [worker, worker], [{ ...worker, id: '' }], [{ ...worker, status: 'running' }]]) {
    expect(parseTeamRun({ ...run, legs })).toBeUndefined()
  }
})
