import { useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { fetchAsOwner } from '../../../lib/api/client'
import { buildIdentityBlocksDispatch } from '../../../lib/buildIdentityGate'

const TABS = ['mine','recent','unread','blocked','all'] as const
type Tab = typeof TABS[number]
const LABELS:Record<Tab,string> = {mine:'Mine',recent:'Recent',unread:'Unread',blocked:'Blocked',all:'All'}
const ACTIONS:Record<string,string> = {
  mark_read:'Mark read', mark_unread:'Mark unread', archive:'Archive', unarchive:'Unarchive',
  approve:'Approve', reject:'Reject', request_revision:'Request revision', dismiss:'Dismiss', restore:'Restore',
}
const KINDS:Record<string,string> = {
  issue:'Issue',approval:'Approval',join_request:'Join request',failed_run:'Failed heartbeat',
  decision:'Decision',issue_thread_interaction:'Question or confirmation',recovery_action:'Recovery',
  productivity_review:'Review',blocker_attention:'Blocked dependency',review:'Review',
  budget_alert:'Budget alert',agent_error_alert:'Agent error',
}
type Item = {
  id:string; kind:string; title:string; status:string; updated:string; ref:string;
  native_link?:string; identifier?:string; unread?:boolean; archived?:boolean; dismissed?:boolean;
  why?:string; summary?:string; severity?:string; description?:string; result?:string;
  review?:Record<string,string>; approvalType?:string; actions?:string[]; native_only_actions?:string[]
}
type Feed = {bound:boolean;detail?:string;native_link?:string;items?:Item[];next_page?:string|null;observed?:string}
class InboxFailure extends Error {
  nativeLink:string
  constructor(message:string,link=''){super(message);this.nativeLink=link}
}
async function request<T>(path:string,body?:unknown,signal?:AbortSignal):Promise<T> {
  const response=await fetchAsOwner(path,{cache:'no-store',signal,
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})})
  const data=await response.json().catch(()=>null)
  if(!response.ok||!data) throw new InboxFailure(typeof data?.detail==='string'?data.detail:'Native Inbox unavailable. Refresh or open Paperclip.',data?.native_link)
  return data as T
}
function safeLink(value?:string) {
  if(!value) return ''
  try {const url=new URL(value);return ['https:','http:'].includes(url.protocol)&&!url.username&&!url.password?url.href:''}
  catch{return ''}
}
function NativeLink({link,children}:{link?:string;children?:React.ReactNode}) {
  const href=safeLink(link)
  return href?<a href={href} target="_blank" rel="noopener noreferrer" className="link link-primary">{children||'Open in Paperclip'}</a>:null
}
function when(s?:string) {return s&&Number.isFinite(Date.parse(s))?new Date(s).toLocaleString():'Unknown'}

export function PaperclipInbox({remote,blocked,refreshVersion,onBusyChange}:{remote:string;blocked?:string;refreshVersion?:number;onBusyChange?:(busy:boolean)=>void}) {
  const [tab,setTab]=useState<Tab>('mine')
  const [revision,refresh]=useState(0)
  const [feed,setFeed]=useState<Feed>()
  const [error,setError]=useState('')
  const [link,setLink]=useState('')
  const [selected,select]=useState<Item>()
  const [detail,setDetail]=useState<Item>()
  const [detailError,setDetailError]=useState('')
  const [action,setAction]=useState('')
  const [note,setNote]=useState('')
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState('')
  const inFlight=useRef(false)
  const listGeneration=useRef(0)
  const endpoint='/v1/paperclip-inbox/'+encodeURIComponent(remote)+'/'
  function resetDetail(){select(undefined);setDetail(undefined);setDetailError('');setAction('');setNote('')}
  function reload(){resetDetail();refresh(n=>n+1)}
  useEffect(()=>{resetDetail()},[refreshVersion])
  useEffect(()=>{onBusyChange?.(busy);return()=>onBusyChange?.(false)},[busy,onBusyChange])
  useEffect(()=>{
    const controller=new AbortController(),generation=++listGeneration.current
    setFeed(undefined);setError('')
    request<Feed>(endpoint+'?tab='+tab,undefined,controller.signal).then(data=>{
      if(controller.signal.aborted||generation!==listGeneration.current)return
      if(typeof data.bound!=='boolean'||(data.bound&&!Array.isArray(data.items)))throw Error()
      setFeed(data);setLink(data.native_link||'')
    }).catch(err=>{
      if(controller.signal.aborted||generation!==listGeneration.current)return
      setError(err instanceof Error?err.message:'Native Inbox unavailable.')
      if(err instanceof InboxFailure&&err.nativeLink)setLink(err.nativeLink)
    })
    return ()=>controller.abort()
  },[endpoint,tab,revision,refreshVersion])
  useEffect(()=>{
    setDetail(undefined);setDetailError('');setAction('');setNote('')
    if(!selected)return
    const controller=new AbortController()
    request<{bound:boolean;item:Item}>(endpoint+'?ref='+encodeURIComponent(selected.ref),undefined,controller.signal)
      .then(data=>{
        if(controller.signal.aborted)return
        if(!data.bound||data.item?.id!==selected.id)throw Error('Native item identity changed. Refresh.')
        setDetail(data.item)
      }).catch(err=>{if(!controller.signal.aborted)setDetailError(err instanceof Error?err.message:'Details unavailable.')})
    return ()=>controller.abort()
  },[endpoint,selected])
  async function more(){
    if(!feed?.next_page||inFlight.current)return
    inFlight.current=true;setBusy(true)
    const generation=listGeneration.current
    try{
      const data=await request<Feed>(endpoint+'?tab='+tab+'&page='+encodeURIComponent(feed.next_page))
      if(generation!==listGeneration.current)return
      if(!data.bound||!Array.isArray(data.items))throw Error('Native page unavailable.')
      setFeed(previous=>({...data,items:[...new Map([...(previous?.items||[]),...(data.items||[])].map(i=>[i.id,i])).values()]}))
    }catch(err){if(generation===listGeneration.current)setError(err instanceof Error?err.message:'Native page unavailable.')}
    finally{inFlight.current=false;setBusy(false)}
  }
  async function confirmAction(){
    if(!detail||!action||inFlight.current||blocked||buildIdentityBlocksDispatch()||!detail.actions?.includes(action))return
    inFlight.current=true;setBusy(true);setNotice('')
    try{
      const result=await request<{confirmed:boolean;action:string;id:string}>(endpoint,{ref:detail.ref,action,note})
      if(result.confirmed!==true||result.action!==action||result.id!==detail.id)throw Error('Native action receipt could not be verified.')
      setNotice('Paperclip confirmed '+(ACTIONS[action]||action)+'.')
      reload()
    }catch(err){
      // A lost or malformed native receipt is never replayed automatically.
      setNotice((err instanceof Error?err.message:'Outcome not confirmed.')+' Refresh and review before trying again.')
      setDetail(undefined);setAction('')
    }finally{inFlight.current=false;setBusy(false)}
  }
  const mutationBlocked=Boolean(blocked)||buildIdentityBlocksDispatch()||busy
  return <div aria-label="Native Paperclip Inbox" className="paperclip-inbox">
    <div className="flex flex-wrap gap-2 items-center mb-3">
      {TABS.map(t=><button type="button" key={t} aria-pressed={tab===t} disabled={busy||!feed?.bound}
        onClick={()=>{setTab(t);resetDetail();setNotice('')}}>{LABELS[t]}</button>)}
      {refreshVersion===undefined&&<button type="button" className="work-refresh" aria-label="Refresh" title="Refresh" disabled={busy} onClick={reload}><RefreshCw size={19} aria-hidden/></button>}
      <NativeLink link={link}/>
    </div>
    {notice&&<p role="status">{notice}</p>}
    {error&&<p role="alert">{error}</p>}
    {!feed&&!error&&<p role="status">Loading your native Paperclip Inbox…</p>}
    {feed&&!feed.bound&&<section aria-label="Personal Paperclip connection" className="space-y-2">
      <h3>Connect your Paperclip account</h3>
      <p>{feed.detail||'A personal board connection is required.'}</p>
      <p>The shared task connection is separate. Sign in to Paperclip and ask your Swarm administrator to bind your personal board key; no shared board credential is used for this Inbox.</p>
      <NativeLink link={feed.native_link}>Sign in to native Paperclip</NativeLink>
      <p>Your submitted Tasks are still available in the Tasks tab.</p>
    </section>}
    {feed?.bound&&<>
      <small>Your native Paperclip account · Checked {when(feed.observed)}</small>
      <div className="work-columns" data-detail={Boolean(selected)}>
        <div className="work-rows">
          {!feed.items?.length&&!error&&<p>No native items in {LABELS[tab]}.</p>}
          {feed.items?.map(row=><button type="button" key={row.id} aria-current={row.id===selected?.id}
            disabled={busy} onClick={()=>select(row)}>
            <strong>{row.unread?'● ':''}{row.title}</strong><small>{KINDS[row.kind]||row.kind} · {row.identifier?row.identifier+' · ':''}{row.status||'Status unavailable'}{row.dismissed?' · Dismissed':''}{row.archived?' · Archived':''}</small>
            {row.why&&<small>{row.why}</small>}
          </button>)}
          {feed.next_page&&<button disabled={busy} onClick={more}>Load more</button>}
        </div>
        {selected&&<aside aria-label="Native Inbox item details">
          <button type="button" disabled={busy} onClick={resetDetail}>Back to list</button>
          <h3>{selected.title}</h3>
          <p>{selected.status} · {KINDS[selected.kind]||selected.kind}</p>
          {selected.why&&<p>{selected.why}</p>}
          <NativeLink link={detail?.native_link||selected.native_link}>Full item in Paperclip</NativeLink>
          {!detail&&!detailError&&!notice&&<p role="status">Checking native details…</p>}
          {detailError&&<p role="alert">{detailError}</p>}
          {detail&&<>
            {detail.description&&<p className="whitespace-pre-wrap">{detail.description}</p>}
            {detail.summary&&<p>{detail.summary}</p>}
            {detail.result&&<><h4>Native result</h4><p className="whitespace-pre-wrap">{detail.result}</p></>}
            {detail.approvalType&&<small>{detail.approvalType}</small>}
            {detail.review&&Object.entries(detail.review).map(([k,v])=><p key={k}><strong>{k}: </strong>{v}</p>)}
            {detail.native_only_actions?.length? <p>Use native Paperclip for {detail.native_only_actions.join(', ')}.</p>:null}
            {blocked&&<p>{blocked}</p>}
            {!action&&<div className="flex flex-wrap gap-2">{detail.actions?.filter(a=>ACTIONS[a]).map(a=>
              <button type="button" key={a} disabled={mutationBlocked} onClick={()=>setAction(a)}>{ACTIONS[a]}</button>)}</div>}
            {action&&<div className="space-y-2" role="group" aria-label="Confirm native Inbox action">
              <p>Confirm {ACTIONS[action]} for {detail.title} in Paperclip?</p>
              {['approve','reject','request_revision'].includes(action)&&
                <label>Decision note (optional)<textarea maxLength={4000} value={note} disabled={busy}
                  onChange={e=>setNote(e.target.value)}/></label>}
              <button type="button" disabled={mutationBlocked} onClick={confirmAction}>Confirm {ACTIONS[action]}</button>
              <button type="button" disabled={busy} onClick={()=>setAction('')}>Cancel</button>
            </div>}
          </>}
        </aside>}
      </div>
    </>}
  </div>
}
