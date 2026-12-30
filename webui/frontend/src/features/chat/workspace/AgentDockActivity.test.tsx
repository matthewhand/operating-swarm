import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ChatMessage } from '../chatMessages'
import { AgentDockActivity } from './AgentDockProfile'
import { ActivityCards, type ActivityRow } from './ActivityPanel'

describe('current conversation work receipts', () => {
  it('renders a recorded start without asserting that it is still running', () => {
    const messages = [
      { key: 'prose', role: 'assistant', text: 'Fake work result' },
      { key: 'tool', role: 'assistant', text: '', tools: [{ id: 't1', name: 'Read workspace', status: 'running' }] },
    ] as ChatMessage[]
    render(<ActivityCards agent="Studio" conversation="a" messages={messages} feed={[]} />)
    expect(screen.getByText('Read workspace')).toBeVisible()
    expect(screen.getByText('Started · current state unknown')).toBeVisible()
    expect(screen.queryByText('Fake work result')).not.toBeInTheDocument()
  })

  it('does not render a fake Activity feed for an unsupported provider', () => {
    const {container}=render(<AgentDockActivity identity={{ name: 'Native CLI', activity: {conversationId:'a',messages:[]} }} />)
    expect(container).toBeEmptyDOMElement()
  })
})

it('groups verified activity, never resurrects finished work, and excludes other conversations', () => {
  const base = { source: 'Subagent', assignee: 'Worker', origin: 'a', attention: false }
  const feed: ActivityRow[] = [
    { ...base, id: 'child:running', title: 'Current worker', status: 'running', live: true, started: '2026-12-29T00:00:00Z' },
    { ...base, id: 'child:old', title: 'Old worker', status: 'running', live: false },
    { ...base, id: 'child:done', title: 'Completed worker', status: 'running', live: true },
    { ...base, id: 'job:failed', title: 'Failed job', status: 'failed', result: 'Worker stopped' },
    { ...base, origin: 'b', id: 'foreign', title: 'Foreign work', status: 'running', live: true },
  ]
  const messages = [{ key: 'finished', role: 'status', text: '', subagentLifecycle: {
    phase: 'finished', ids: ['done'], names: ['Completed worker'], children: [{ id: 'done', name: 'Completed worker', status: 'completed', result: 'Actual result' }]
  }}] as ChatMessage[]
  render(<ActivityCards agent="Studio" conversation="a" messages={messages} feed={feed} />)
  const live = screen.getByRole('region', { name: 'Current · 1' })
  const finished = screen.getByRole('region', { name: 'Earlier · 2' })
  expect(live).toHaveTextContent('Current worker')
  expect(finished).toHaveTextContent('Completed worker')
  expect(finished).toHaveTextContent('Failed job')
  expect(screen.getByRole('region', { name: 'State unknown · 1' })).toHaveTextContent('Old worker')
  expect(screen.queryByText('Foreign work')).not.toBeInTheDocument()
  expect(screen.getAllByText('Completed worker')).toHaveLength(1)
})

it('uses canonical SDK/tool receipt IDs and shows truthful status cues and real details', () => {
  const base = { origin: 'a', assignee: 'Studio', attention: false }
  const messages = [{key:'tool-ui',role:'assistant',text:'',tools:[{id:'synthetic-ui-id',name:'Same name',status:'done'}]}] as ChatMessage[]
  const feed: ActivityRow[] = [
    {...base,id:'tool:sdk-id',title:'Same name',source:'Tool receipt',status:'Output recorded',result:'Recorded tool output.'},
    {...base,id:'tool:sdk-running',title:'Current background tool',source:'Background tool',status:'running',live:true,progress:'Actual progress',started:'2026-12-29T00:00:00Z'},
    {...base,id:'child:finished',title:'Verified worker',source:'Subagent',status:'completed',result:'Actual complete result',finished:'2026-12-29T00:02:00Z'},
  ]
  render(<ActivityCards agent="Studio" conversation="a" messages={messages} feed={feed} feedAvailable observed="2026-12-29T00:03:00Z" />)
  expect(screen.getAllByText('Same name')).toHaveLength(1)
  const active=screen.getByRole('region',{name:'Current · 1'})
  expect(active).toHaveTextContent('Running in background')
  expect(active.querySelector('[data-status-icon="active"]')).not.toBeNull()
  const finished=screen.getByRole('region',{name:'Earlier · 2'})
  expect(finished.querySelector('[data-status-icon="neutral"]')).not.toBeNull()
  expect(finished.querySelector('[data-status-icon="success"]')).not.toBeNull()
  expect(within(finished).getByText('Actual complete result', {selector:'.os-activity-card-preview'})).toBeVisible()
  expect(finished.querySelector('time[datetime="2026-12-29T00:02:00Z"]')).not.toBeNull()
  const summary=within(active).getByText('Details', {selector:'summary'})
  fireEvent.click(summary)
  expect(within(active).getByText('Actual progress', {selector:'.os-activity-card-detail p'})).toBeVisible()
})

it('retains a terminal lifecycle record even without a server feed', () => {
  const event = (phase:string,status:string) => ({ key:phase,role:'status',text:'',subagentLifecycle:{
    phase, ids:['child'], names:['Worker'],children:[{id:'child',name:'Worker',status}]
  }}) as ChatMessage
  render(<ActivityCards agent="Studio" conversation="a"
    messages={[event('finished','completed'),event('started','running')]} feed={[]} />)
  expect(screen.getByRole('region',{name:'Earlier · 1'})).toHaveTextContent('Worker')
  expect(screen.getByRole('region',{name:'Current · 0'})).toBeVisible()
  expect(screen.queryByRole('region',{name:'State unknown · 1'})).toBeNull()
})

it('retains only newer terminal transcript fallback when the canonical feed is stale', () => {
  const base={origin:'a',assignee:'Studio',attention:false,source:'Tool receipt'}
  const tool=(id:string,name:string,ts:string,status:string)=>({key:id,role:'assistant',text:'',ts,tools:[{id,name,status}]}) as ChatMessage
  render(<ActivityCards agent="Studio" conversation="a" feedAvailable feedStale observed="2026-12-29T00:02:00Z"
    feed={[{...base,id:'tool:canonical',title:'Earlier tool',status:'Output recorded'},{...base,id:'tool:still',title:'Unverified job',status:'running',live:true}]}
    messages={[tool('old-ui','Earlier tool','2026-12-29T00:01:00Z','done'),tool('new-ui','New result','2026-12-29T00:03:00Z','done'),tool('new-start','New start','2026-12-29T00:04:00Z','running')]} />)
  expect(screen.getAllByText('Earlier tool')).toHaveLength(1)
  expect(screen.getByRole('region',{name:'Earlier · 2'})).toHaveTextContent('New result')
  expect(screen.getByRole('region',{name:'Current · 0'})).toBeVisible()
  expect(screen.getByRole('region',{name:'State unknown · 1'})).toHaveTextContent('Unverified job')
  expect(screen.queryByText('New start')).toBeNull()
})

it('uses a neutral human label for nameless historical workers', () => {
  const messages=[{key:'worker',role:'status',text:'',streaming:false,subagentLifecycle:{type:'subagent_lifecycle',text:'',phase:'started',ids:['secret-worker-id'],names:[]}}] as ChatMessage[]
  render(<ActivityCards agent="Studio" conversation="a" messages={messages} feed={[]} />)
  expect(screen.getByText('Temporary worker',{selector:'strong'})).toBeVisible()
  expect(screen.queryByText('secret-worker-id')).not.toBeInTheDocument()
})

it('links a goal to the exact Activity job receipt, not a matching title or foreign conversation',()=>{
  const common={title:'Checklist',source:'Goal task',assignee:'Worker',attention:false,status:'completed'}
  const feed:ActivityRow[]=[{...common,id:'goal-job',origin:'thread'},{...common,id:'other-job',origin:'thread'},
    {...common,id:'foreign-job',origin:'other'}]
  const {rerender}=render(<ActivityCards agent="Studio" conversation="thread" messages={[]} feed={feed} feedAvailable selectedJob="goal-job"/>)
  expect(screen.getAllByText('Checklist')).toHaveLength(2)
  expect(screen.getAllByText('Checklist').map(el=>el.closest('li')?.getAttribute('data-selected-job')).filter(Boolean)).toEqual(['true'])
  rerender(<ActivityCards agent="Studio" conversation="thread" messages={[]} feed={feed} feedAvailable selectedJob="foreign-job"/>)
  expect(screen.getAllByText('Checklist').every(el=>!el.closest('li')?.hasAttribute('data-selected-job'))).toBe(true)
  expect(screen.getByRole('status')).toHaveTextContent('Linked task receipt is not in the verified activity list')
})

it('opens an exact peer context, keeps Stop separate, and lists real upcoming rows',()=>{
  const open=vi.fn(), stop=vi.fn(), routine=vi.fn()
  const target={agent:'hidden-worker',conversation:'owned-worker-thread',title:'Task context',kind:'worker' as const}
  const parent={agent:'Studio',conversation:'other-owned-thread',title:'Parent context',kind:'conversation' as const}
  const base={origin:parent.conversation,parent:'Studio',assignee:'Worker',attention:false,source:'Existing agent',parentContext:parent}
  const feed: ActivityRow[]=[
    {...base,id:'peer',title:'Current peer',status:'running',live:true,cancel:true,target,progress:'Worker acknowledged'},
    {...base,id:'unknown-worker',title:'Temporary worker without history',source:'Subagent',status:'completed',target:null},
    {...base,id:'wrong',parent:'another-agent',title:'Unrelated',status:'completed',target},
  ]
  render(<ActivityCards agent="Studio" conversation="current" messages={[]} feed={feed} feedAvailable agentScope
    openContext={open} onCancel={stop} openRoutine={routine}
    upcoming={[{id:'schedule',name:'Review scheduled',next_run:'2026-12-30T00:00:00Z',target:parent,overdue:true}]}
    schedulerRunning />)
  const current=screen.getByRole('region',{name:'Current · 1'})
  expect(current).toHaveTextContent('Worker acknowledged')
  fireEvent.click(within(current).getByRole('button',{name:/Open Current peer/}))
  expect(open).toHaveBeenCalledWith(target,undefined)
  fireEvent.click(within(current).getByRole('button',{name:'Request stop'}))
  expect(stop).toHaveBeenCalledWith('peer')
  expect(open).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/Overdue/)).toBeVisible()
  fireEvent.click(screen.getByRole('button',{name:/Review scheduled/}))
  expect(routine).toHaveBeenCalledWith(parent)
  expect(screen.getByRole('button',{name:/Open Temporary worker without history/})).toBeDisabled()
  expect(screen.queryByText('Unrelated')).toBeNull()
})
