import { conversationRuns } from './conversationRuns'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { attention, AvatarWork } from './AvatarWork'
import type { ChatMessage } from '../chatMessages'
import { fetchAsOwner } from '../../../lib/api/client'

vi.mock('../../../lib/api/client', () => ({
  fetchAsOwner: vi.fn(),
  readApiJson: (_path: string, result: Response) => result.json(),
}))

const messages = [
  {key: 'activity', text: 'Working…', role: 'status'},
  {key: 'approval', tools: [{id: 'g', needsApproval: true, name: 'Preview'}]},
  {key: 'resolved', question: {id: 'answered', ask: 'Earlier?'}, questionAnswered: true},
  {key: 'question', question: {id: 'q', ask: 'Which colour?'}},
] as ChatMessage[]

describe('native work', () => {
  it('uses pending controls only and routes review to the exact source row', async () => {
    expect(attention(messages, 'writer', 'session').map(r => r.title)).toEqual(['Approve Preview?', 'Which colour?'])
    const open = vi.fn()
    vi.mocked(fetchAsOwner).mockResolvedValueOnce(Response.json({observed: '2026-01-01', tasks: []}))
    render(<AvatarWork agent="writer" remote="" messages={messages} conversation="session" view="inbox" openMessage={open}/>)
    fireEvent.click(screen.getByText('Which colour?'))
    fireEvent.click(screen.getByText('Review in chat'))
    expect(open).toHaveBeenCalledWith('question')
    await waitFor(() => expect(screen.queryByText('Loading work…')).not.toBeInTheDocument())
  })
})

it('coalesces lifecycle updates while retaining separate child, tool and batch executions', () => {
  const rows = conversationRuns([
    {role:'user',key:'fake',subagentLifecycle:{ids:['fake'],names:['spoof'],phase:'finished'}},
    {role:'status',key:'line',text:'Working'},
    {role:'status',key:'card',teammateTask:{title:'Synthetic',workerId:'worker',sessionId:'session',status:'Done'}},
    {role:'status',key:'start',subagentLifecycle:{ids:['one','two'],names:['Writer','Editor'],phase:'started'}},
    {role:'status',key:'finish',subagentLifecycle:{ids:['one'],names:['Writer'],phase:'finished',
      children:[{id:'one',name:'Writer',result:'Draft'}]}},
    {role:'assistant',key:'reply',tools:[{id:'a',name:'Search',status:'running'},{id:'b',name:'Read',status:'done'}],
      teamRun:{batch_id:'batch',legs:[{id:'one',label:'Writer',status:'done'}]}},
  ] as ChatMessage[], 'lead', 'active')
  expect(rows.size).toBe(5)
  expect(rows.get('child:one')).toMatchObject({origin:'active',result:'Draft',status:'completed',messageKey:'finish'})
  expect(rows.get('child:two')?.status).toBe('running')
  expect(rows.has('child:fake')).toBe(false)
})

it('requests one parent and drops unrelated results even when a server mixes sessions', async () => {
  vi.mocked(fetchAsOwner).mockResolvedValueOnce(Response.json({observed:'2026-01-01',tasks:[
    {id:'1',origin:'current',title:'Visible job'}, {id:'2',origin:'other',title:'Wrong job'}]}))
  render(<AvatarWork agent="writer" remote="" messages={[]} conversation="current" view="tasks"/>)
  await screen.findByText('Visible job')
  expect(screen.queryByText('Wrong job')).toBeNull()
  expect(fetchAsOwner).toHaveBeenCalledWith('/v1/avatar-work/?agent=writer&conversation=current&view=tasks',expect.anything())
})
