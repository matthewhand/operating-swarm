import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { AvatarWork } from './AvatarWork'
import { fetchAsOwner } from '../../../lib/api/client'
vi.mock('../../../lib/api/client',()=>({fetchAsOwner:vi.fn(),readApiJson:(_p:string,r:Response)=>r.json()}))
vi.mock('../../../lib/buildIdentityGate',()=>({buildIdentityBlocksDispatch:()=>false}))
beforeEach(()=>vi.clearAllMocks())
const task={id:'paperclip:issue:fixture',title:'Accepted task',source:'paperclip',origin:'paperclip',status:'backlog',assignee:'',assignmentState:'unassigned',attention:false}
const detail={...task,runs:[],runsAvailable:true,state:'submitted',result:'',nativeTaskUrl:'https://paperclip.example.invalid/QA/issues/QA-1'}
const feed={tasks:[task],observed:'2026-12-29',scope:'Your verified submissions',canCreate:true}
function mount(){return render(<AvatarWork standalone nativeInbox="paperclip" view="tasks" remote="paperclip" agent="paperclip" conversation="" messages={[]}/>)}
it('keeps one compact accessible Refresh and primary New task across both board views',async()=>{
 vi.mocked(fetchAsOwner).mockImplementation(async(path)=>{
  if(String(path).startsWith('/v1/paperclip-inbox/'))return Response.json({bound:true,items:[],observed:'2026-12-29',native_link:'https://paperclip.example.invalid'})
  return Response.json(feed)
 })
 mount();await screen.findByText('Accepted task')
 expect(screen.getAllByRole('button',{name:'Refresh'})).toHaveLength(1)
 expect(screen.getByRole('button',{name:'Refresh'})).toHaveTextContent('')
 expect(screen.getByRole('button',{name:'New task'})).toHaveClass('work-primary')
 fireEvent.click(screen.getByRole('button',{name:'Inbox'}))
 await screen.findByText('No native items in Mine.')
 expect(screen.getAllByRole('button',{name:'Refresh'})).toHaveLength(1)
 expect(screen.getAllByRole('button',{name:'New task'})).toHaveLength(1)
 const count=vi.mocked(fetchAsOwner).mock.calls.length
 fireEvent.click(screen.getByRole('button',{name:'Refresh'}))
 await waitFor(()=>expect(vi.mocked(fetchAsOwner).mock.calls.length).toBeGreaterThan(count))
 fireEvent.click(screen.getByRole('button',{name:'New task'}))
 expect(await screen.findByLabelText('Task description')).toBeVisible()
 expect(screen.queryByRole('button',{name:'New task'})).not.toBeInTheDocument()
 expect(screen.getByRole('button',{name:'Tasks'})).toHaveAttribute('aria-pressed','true')
})
it('states the exact no-run unassigned backlog and links native task only from verified detail',async()=>{
 vi.mocked(fetchAsOwner).mockImplementation(async(path)=>Response.json(String(path).includes('ref=')?{task:detail}:feed))
 mount();fireEvent.click(await screen.findByText('Accepted task'))
 await screen.findByText('Awaiting assignment · No run or result yet')
 expect(screen.getByRole('link',{name:'Open task in Paperclip'})).toHaveAttribute('href',detail.nativeTaskUrl)
 expect(screen.queryByRole('button',{name:'Assign'})).not.toBeInTheDocument()
 expect(screen.queryByRole('button',{name:'Cancel task'})).not.toBeInTheDocument()
})
it.each([
 ['unknown assignment',{assignmentState:'unknown'}],
 ['user assignment',{assignmentState:'user',assignee:'Assigned user'}],
 ['missing run history',{runsAvailable:false}],
 ['has run',{runs:[{run_id:'run',status:'failed'}]}],
])('never claims awaiting assignment with no result when %s',async(_name,override)=>{
 vi.mocked(fetchAsOwner).mockImplementation(async(path)=>Response.json(String(path).includes('ref=')?{task:{...detail,...override}}:feed))
 mount();fireEvent.click(await screen.findByText('Accepted task'))
 await waitFor(()=>expect(screen.queryByText('Checking task…')).not.toBeInTheDocument())
 expect(screen.queryByText('Awaiting assignment · No run or result yet')).not.toBeInTheDocument()
 expect(screen.queryByRole('link',{name:'Open task in Paperclip'})).not.toBeInTheDocument()
})
