import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { parseTeamRosters } from '../../../lib/teamRosters'
import * as api from '../../../lib/api'
import { ChiefAssignments } from './ChiefAssignments'

const [team] = parseTeamRosters([{
  id: 'demo', name: 'Demo', chief_of_staff_id: 'lead',
  members: ['lead', 'alice', 'bob', 'cyd', 'absent'].map(id => ({ id, name: id })),
}])
const row = (worker: string, state: string) =>
  ({ id: worker, worker, state, at: 2000, title: 'Review', reason: state === 'blocked' ? 'Waiting for notes' : '' })
const props = { team, chief: 'lead', conversation: 'team-demo', onDraft: vi.fn() }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  props.onDraft.mockClear()
})

it('shows assigned workers only, removes completed work and drafts without sending', async () => {
  const request = vi.spyOn(api, 'apiGet').mockResolvedValueOnce({
    assignments: [row('lead', 'working'), row('alice', 'working'), row('bob', 'blocked'),
      row('cyd', 'unknown'), row('other', 'working')],
  }).mockResolvedValue({ assignments: [] })
  const post = vi.spyOn(api, 'apiPost')
  render(<ChiefAssignments {...props} />)
  const bob = await screen.findByRole('button', { name: /bob.*blocked/i })
  expect(screen.getByRole('button', { name: /alice.*working/i })).toBeVisible()
  expect(screen.getByRole('button', { name: /cyd.*unknown/i })).toBeVisible()
  expect(screen.queryByText('lead')).toBeNull()
  expect(screen.queryByText('absent')).toBeNull()
  expect(screen.queryByText('other')).toBeNull()
  expect(request.mock.calls[0][1]).toMatchObject({ credential: 'session', cache: 'no-store' })
  fireEvent.focus(bob)
  expect(screen.getByText('Waiting for notes')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Ask about this agent' }))
  expect(props.onDraft).toHaveBeenCalledWith(expect.stringContaining('bob'))
  expect(post).not.toHaveBeenCalled()
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(screen.queryByText('bob')).toBeNull()
})

it('never paints a late response under a different Chief', async () => {
  let finish!: (value: unknown) => void
  const first = new Promise(resolve => { finish = resolve })
  vi.spyOn(api, 'apiGet').mockReturnValueOnce(first).mockResolvedValue({ assignments: [] })
  const view = render(<ChiefAssignments {...props} />)
  view.rerender(<ChiefAssignments {...props} chief="absent" />)
  await act(async () => { finish({ assignments: [row('bob', 'blocked')] }) })
  expect(screen.queryByText('bob')).toBeNull()
})

it('gives blockers priority and lets keyboard activation reach Ask without losing the focused worker', async () => {
  vi.spyOn(api, 'apiGet').mockResolvedValue({
    assignments: [{ ...row('bob', 'working'), id: 'other-id' }, row('bob', 'blocked'), row('cyd', 'idle')],
  })
  render(<ChiefAssignments {...props} />)
  const bob = await screen.findByRole('button', { name: /bob.*blocked/i })
  fireEvent.focus(bob)
  fireEvent.keyDown(bob, { key: 'Enter' })
  expect(screen.getByRole('button', { name: 'Ask about this agent' })).toHaveFocus()
})
