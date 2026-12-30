import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationRoleDock } from '../ConversationRoleDock'
import { AGENT_DRAG_MIME } from '../../../lib/pinnedAgents'
import { fetchAsOwner } from '../../../lib/api'

vi.mock('../../../lib/api', () => ({ fetchAsOwner: vi.fn(), readApiJson: async (_: string, r: Response) => r.json() }))
const fetcher = vi.mocked(fetchAsOwner)
const a = { id:'a', agent_id:'input-bot', direction:'input' as const }
const b = { id:'b', agent_id:'output-bot', direction:'output' as const }
const snap = (stages = [a,b], revision=1) => ({ agent:'main', conversation:'c1', revision, stages, receipts:[], cursor:0, supported:true, eligible_bot_ids:['input-bot','output-bot','third'] })
const candidates = [{id:'input-bot',label:'Input bot'},{id:'output-bot',label:'Output bot'},{id:'third',label:'Third'},{id:'forbidden',label:'Forbidden'}]
class FakeSocket {
  static instances: FakeSocket[]=[]
  sent:string[]=[]
  onopen: (()=>void)|null=null
  onmessage: ((ev:{data:string})=>void)|null=null
  onclose: ((ev:{code:number})=>void)|null=null
  onerror: (()=>void)|null=null
  closed=false
  constructor(_url:string) { FakeSocket.instances.push(this) }
  send(s:string) { this.sent.push(s) }
  close() { this.closed=true }
  emit(v:unknown) { this.onmessage?.({data:JSON.stringify(v)}) }
}
const avatar = ({agentId,active,scopedActivity}: {agentId?:string|null,active?:boolean,scopedActivity?:boolean}) => <span data-testid={'avatar-'+agentId} data-active={String(active)} data-scoped={String(scopedActivity)} />
const respond=(v:unknown,status=200)=>({status,ok:status<400,json:async()=>v} as Response)
function renderDock(eligible=true) {
 return render(<ConversationRoleDock agent="main" conversation="c1" eligible={eligible} candidates={candidates} Avatar={avatar}>
  <div data-testid="main-pill">Main</div>
 </ConversationRoleDock>)
}
beforeEach(()=>{
  vi.stubGlobal('WebSocket',FakeSocket)
  FakeSocket.instances=[]
  fetcher.mockReset()
  vi.spyOn(HTMLDialogElement.prototype,'showModal').mockImplementation(function(this:HTMLDialogElement){this.open=true})
  vi.spyOn(HTMLDialogElement.prototype,'close').mockImplementation(function(this:HTMLDialogElement){this.open=false})
})
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals()})
describe('conversation-local role pills',()=>{
 it('uses one exact subscription; only verified running stages animate, stale events do not',async()=>{
  fetcher.mockResolvedValue(respond(snap()))
  const view=renderDock()
  const input = await screen.findByRole('button',{name:/Input bot.*Input/})
  const output = screen.getByRole('button',{name:/Output bot.*Output/})
  expect(input.querySelector('[data-role-ring="assignment"]')).toHaveAttribute('data-role','filter_in')
  expect(output.querySelector('[data-role-ring="assignment"]')).toHaveAttribute('data-role','filter_out')
  expect(screen.getByTestId('main-pill').querySelector('[data-role-ring]')).toBeNull()
  expect(screen.getByTestId('avatar-input-bot')).toHaveAttribute('data-active','false')
  await waitFor(()=>expect(FakeSocket.instances).toHaveLength(1))
  const ws=FakeSocket.instances[0]
  act(()=>ws.onopen?.())
  expect(JSON.parse(ws.sent[0])).toEqual({type:'subscribe',agent:'main',conversation:'c1',stage_ids:['a','b']})
  const receipt=(stage_id:string,status:string,version:number)=>({id:'receipt-'+stage_id,stage_id,agent_id:stage_id==='a'?'input-bot':'output-bot',direction:stage_id==='a'?'input':'output',turn_id:'t',status,version,updated_at:'2026-12-29T12:00:00Z',lease_expires_at:'2099-01-01T00:00:00Z'})
  act(()=>ws.emit({type:'snapshot',...snap(),receipts:[]}))
  act(()=>ws.emit({type:'stage',seq:1,receipt:receipt('a','running',2)}))
  expect(screen.getByTestId('avatar-input-bot')).toHaveAttribute('data-active','true')
  expect(screen.getByTestId('avatar-output-bot')).toHaveAttribute('data-active','false')
  act(()=>ws.emit({type:'stage',seq:2,receipt:receipt('b','running',2)}))
  expect(screen.getByTestId('avatar-output-bot')).toHaveAttribute('data-active','true')
  act(()=>ws.emit({type:'stage',seq:1,receipt:receipt('a','queued',1)}))
  expect(screen.getByTestId('avatar-input-bot')).toHaveAttribute('data-active','true')
  act(()=>ws.emit({type:'stage',seq:3,receipt:receipt('a','completed',3)}))
  expect(screen.getByTestId('avatar-input-bot')).toHaveAttribute('data-active','false')
  view.unmount()
  expect(ws.closed).toBe(true)
 })
 it('accepts only real bot drag and accessible direction choice; unsupported route has no controls',async()=>{
  const view=renderDock(false)
  expect(fetcher).not.toHaveBeenCalled()
  view.unmount()
  fetcher.mockResolvedValueOnce(respond(snap([],0))).mockImplementation(async (_path,init)=> {
    const body=JSON.parse(String(init?.body)); return respond(snap(body.stages,1))
  })
  renderDock()
  await screen.findByRole('button',{name:'Assign conversation role bot'})
  fireEvent.drop(screen.getByTestId('main-pill'),{dataTransfer:{types:[AGENT_DRAG_MIME],getData:()=>JSON.stringify({id:'third',name:'Third'})}})
  const picker=await screen.findByRole('dialog',{name:'Assign conversation role bot'})
  expect(within(picker).queryByText('Forbidden')).toBeNull()
  fireEvent.click(within(picker).getByRole('radio',{name:'Output'}))
  fireEvent.click(within(picker).getByRole('option',{name:'Third'}))
  await waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(2))
  const patch=JSON.parse(String(fetcher.mock.calls[1][1]?.body))
  expect(patch).toMatchObject({agent:'main',conversation:'c1',revision:0,stages:[{agent_id:'third',direction:'output'}]})
 })
})
