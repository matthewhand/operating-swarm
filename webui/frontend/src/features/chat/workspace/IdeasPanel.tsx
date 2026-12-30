import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Lightbulb, CheckCircle2 } from 'lucide-react'
import { ApiError, fetchAsOwner, readApiJson } from '../../../lib/api/client'
import { newReceiptUuid } from '../../../lib/nativeSendId'
import { useDraftPrincipal } from '../usePerAgentDraft'

type Evidence = { kind: 'user' | 'job' | 'unavailable'; id?: string; title?: string; result?: string; finished?: string }
type Idea = {
  id: string; request_id?: string; title: string; task: string; evidence: Evidence; state: string
  job?: { id: string; status: string; result?: string; error?: string } | null
}
type IdeasReceipt = {ideas:Idea[]; owner:string; principal:string; active_count?:number; next_cursor?:string|null; selected_missing?:boolean}
type Props = { agent: string; conversation: string; mode: 'ideas' | 'goals'; selectedGoal?: string; onGoal: (id:string) => void; onActivity: (jobId:string) => void }
type DraftToken={id:string|null;revision:string}
type PendingDraft=DraftToken & { title:string; task:string; source?:Evidence|null }
function readPending(key:string):PendingDraft|null {
  try {
    const data=JSON.parse(sessionStorage.getItem(key)??'null')
    if (!data || (typeof data.id!=='string'&&data.id!==null) || typeof data.title!=='string' || typeof data.task!=='string') return null
    return {...data,revision:typeof data.revision==='string'?data.revision:'legacy:'+JSON.stringify([data.id,data.title,data.task,data.source])}
  } catch { return null }
}
function savePending(key:string, draft?:PendingDraft) {
  try { if(draft) sessionStorage.setItem(key,JSON.stringify(draft)); else sessionStorage.removeItem(key) } catch { /* retry remains valid in this tab */ }
}
const sameDraft=(left:DraftToken|null, right:DraftToken|null)=>Boolean(left&&right&&left.id===right.id&&left.revision===right.revision)
const active = (state: string) => state === 'task_queued' || state === 'task_running'
function stateLabel(state: string) {
  if (state === 'task_finished') return 'Task finished · review result'
  if (state === 'goal_achieved') return 'Goal achieved'
  if (state === 'goal') return 'Goal created · task not started'
  if (state === 'idea') return 'Idea'
  return state.replaceAll('_',' ').replace(/^./, c=>c.toUpperCase())
}
export function IdeasPanel(props: Props) {
  const principal=useDraftPrincipal()
  return <ScopedIdeas key={JSON.stringify([principal,props.agent,props.conversation,props.mode])} {...props} principal={principal}/>
}
function ScopedIdeas({ agent, conversation, mode, selectedGoal, onGoal, onActivity, principal }: Props & { principal: string }) {
  const client=useQueryClient()
  const path='/v1/ideas/'
  const [pageStack,setPageStack]=useState<Array<string|null>>([null])
  const cursor=pageStack[pageStack.length-1]
  const queryKey=['agent-ideas',principal,agent,conversation,mode,cursor,selectedGoal]
  const storageKey='os-idea-pending:'+JSON.stringify([principal,agent,conversation])
  const [initial] = useState(()=>principal ? readPending(storageKey) : null)
  const [title,setTitle]=useState(initial?.title??'')
  const [task,setTask]=useState(initial?.task??'')
  const [source,setSource]=useState<Evidence|null>(initial?.source??null)
  const [found,setFound]=useState<Evidence[]|null>(null)
  const [notice,setNotice]=useState('')
  const [busy,setBusy]=useState(false)
  const pending=useRef<string|null>(initial?.id??null)
  const revision=useRef<string|null>(initial?.revision??null)
  const inFlight=useRef(false)
  const mounted=useRef(false)
  const currentToken=():DraftToken|null=>revision.current?{id:pending.current,revision:revision.current}:null
  function storeDraft(id:string|null,titleValue=title,taskValue=task,sourceValue=source):DraftToken {
    const token={id,revision:newReceiptUuid()}
    revision.current=token.revision
    pending.current=id
    if(principal) {
      if(!id&&!titleValue&&!taskValue&&!sourceValue) savePending(storageKey)
      else savePending(storageKey,{...token,title:titleValue,task:taskValue,source:sourceValue?.id?{kind:'job',id:sourceValue.id,title:sourceValue.title}:null})
    }
    return token
  }
  function clearDraft(expected=currentToken()) {
    // A response may outlive its Ideas tab. Only remove the precise local
    // draft revision that submitted/reconciled it, never a later replacement.
    if(sameDraft(readPending(storageKey),expected)) savePending(storageKey)
    if(sameDraft(currentToken(),expected)||!expected) {
      pending.current=null;revision.current=null
      if(mounted.current){setTitle('');setTask('');setSource(null)}
    }
  }
  function rejectDraft(submitted:DraftToken) {
    // The server definitely rejected this request. Preserve editable text,
    // but do not resurrect discarded input or overwrite a newer revision.
    const saved=readPending(storageKey)
    const ownsLocal=sameDraft(currentToken(),submitted)
    if(sameDraft(saved,submitted)&&saved) {
      const next={...saved,id:null,revision:newReceiptUuid()}
      savePending(storageKey,next)
      if(ownsLocal){pending.current=null;revision.current=next.revision}
    } else if(ownsLocal) {
      pending.current=null;revision.current=null
    }
  }
  const selectedRef=useRef<HTMLLIElement>(null)
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
  const query=useQuery({
    queryKey,
    queryFn: async ({signal})=>{
      const url=path+'?'+new URLSearchParams({agent,conversation,view:mode,
        ...(cursor?{cursor}:{}),...(mode==='goals'&&selectedGoal?{selected:selectedGoal}:{}),
        ...(pending.current?{request_id:pending.current}:{})})
      const data=await readApiJson<IdeasReceipt>(url,await fetchAsOwner(url,{signal,cache:'no-store'}))
      if(data.principal!==principal||!data.owner) throw new Error('The account changed. Refresh ideas.')
      return data
    },
    retry:false, enabled:Boolean(principal),
    refetchInterval: q => (q.state.data?.active_count || q.state.data?.ideas.some(row=>active(row.state))) ? 2500 : false,
  })
  const hasSelected=Boolean(selectedGoal&&query.data?.ideas.some(row=>row.id===selectedGoal))
  useEffect(()=>{
    if(mode==='goals'&&hasSelected) selectedRef.current?.scrollIntoView?.({block:'nearest'})
  },[mode,selectedGoal,hasSelected])
  useEffect(()=>{
    if (pending.current && query.isSuccess && query.data?.ideas.some(row=>row.request_id===pending.current)) {
      clearDraft()
    }
  },[query.data,query.isSuccess,storageKey])
  async function post<T>(intent: Record<string,unknown>) {
    if (!query.data?.owner || query.data.principal!==principal) throw new Error('Refresh ideas to verify the account.')
    return readApiJson<T>(path,await fetchAsOwner(path,{method:'POST',headers:{'Content-Type':'application/json','X-Chat-Draft-Owner':query.data.owner},
      body:JSON.stringify({...intent,agent,conversation})}))
  }
  async function run(fn:()=>Promise<void>) {
    if (inFlight.current) return
    inFlight.current=true; setBusy(true); setNotice('')
    try { await fn() }
    catch(err) { setNotice(err instanceof Error ? err.message : 'Request failed. Refresh before trying again.') }
    finally { inFlight.current=false; setBusy(false) }
  }
  const create=()=>run(async()=>{
    const submitted=storeDraft(pending.current??newReceiptUuid())
    try {
      const result=await post<{idea:Idea}>({action:'create',request_id:submitted.id,title:title.trim(),task:task.trim(),...(source?.id?{source_job:source.id}:{})})
      client.setQueryData<IdeasReceipt>(queryKey, old=>old?{...old,ideas:[result.idea,...old.ideas.filter(i=>i.id!==result.idea.id)]}:old)
      clearDraft(submitted)
    } catch(error) {
      // Known API refusals are not ambiguous transport errors. Keep editable
      // input, discard the rejected request identity, and never auto-resend.
      if(error instanceof ApiError && [400,401,403,404,405,409,413,415,422,429].includes(error.status)) {
        rejectDraft(submitted)
      }
      throw error
    }
  })
  const mutate=(row:Idea, action:'accept'|'start'|'complete')=>run(async()=>{
    const res=await post<{idea:Idea}>({action,id:row.id})
    client.setQueryData<IdeasReceipt>(queryKey,old=>old?{...old,ideas:old.ideas.map(i=>i.id===row.id?res.idea:i)}:old)
    if (action==='accept' && mounted.current && res.idea.id===row.id && res.idea.state!=='idea') onGoal(row.id)
    if (action==='start') void client.invalidateQueries({queryKey:['profile-activity',principal,agent,conversation]})
  })
  const blocked = busy || query.isPending || query.isError
  const isIdeas = mode==='ideas'
  const rows = query.data?.ideas.filter(row=>isIdeas ? row.state==='idea' : row.state!=='idea') ?? []
  return <div className="os-activity-groups" aria-label={isIdeas ? 'Ideas' : 'Goals'}>
    {isIdeas && <section className="space-y-2">
      <h3><Lightbulb size={16} aria-hidden/> Ideas</h3>
      <p className="text-xs opacity-70">Capture an idea or find evidence from finished work. Nothing runs until you start a task.</p>
      <button type="button" className="btn btn-sm btn-outline" disabled={blocked} onClick={()=>void run(async()=>{
        const res=await post<{evidence:Evidence[]}>({action:'find'});setFound(res.evidence)
      })}>Find ideas</button>
      {found!==null && (found.length ? <ul>{found.map(item=><li className="os-activity-card" key={item.id}>
        <strong>{item.title}</strong><p className="text-xs whitespace-pre-wrap">{item.result}</p>
        <small>Evidence · finished task {item.finished ? new Date(item.finished).toLocaleString():''}</small>
        <button className="btn btn-xs btn-outline" disabled={blocked||Boolean(pending.current)} type="button" onClick={()=>{setSource(item);const value='Follow up: '+(item.title??'Completed work').slice(0,145);setTitle(value);storeDraft(null,value,task,item)}}>Use evidence</button>
      </li>)}</ul>:<p className="text-xs opacity-70">No finished work available as evidence.</p>)}
      <div className="os-activity-card">
        {source && <small>Evidence: {source.title} <button type="button" disabled={busy||Boolean(pending.current)} className="btn btn-xs btn-ghost" onClick={()=>{setSource(null);storeDraft(null,title,task,null)}}>Remove</button></small>}
        <label className="text-xs">Idea title<input aria-label="Idea title" className="input input-bordered input-sm w-full" maxLength={160} value={title} disabled={busy||Boolean(pending.current)} onChange={e=>{setTitle(e.target.value);storeDraft(null,e.target.value,task)}}/></label>
        <label className="text-xs">Task instruction<textarea aria-label="Task instruction" className="textarea textarea-bordered w-full" rows={3} maxLength={8000} value={task} disabled={busy||Boolean(pending.current)} onChange={e=>{setTask(e.target.value);storeDraft(null,title,e.target.value)}}/></label>
        <button type="button" className="btn btn-sm btn-primary" disabled={blocked||!title.trim()||!task.trim()} onClick={()=>void create()}>{pending.current?'Retry creation':'Create idea'}</button>
        {pending.current && <div className="space-y-1"><small>Delivery unverified. Retry uses the same request; refresh checks whether it was saved.</small>
          <button type="button" className="btn btn-xs btn-ghost" disabled={busy} onClick={()=>void query.refetch()}>Refresh ideas</button>
        </div>}
        {(title||task||source)&&<button type="button" className="btn btn-xs btn-ghost" disabled={busy}
          onClick={()=>{if(pending.current){setNotice('Local draft discarded. A previously saved idea remains on the server. Refresh to check.')}clearDraft()}}>Discard local draft</button>}
      </div>
    </section>}
    {query.isPending && <p role="status">Loading {isIdeas?'ideas':'goals'}…</p>}
    {query.isError && <p role="status">Current {isIdeas?'ideas':'goals'} could not be verified. <button type="button" className="btn btn-xs btn-ghost" onClick={()=>void query.refetch()}>Retry</button></p>}
    {notice && <p role="alert" className="text-sm text-error">{notice}</p>}
    {query.data?.selected_missing && <p role="status">The selected goal is not available in this conversation. Refresh goals to check. <button type="button" className="btn btn-xs btn-ghost" onClick={()=>void query.refetch()}>Refresh goals</button></p>}
    <section>
      <h3>{isIdeas?'Saved ideas':'Goals'}</h3>
      {!query.isPending && !rows.length && <p className="text-xs opacity-70">{isIdeas?'No ideas yet.':'No goals yet. Create one from Ideas.'}</p>}
      <ul>{rows.map(row=><li className="os-activity-card" key={row.id}
        ref={!isIdeas && row.id===selectedGoal ? selectedRef : undefined}
        data-selected-goal={!isIdeas && row.id===selectedGoal || undefined}>
        <div className="os-activity-card-heading">{row.state==='goal_achieved'&&<CheckCircle2 size={18} className="text-success" aria-hidden/>}<strong>{row.title}</strong></div>
        <small>{query.isError && active(row.state) ? 'Task status unverified' : stateLabel(row.state)}</small>
        <small>{row.evidence.kind==='user'?'Your idea':row.evidence.kind==='job'?'Evidence · finished task':'Evidence unavailable'}</small>
        {row.evidence.result && <details><summary className="text-xs">Evidence: {row.evidence.title}</summary><p className="text-xs whitespace-pre-wrap">{row.evidence.result}</p></details>}
        <p className="text-xs whitespace-pre-wrap">{row.task}</p>
        {row.job?.result&&<p className="text-xs whitespace-pre-wrap">{row.job.result}</p>}
        {row.job?.error&&<p className="text-xs text-error">{row.job.error}</p>}
        {row.state==='idea'&&<button type="button" className="btn btn-sm btn-outline" disabled={blocked} onClick={()=>void mutate(row,'accept')}>Create goal</button>}
        {row.state==='goal'&&<button type="button" className="btn btn-sm btn-primary" disabled={blocked} onClick={()=>void mutate(row,'start')}>Start task</button>}
        {row.job&&<button type="button" className="btn btn-xs btn-ghost" onClick={()=>onActivity(row.job!.id)}>View activity</button>}
        {row.state==='task_finished'&&<button type="button" className="btn btn-sm btn-outline" disabled={blocked} onClick={()=>void mutate(row,'complete')}>Mark goal achieved</button>}
      </li>)}</ul>
      {(pageStack.length>1||query.data?.next_cursor)&&<div className="flex gap-2">
        <button type="button" className="btn btn-xs btn-ghost" disabled={busy||pageStack.length<2} onClick={()=>setPageStack(prev=>prev.slice(0,-1))}>Previous</button>
        <button type="button" className="btn btn-xs btn-ghost" disabled={blocked||!query.data?.next_cursor}
          onClick={()=>setPageStack(prev=>[...prev,query.data!.next_cursor!])}>Older {isIdeas?'ideas':'goals'}</button>
      </div>}
      {!isIdeas&&Number(query.data?.active_count)>100&&<p role="status">More active goals exist; browse older pages to find them.</p>}
    </section>
  </div>
}
