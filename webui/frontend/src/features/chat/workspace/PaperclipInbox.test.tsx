import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { PaperclipInbox } from './PaperclipInbox'
import { AvatarWork } from './AvatarWork'
import { fetchAsOwner } from '../../../lib/api/client'

vi.mock('../../../lib/api/client',()=>({fetchAsOwner:vi.fn(),readApiJson:(_p:string,r:Response)=>r.json()}))
vi.mock('../../../lib/buildIdentityGate',()=>({buildIdentityBlocksDispatch:()=>false}))
const endpoint='/v1/paperclip-inbox/paperclip/'
const link='https://paperclip.example.invalid'
const issue={id:'issue:1',kind:'issue',title:'Disposable issue',status:'blocked',updated:'2026-12-29',ref:'issue-ref',native_link:link}
const approval={id:'attention:2',kind:'approval',title:'Disposable approval',status:'pending',updated:'2026-12-29',ref:'approval-ref',native_link:link}
const failed={id:'attention:3',kind:'failed_run',title:'Disposable heartbeat',status:'failed',updated:'2026-12-29',ref:'run-ref',native_link:link}
const feed={bound:true,items:[issue,approval,failed],native_link:link,observed:'2026-12-29'}
beforeEach(()=>vi.clearAllMocks())

it('unbound user gets actionable native sign-in without shared task credential or fake Inbox',async()=>{
 vi.mocked(fetchAsOwner).mockResolvedValue(Response.json({bound:false,native_link:link}))
 render(<PaperclipInbox remote="paperclip"/>)
 await screen.findByText('Connect your Paperclip account')
 expect(screen.getByRole('link',{name:'Sign in to native Paperclip'})).toHaveAttribute('href',link+'/')
 expect(screen.getByRole('button',{name:'Mine'})).toBeDisabled()
 expect(screen.queryByText('No native items in Mine.')).not.toBeInTheDocument()
 expect(fetchAsOwner).toHaveBeenCalledTimes(1)
})

it('five tabs request exact native queries and details show only supported actions',async()=>{
 vi.mocked(fetchAsOwner).mockImplementation(async(path)=>{
   if(String(path).includes('ref=run-ref'))return Response.json({bound:true,item:{...failed,ref:'reviewed-run',actions:['dismiss'],native_only_actions:['Retry']}})
   return Response.json(feed)
 })
 render(<PaperclipInbox remote="paperclip"/>)
 await screen.findByText('Disposable heartbeat')
 for(const tab of ['Recent','Unread','Blocked','All','Mine']){
   fireEvent.click(screen.getByRole('button',{name:tab}))
   await waitFor(()=>expect(fetchAsOwner).toHaveBeenCalledWith(endpoint+'?tab='+tab.toLowerCase(),expect.anything()))
   await screen.findByText('Disposable heartbeat')
 }
 fireEvent.click(screen.getByText('Disposable heartbeat'))
 await screen.findByRole('button',{name:'Dismiss'})
 expect(screen.getByText('Use native Paperclip for Retry.')).toBeInTheDocument()
 expect(screen.queryByRole('button',{name:'Retry'})).not.toBeInTheDocument()
})

it('native decision requires reviewed reference, deliberate confirmation and exact response',async()=>{
 let posted=0
 vi.mocked(fetchAsOwner).mockImplementation(async(path,init)=>{
   if(init?.method==='POST'){
     posted++
     expect(JSON.parse(String(init.body))).toEqual({ref:'reviewed-approval',action:'approve',note:'Looks good'})
     return Response.json({id:approval.id,confirmed:true,action:'approve'})
   }
   if(String(path).includes('ref='))return Response.json({bound:true,item:{...approval,ref:'reviewed-approval',actions:['approve','reject'],review:{summary:'Disposable test approval'}}})
   return Response.json({...feed,items:posted?[issue,failed]:feed.items})
 })
 render(<PaperclipInbox remote="paperclip"/>)
 fireEvent.click(await screen.findByText('Disposable approval'))
 fireEvent.click(await screen.findByRole('button',{name:/^Approve$/}))
 expect(posted).toBe(0)
 fireEvent.change(screen.getByLabelText('Decision note (optional)'),{target:{value:'Looks good'}})
 fireEvent.click(screen.getByRole('button',{name:'Confirm Approve'}))
 await screen.findByText('Paperclip confirmed Approve.')
 expect(posted).toBe(1)
 await waitFor(()=>expect(screen.queryByText('Disposable approval')).not.toBeInTheDocument())
})

it('unconfirmed mutation is not replayed or styled as success',async()=>{
 let posted=0
 vi.mocked(fetchAsOwner).mockImplementation(async(path,init)=>{
   if(init?.method==='POST'){posted++;return Response.json({detail:'Outcome unknown.'},{status:502})}
   if(String(path).includes('ref='))return Response.json({bound:true,item:{...approval,ref:'reviewed-approval',actions:['approve']}})
   return Response.json(feed)
 })
 render(<PaperclipInbox remote="paperclip"/>)
 fireEvent.click(await screen.findByText('Disposable approval'))
 fireEvent.click(await screen.findByRole('button',{name:/^Approve$/}))
 fireEvent.click(screen.getByRole('button',{name:'Confirm Approve'}))
 await screen.findByText('Outcome unknown. Refresh and review before trying again.')
 expect(posted).toBe(1)
 expect(screen.queryByText('Paperclip confirmed Approve.')).not.toBeInTheDocument()
 expect(screen.queryByRole('button',{name:'Confirm Approve'})).not.toBeInTheDocument()
})

it('existing native task board remains separate from personal Inbox requests',async()=>{
 vi.mocked(fetchAsOwner).mockImplementation(async(path)=>{
   if(String(path).startsWith(endpoint))return Response.json({bound:false,native_link:link})
   return Response.json({observed:'2026-12-29',tasks:[]})
 })
 render(<AvatarWork standalone nativeInbox="paperclip" view="tasks" remote="paperclip" agent="paperclip" conversation="" messages={[]}/>)
 await waitFor(()=>expect(fetchAsOwner).toHaveBeenCalledWith('/v1/avatar-work/?remote=paperclip',expect.anything()))
 expect(vi.mocked(fetchAsOwner).mock.calls.some(([path])=>String(path).startsWith(endpoint))).toBe(false)
 fireEvent.click(screen.getByRole('button',{name:/^Inbox$/}))
 await screen.findByText('Connect your Paperclip account')
 fireEvent.click(screen.getByRole('button',{name:/^Tasks$/}))
 await waitFor(()=>expect(screen.queryByText('Connect your Paperclip account')).not.toBeInTheDocument())
})
