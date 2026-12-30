import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { OpenRigQueue } from './OpenRigQueue'
import { OpenRigSetup } from './OpenRigSetup'
import * as api from './openRigApi'
import { createRemote } from '../../lib/api'

vi.mock('./openRigApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./openRigApi')>()
  return { ...actual, readTeam: vi.fn(), readSavedRequests: vi.fn(), submitRequest: vi.fn(), refreshRequest: vi.fn(), readNativeQuestions: vi.fn(), answerNativeQuestion: vi.fn(), readNativeInbox: vi.fn() }
})
vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>()
  return { ...actual, createRemote: vi.fn() }
})

const sender = 'bridge@demo'
const target = 'worker@demo'
const receipt: api.OpenRigReceipt = {
  qitem_id:'qitem-' + 'a'.repeat(48), source:sender,destination:target,state:'pending',
  accepted:true,answered:false,result:null,answered_by:null,pickup:'unclaimed',
  delivery:'failed',terminal:false,handoff:false,
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  vi.mocked(api.readTeam).mockResolvedValue({rig:'demo',seats:[
    {id:target,name:'Worker',role:'Verifier',pod:'core',logicalId:'core.worker',runtime:'terminal',
      activity:'idle',sessionStatus:'running',automatic_pickup:false,takesRequests:null},
  ],can_read:true,can_submit:true})
  vi.mocked(api.readSavedRequests).mockResolvedValue({requests:[],older:false})
  vi.mocked(api.submitRequest).mockResolvedValue(receipt)
})

describe('OpenRig native queue', () => {
  it('requires an exact seat, then renders acceptance separately from its answer and groups completion', async () => {
    render(<OpenRigQueue remote="openrig-demo" owner="u1" />)
    const select = await screen.findByLabelText('Destination seat')
    expect(select).toHaveValue('')
    fireEvent.change(select,{target:{value:target}})
    expect(within(screen.getByLabelText('Destination seat').parentElement!).getAllByText('Role: Verifier')[0]).toBeInTheDocument()
    expect(screen.getByText('Terminal seat. An accepted request must be picked up manually.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Request'),{target:{value:'Check native queue'}})
    fireEvent.click(screen.getByRole('button',{name:'Submit request'}))
    const active = screen.getByRole('region',{name:'Active requests'})
    await within(active).findByText('Accepted · Pending')
    expect(within(active).getByText('Automatic wake failed')).toBeInTheDocument()
    expect(screen.queryByLabelText('Native answer')).not.toBeInTheDocument()
    const intent = vi.mocked(api.submitRequest).mock.calls[0][1]
    expect(intent.target).toBe(target)
    expect(intent.request_id).toMatch(/^[a-f0-9-]{36}$/)
    vi.mocked(api.refreshRequest).mockResolvedValue({...receipt,state:'blocked',pickup:'parked'})
    fireEvent.click(within(active).getByRole('button',{name:/Refresh request/}))
    await within(active).findByText('Blocked')
    expect(vi.mocked(api.refreshRequest).mock.calls[0][1].request_id).toBe(intent.request_id)
    vi.mocked(api.refreshRequest).mockResolvedValue({...receipt,state:'done',terminal:true,answered:true,pickup:'terminal',closure_reason:'no-follow-on',result:'Native result',answered_by:target})
    fireEvent.click(within(active).getByRole('button',{name:/Refresh request/}))
    const finished = screen.getByRole('region',{name:'Finished requests'})
    await within(finished).findByText('Native result')
    expect(within(finished).getByText('Answered')).toBeInTheDocument()
    expect(within(active).getByText('No active requests.')).toBeInTheDocument()
    expect(screen.queryByRole('button',{name:/cancel task/i})).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox',{name:/model/i})).not.toBeInTheDocument()
  })

  it('stores unconfirmed intent before dispatch, never auto-resends, and explicitly retries the same ID after remount', async () => {
    vi.mocked(api.submitRequest).mockRejectedValueOnce(new Error('Response lost.'))
    const view = render(<OpenRigQueue remote="openrig-demo" owner="u1" />)
    fireEvent.change(await screen.findByLabelText('Destination seat'),{target:{value:target}})
    fireEvent.change(screen.getByLabelText('Request'),{target:{value:'Check recovery'}})
    fireEvent.click(screen.getByRole('button',{name:'Submit request'}))
    await screen.findByText('Response lost. The same request ID is kept for recovery; nothing is sent again automatically.')
    const intent = vi.mocked(api.submitRequest).mock.calls[0][1]
    expect(api.readRecovery('u1','openrig-demo')[0]).toEqual(intent)
    expect(api.readRecovery('u2','openrig-demo')).toEqual([])
    expect(screen.getByRole('button',{name:'Submit request'})).toBeDisabled()
    view.unmount()
    render(<OpenRigQueue remote="openrig-demo" owner="u1" />)
    await screen.findByText('Check recovery')
    await waitFor(() => expect(screen.getByRole('button',{name:'Retry same request'})).toBeEnabled())
    expect(api.submitRequest).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button',{name:'Retry same request'}))
    await screen.findByText('Accepted · Pending')
    expect(api.submitRequest).toHaveBeenCalledTimes(2)
    expect(vi.mocked(api.submitRequest).mock.calls[1][1]).toEqual(intent)
    expect(api.readRecovery('u1','openrig-demo')).toEqual([])
  })

  it('honours native read-only grant without offering submission, even when an existing saved result is visible', async () => {
    vi.mocked(api.readTeam).mockResolvedValue({rig:'demo',seats:[],can_read:true,can_submit:false})
    vi.mocked(api.readSavedRequests).mockResolvedValue({requests:[{
      request_id:'12345678-1234-4234-8234-123456789abc',target,dispatch_started:true,checked_at:'2026-12-29T06:00:00Z',
      receipt:{...receipt,state:'done',terminal:true,answered:true,answered_by:target,result:'Previous native answer'},
    }],older:false})
    render(<OpenRigQueue remote="openrig-demo" owner="u1" />)
    await screen.findByText('This grant does not offer native queue submission.')
    expect(screen.queryByRole('button',{name:'Submit request'})).not.toBeInTheDocument()
    await screen.findByText('Previous native answer')
    expect(api.submitRequest).not.toHaveBeenCalled()
  })

  it('does not query native data before the owner is known', () => {
    render(<OpenRigQueue remote="openrig-demo" owner="" />)
    expect(screen.getByText('Sign in as the assigned OpenRig operator.')).toBeInTheDocument()
    expect(api.readTeam).not.toHaveBeenCalled()
    expect(api.readSavedRequests).not.toHaveBeenCalled()
  })
})

describe('OpenRig setup', () => {
  it('shows administrator-only setup gate', () => {
    render(<OpenRigSetup canConfigure={false} onCreated={vi.fn()} onCancel={vi.fn()} />)
    expect(screen.queryByRole('button',{name:'Verify and add OpenRig'})).not.toBeInTheDocument()
    expect(screen.getByText('Ask your Swarm administrator to provision and register a scoped OpenRig grant.')).toBeInTheDocument()
  })
  it('registers exact rig and scoped server env reference without a pasted token', async () => {
    vi.mocked(createRemote).mockResolvedValue({id:'openrig-demo',kind:'openrig',title:'OpenRig demo',base_url:'https://example.test/mcp'})
    const created = vi.fn()
    render(<OpenRigSetup canConfigure onCreated={created} onCancel={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('OpenRig connection ID'),{target:{value:'openrig-demo'}})
    fireEvent.change(screen.getByLabelText('OpenRig MCP endpoint'),{target:{value:'https://example.test/mcp'}})
    fireEvent.change(screen.getByLabelText('OpenRig rig name'),{target:{value:'demo'}})
    fireEvent.change(screen.getByLabelText('OpenRig native sender seat'),{target:{value:sender}})
    expect(screen.getByText('OSWARM_OPENRIG_DEMO_TOKEN')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button',{name:'Verify and add OpenRig'}))
    await waitFor(() => expect(created).toHaveBeenCalledTimes(1))
    expect(createRemote).toHaveBeenCalledWith({kind:'openrig',id:'openrig-demo',base_url:'https://example.test/mcp',openrig_rig:'demo',openrig_sender:sender,openrig_native_inbox:false,openrig_person:''})
  })
})


it('restores the exact remembered native seat and keeps finished work above the fold', async () => {
  api.writeSeatPreference('u1','openrig-demo',target)
  vi.mocked(api.readSavedRequests).mockResolvedValue({requests:[{
    request_id:'12345678-1234-4234-8234-123456789abc',target,dispatch_started:true,checked_at:'2026-12-29T06:00:00Z',
    receipt:{...receipt,state:'done',terminal:true,answered:true,answered_by:target,result:'Previous native answer'},
  }],older:false})
  render(<OpenRigQueue remote="openrig-demo" owner="u1" />)
  await screen.findByText('Previous native answer')
  expect(screen.queryByLabelText('Request')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:'New request'}))
  expect(screen.getByLabelText('Destination seat')).toHaveValue(target)
})

it('lists an explicitly declared OpenRig native queue in rail without granting chat dispatch', async () => {
  const {isRemoteOpenEligible,isSendEligible}=await import('../../lib/remotes')
  const {parseRemote}=await import('../../lib/remotesCatalog')
  const row=parseRemote({id:'openrig-demo',kind:'openrig',title:'OpenRig',configured:true,capabilities:{
    list:false,send:false,sessions:false,agents:false,tasks:false,native_queue:true,
  }})
  expect(row).not.toBeNull()
  expect(isRemoteOpenEligible(row!)).toBe(true)
  expect(isSendEligible(row!)).toBe(false)
  expect(isRemoteOpenEligible({id:'openrig-demo'})).toBe(false)
})

it('exposes native questions only for the person capability and never answers a choice until explicit submit', async()=>{
  vi.mocked(api.readTeam).mockResolvedValue({rig:'demo',seats:[],can_read:true,can_submit:false,can_read_questions:true,can_answer_questions:true,can_native_inbox:true})
  const q:api.OpenRigQuestion={qitem_id:'qitem-color',revision:'rev-exact',from:target,kind:'ask',summary:'Choose a color',body:'Color test',detail:'',
    questions:[{id:'c',question:'Which color?',options:[{id:'b',label:'Blue'},{id:'r',label:'Red'}]}],answered:[],can_answer:true}
  vi.mocked(api.readNativeQuestions).mockResolvedValueOnce({items:[q,{...q,qitem_id:'qitem-permission',summary:'Permission gate',can_answer:false,questions:[]}],more:false})
  vi.mocked(api.readNativeQuestions).mockResolvedValueOnce({items:[],more:false})
  vi.mocked(api.answerNativeQuestion).mockResolvedValueOnce('answered')
  render(<OpenRigQueue remote="openrig-demo" owner="u1"/>)
  fireEvent.click(await screen.findByRole('button',{name:'Check questions'}))
  expect(screen.getAllByRole('button',{name:'Check questions'})).toHaveLength(1)
  fireEvent.click(await screen.findByRole('button',{name:'Blue'}))
  expect(api.answerNativeQuestion).not.toHaveBeenCalled()
  expect(screen.getByText(/Review and resolve in native OpenRig/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button',{name:'Submit my choice: Blue'}))
  await screen.findByText('Native answer confirmed.')
  expect(api.answerNativeQuestion).toHaveBeenCalledTimes(1)
  expect(vi.mocked(api.answerNativeQuestion).mock.calls[0].slice(0,3)).toEqual(['openrig-demo',q,{question_id:'c',option_id:'b'}])
  await screen.findByText('No native questions returned for this rig.')
})
