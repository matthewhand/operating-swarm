import { useEffect, useRef, useState } from 'react'
import {
  answerNativeQuestion, readNativeInbox, readNativeQuestions,
  type OpenRigNativeItem, type OpenRigQuestion, type OpenRigTeam,
} from './openRigApi'

export function OpenRigTopology({ team }: { team: OpenRigTeam }) {
  const pods = [...new Set(team.seats.map(s=>s.pod || 'Unassigned'))]
  return <details className="os-openrig-native-panel">
    <summary>Team topology · {team.seats.length} native seats</summary>
    {team.lead && <p><strong>Native lead:</strong> {team.lead}</p>}
    {pods.map(pod=><section key={pod} className="os-openrig-pod"><h3>{pod}</h3>
      {team.seats.filter(s=>(s.pod || 'Unassigned')===pod).map(s=><article className="os-openrig-card" key={s.id}>
        <strong>{s.name}</strong><p className="os-openrig-muted">{s.id}</p>
        <div className="os-openrig-meta">{s.role && <span>Role: {s.role}</span>}
          <span>{s.runtime}</span><span>Activity: {s.activity}</span><span>Session: {s.sessionStatus}</span></div>
        {s.reportsTo?.length ? <small>Reports to: {s.reportsTo.join(', ')}</small> : null}
        {s.delegatesTo?.length ? <small>Delegates to: {s.delegatesTo.join(', ')}</small> : null}
      </article>)}
    </section>)}
  </details>
}

export function OpenRigNativeInbox({ remote, excluded }: { remote: string; excluded: Set<string> }) {
  const [items,setItems]=useState<OpenRigNativeItem[] | null>(null)
  const [truncated,setTruncated]=useState<boolean|null>(null)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const abort=useRef<AbortController | null>(null)
  const reload=async()=>{
    if(busy) return
    abort.current?.abort(); const signal=(abort.current=new AbortController()).signal
    setBusy(true);setError('')
    try { const page=await readNativeInbox(remote,signal); if(!signal.aborted){setItems(page.items);setTruncated(page.truncated)} }
    catch(e){if(!signal.aborted){setItems(null);setError(e instanceof Error?e.message:'Native inbox unavailable.')}}
    finally{if(!signal.aborted)setBusy(false)}
  }
  useEffect(()=>()=>abort.current?.abort(),[remote])
  const visible=(items||[]).filter(i=>!excluded.has(i.qitem_id))
  return <details className="os-openrig-native-panel" onToggle={e=>{if(e.currentTarget.open && !items && !busy && !error)void reload()}}>
    <summary>Native queue history{items ? ' · '+visible.length+' additional' : ''}</summary>
    <button className="btn btn-sm btn-outline" disabled={busy} onClick={()=>void reload()}>Refresh native queue</button>
    {busy && <p role="status">Reading scoped queue…</p>}
    {error && <p role="alert">{error}</p>}
    {items && !visible.length && <p>No additional native items on this page.</p>}
    {visible.map(item=><article className="os-openrig-card" key={item.qitem_id}>
      <strong>{item.direction==='received'?'From':'To'} {item.seat}</strong>
      <p>{item.summary || item.qitem_id}</p>
      <div className="os-openrig-meta"><span>{item.state}</span><span>{item.terminal?'Finished':'Active'}</span></div>
      <small>{item.updated_at}</small>
    </article>)}
    {items && truncated!==false && <p className="os-openrig-muted">This is one bounded native page; older work may not be shown.</p>}
    <p className="os-openrig-muted">Read-only native history. Claiming and closing work remains in the seat's native OpenRig runtime.</p>
  </details>
}

function QuestionCard({ question, busy, onAnswer }: { question:OpenRigQuestion; busy:boolean;
  onAnswer:(question:OpenRigQuestion,answer:{question_id:string;option_id:string}|{words:string})=>void }) {
  const [choice,setChoice]=useState<{question_id:string;option_id:string;label:string}|null>(null)
  const [words,setWords]=useState('')
  const remaining=question.questions.filter(q=>!question.answered.includes(q.id))
  return <article className="os-openrig-card">
    <strong>{question.summary || 'Native question'}</strong>
    <p className="os-openrig-muted">From {question.from}</p>
    <p className="os-openrig-question-body">{question.body}</p>
    {question.detail && <p className="os-openrig-question-body">{question.detail}</p>}
    {question.questions.map(q=><section key={q.id} className="os-openrig-pod">
      <h3>{q.question}</h3>
      {question.answered.includes(q.id) ? <small>Answer already recorded</small> :
        question.can_answer && <div className="os-openrig-actions">{q.options.map(o=><button key={o.id} type="button"
          aria-pressed={choice?.question_id===q.id && choice?.option_id===o.id}
          className={'btn btn-sm '+(choice?.question_id===q.id && choice?.option_id===o.id?'btn-primary':'btn-outline')}
          disabled={busy} onClick={()=>{setChoice({question_id:q.id,option_id:o.id,label:o.label});setWords('')}}>{o.label}</button>)}</div>}
    </section>)}
    {question.can_answer ? <>
      <label>Or answer in your own words{remaining.length>1 ? ' (first unanswered question)' : ''}<textarea className="textarea textarea-bordered w-full"
        value={words} disabled={busy} onChange={e=>{setWords(e.target.value);setChoice(null)}} /></label>
      <button className="btn btn-primary btn-sm" type="button" disabled={busy || (!choice&&!words.trim())}
        onClick={()=>onAnswer(question,choice?{question_id:choice.question_id,option_id:choice.option_id}:{words})}>
        {choice?'Submit my choice: '+choice.label:'Submit my words'}</button>
    </> : <p className="os-openrig-muted">Review and resolve in native OpenRig. This control does not submit approvals or permission decisions.</p>}
  </article>
}

export function OpenRigHumanQuestions({ remote }: { remote:string }) {
  const [items,setItems]=useState<OpenRigQuestion[]|null>(null)
  const [more,setMore]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const abort=useRef<AbortController|null>(null)
  const inFlight=useRef(false)
  const reload=async(signal?:AbortSignal)=>{
    const page=await readNativeQuestions(remote,signal)
    if(!signal?.aborted){setItems(page.items);setMore(page.more)}
  }
  const refresh=async()=>{
    if(inFlight.current)return
    inFlight.current=true;setBusy(true);setError('');setNotice('');setItems(null)
    abort.current?.abort();const signal=(abort.current=new AbortController()).signal
    try{await reload(signal)}catch(e){if(!signal.aborted)setError(e instanceof Error?e.message:'Unable to read native questions.')}
    finally{inFlight.current=false;if(!signal.aborted)setBusy(false)}
  }
  useEffect(()=>()=>abort.current?.abort(),[remote])
  const answer=async(q:OpenRigQuestion,a:{question_id:string;option_id:string}|{words:string})=>{
    if(inFlight.current || !q.can_answer)return
    inFlight.current=true;setBusy(true);setError('');setNotice('')
    abort.current?.abort();const signal=(abort.current=new AbortController()).signal
    // A possibly accepted write is never automatically sent again.
    setItems(null)
    try{
      const outcome=await answerNativeQuestion(remote,q,a,signal)
      if(!signal.aborted)setNotice(outcome==='recorded'?'Your answer is recorded; other parts remain.':'Native answer confirmed.')
      await reload(signal)
    }catch(e){if(!signal.aborted)setError((e instanceof Error?e.message:'Native answer unconfirmed.')+' Refresh before any new answer.')}
    finally{inFlight.current=false;if(!signal.aborted)setBusy(false)}
  }
  return <section className="os-openrig-native-panel" aria-label="Native questions">
    <div className="os-openrig-form-title"><h2>Needs your input{items ? ' · '+items.length : ''}</h2>
      <button className="btn btn-sm btn-outline" disabled={busy} onClick={()=>void refresh()}>Check questions</button></div>
    {busy && <p role="status">Checking native questions…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {items && !items.length && <p>No native questions returned for this rig.</p>}
    {items?.map(q=><QuestionCard key={q.qitem_id+':'+q.revision} question={q} onAnswer={(q,a)=>void answer(q,a)} busy={busy}/>)}
    {more && <p>Earlier or unread native questions may exist. Check native OpenRig.</p>}
    <p className="os-openrig-muted">Answers are sent only when you explicitly submit them. Native permission approvals remain in OpenRig.</p>
  </section>
}
