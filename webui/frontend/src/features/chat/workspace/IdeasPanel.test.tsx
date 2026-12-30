import { useState } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { IdeasPanel } from './IdeasPanel'

const http = vi.hoisted(() => ({ call: vi.fn(), rows: [] as any[] }))
vi.mock('../../../lib/api/client', () => ({
  ApiError: class extends Error { status:number; constructor(status:number,message:string){super(message);this.status=status} },
  fetchAsOwner: http.call,
  readApiJson: async (_path: string, response: Response) => {
    if (!response.ok) {const {ApiError}=await import('../../../lib/api/client');throw new ApiError(response.status,'Request failed')}
    return response.json()
  },
}))
vi.mock('../usePerAgentDraft', () => ({ useDraftPrincipal: () => 'owner-test' }))
const base = { id: 'idea-1', title: 'Checklist', task: 'Return exactly GOAL-OK', evidence: { kind: 'user' }, state: 'idea' }
function mount(onActivity = vi.fn(), initialMode: 'ideas'|'goals' = 'ideas') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Lifecycle() {
    const [mode,setMode] = useState(initialMode)
    const [selected,setSelected] = useState('')
    return <IdeasPanel agent="api_agent" conversation="thread" mode={mode} selectedGoal={selected}
      onGoal={id=>{setSelected(id);setMode('goals')}} onActivity={onActivity}/>
  }
  return render(<QueryClientProvider client={client}><Lifecycle/></QueryClientProvider>)
}
describe('Ideas is an explicit, scoped lifecycle', () => {
  beforeEach(() => {
    sessionStorage.clear()
    http.rows=[]
    http.call.mockReset()
    http.call.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return new Response(JSON.stringify({ideas:http.rows,owner:'verified-owner',principal:'owner-test'}))
      const body=JSON.parse(String(init.body))
      if (body.action === 'find') return new Response(JSON.stringify({evidence:[{kind:'job',id:'old-job',title:'Earlier work',result:'Actual receipt',finished:'2026-12-29T00:00:00Z'}]}))
      const row = { ...base, ...(body.action==='create'?{request_id:body.request_id}:{}), state: body.action==='create'?'idea':body.action==='accept'?'goal':body.action==='start'?'task_finished':'goal_achieved',
        ...(body.action==='start'||body.action==='complete'?{job:{id:'real-job',status:'completed',result:'GOAL-OK'}}:{}) }
      http.rows=[row]
      return new Response(JSON.stringify({idea:row}))
    })
  })
  it('opens read-only, accepts one goal, explicitly starts one task and reviews outcome', async () => {
    const open = vi.fn()
    mount(open)
    await screen.findByText('No ideas yet.')
    expect(http.call.mock.calls.every(([,init])=>init?.method!=='POST')).toBe(true)
    fireEvent.change(screen.getByLabelText('Idea title'),{target:{value:'Checklist'}})
    fireEvent.change(screen.getByLabelText('Task instruction'),{target:{value:'Return exactly GOAL-OK'}})
    fireEvent.click(screen.getByRole('button',{name:'Create idea'}))
    await screen.findByRole('button',{name:'Create goal'})
    expect(screen.queryByRole('button',{name:'Start task'})).toBeNull()
    fireEvent.click(screen.getByRole('button',{name:'Create goal'}))
    await screen.findByRole('button',{name:'Start task'})
    expect(screen.getByRole('heading',{name:'Goals'})).toBeVisible()
    expect(screen.queryByLabelText('Idea title')).toBeNull()
    expect(screen.getByText('Checklist').closest('li')).toHaveAttribute('data-selected-goal','true')
    expect(http.call.mock.calls.filter(([,init])=>init?.method==='POST').map(([,init])=>JSON.parse(init.body).action)).toEqual(['create','accept'])
    fireEvent.click(screen.getByRole('button',{name:'Start task'}))
    await screen.findByText('GOAL-OK')
    fireEvent.click(screen.getByRole('button',{name:'View activity'}))
    expect(open).toHaveBeenCalledWith('real-job')
    fireEvent.click(screen.getByRole('button',{name:'Mark goal achieved'}))
    await screen.findByText('Goal achieved')
    expect(screen.getByRole('heading',{name:'Goals'})).toBeVisible()
    expect(http.call.mock.calls.filter(([,init])=>init?.method==='POST').map(([,init])=>JSON.parse(init.body).action)).toEqual(['create','accept','start','complete'])
    const payloads=http.call.mock.calls.filter(([,init])=>init?.method==='POST').map(([,init])=>JSON.parse(init.body))
    expect(payloads.every(x=>x.agent==='api_agent'&&x.conversation==='thread')).toBe(true)
    expect(http.call.mock.calls.filter(([,init])=>init?.method==='POST').every(([,init])=>init.headers['X-Chat-Draft-Owner']==='verified-owner')).toBe(true)
  })
  it('loads only goals in Goals tab after reopening, never starts a second task', async () => {
    http.rows=[base,{...base,id:'old-goal',title:'Existing goal',state:'task_finished',job:{id:'persisted-job',status:'completed',result:'Saved result'}}]
    mount(vi.fn(),'goals')
    await screen.findByText('Existing goal')
    expect(screen.queryByText('Checklist')).toBeNull()
    expect(screen.queryByLabelText('Idea title')).toBeNull()
    expect(screen.queryByRole('button',{name:'Start task'})).toBeNull()
    expect(screen.getByText('Saved result')).toBeVisible()
    expect(http.call.mock.calls.every(([,init])=>init?.method!=='POST')).toBe(true)
  })
  it('reconciles a lost create receipt from durable state after reload without another send', async () => {
    const view=mount()
    await screen.findByText('No ideas yet.')
    fireEvent.change(screen.getByLabelText('Idea title'),{target:{value:'Checklist'}})
    fireEvent.change(screen.getByLabelText('Task instruction'),{target:{value:'Return exactly GOAL-OK'}})
    http.call.mockImplementationOnce(async (_url:string,init:RequestInit)=>{
      const submitted=JSON.parse(String(init.body))
      http.rows=[{...base,request_id:submitted.request_id}]
      return new Response('{}',{status:503})
    })
    fireEvent.click(screen.getByRole('button',{name:'Create idea'}))
    await screen.findByText(/Request failed/)
    view.unmount()
    mount()
    await screen.findByRole('button',{name:'Create goal'})
    await waitFor(()=>expect(screen.getByLabelText('Idea title')).toHaveValue(''))
    expect(http.call.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1)
  })
  it('finds evidence only on click and keeps a creation retry id after a lost receipt', async () => {
    mount()
    await screen.findByText('No ideas yet.')
    fireEvent.click(screen.getByRole('button',{name:'Find ideas'}))
    await screen.findByText('Actual receipt')
    fireEvent.click(screen.getByRole('button',{name:'Use evidence'}))
    fireEvent.change(screen.getByLabelText('Idea title'),{target:{value:'Checklist'}})
    fireEvent.change(screen.getByLabelText('Task instruction'),{target:{value:'Return exactly GOAL-OK'}})
    http.call.mockImplementationOnce(async()=>new Response('{}',{status:503}))
    fireEvent.click(screen.getByRole('button',{name:'Create idea'}))
    await screen.findByText(/Request failed/)
    fireEvent.click(screen.getByRole('button',{name:'Retry creation'}))
    await screen.findByRole('button',{name:'Create goal'})
    const creates=http.call.mock.calls.filter(([,init])=>init?.method==='POST'&&JSON.parse(init.body).action==='create').map(([,init])=>JSON.parse(init.body))
    expect(creates).toHaveLength(2)
    expect(creates[0].request_id).toBe(creates[1].request_id)
    expect(creates[1].source_job).toBe('old-job')
  })
it('allows editing a definitively rejected draft after reload without automatically resending',async()=>{
  const view=mount()
  await screen.findByText('No ideas yet.')
  fireEvent.change(screen.getByLabelText('Idea title'),{target:{value:'Rejected draft'}})
  fireEvent.change(screen.getByLabelText('Task instruction'),{target:{value:'Safe instruction'}})
  http.call.mockImplementationOnce(async()=>new Response('{}',{status:400}))
  fireEvent.click(screen.getByRole('button',{name:'Create idea'}))
  await screen.findByText(/Request failed/)
  expect(screen.getByLabelText('Idea title')).toBeEnabled()
  view.unmount();mount()
  await screen.findByText('No ideas yet.')
  expect(screen.getByLabelText('Idea title')).toHaveValue('Rejected draft')
  expect(screen.getByLabelText('Idea title')).toBeEnabled()
  expect(http.call.mock.calls.filter(([,init])=>init?.method==='POST').length).toBe(1)
})


  it.each([200,400])('late response %i cannot erase or overwrite a replacement draft after tab remount',async status=>{
    const first=mount()
    await screen.findByText('No ideas yet.')
    fireEvent.change(screen.getByLabelText('Idea title'),{target:{value:'Original draft'}})
    fireEvent.change(screen.getByLabelText('Task instruction'),{target:{value:'Original task'}})
    let resolve!: (response:Response)=>void
    let submitted:any
    http.call.mockImplementationOnce(async(_url:string,init:RequestInit)=>{
      submitted=JSON.parse(String(init.body))
      return new Promise<Response>(done=>{resolve=done})
    })
    fireEvent.click(screen.getByRole('button',{name:'Create idea'}))
    await waitFor(()=>expect(submitted?.request_id).toBeTruthy())
    first.unmount()
    const second=mount()
    await screen.findByText('No ideas yet.')
    expect(screen.getByLabelText('Idea title')).toBeDisabled()
    fireEvent.click(screen.getByRole('button',{name:'Discard local draft'}))
    fireEvent.change(screen.getByLabelText('Idea title'),{target:{value:'Replacement draft'}})
    fireEvent.change(screen.getByLabelText('Task instruction'),{target:{value:'Replacement task'}})
    await act(async()=>{
      resolve(status===200?new Response(JSON.stringify({idea:{...base,request_id:submitted.request_id}})):new Response('{}',{status:400}))
    })
    second.unmount()
    mount()
    await screen.findByText('No ideas yet.')
    expect(screen.getByLabelText('Idea title')).toHaveValue('Replacement draft')
    expect(screen.getByLabelText('Task instruction')).toHaveValue('Replacement task')
    expect(screen.getByLabelText('Idea title')).toBeEnabled()
    expect(http.call.mock.calls.filter(([,init])=>init?.method==='POST')).toHaveLength(1)
  })
})
