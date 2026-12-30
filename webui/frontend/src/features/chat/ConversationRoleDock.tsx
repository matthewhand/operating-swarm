/** Conversation-local input/output transforms. The subscribed receipts, not
 * global agent activity or optimistic changes, own each avatar's running state. */
import { cloneElement, useCallback, useEffect, useRef, useState, type ComponentType, type DragEvent, type HTMLAttributes, type ReactElement } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { normalizeAgentRole } from '../../lib/agentRoles'
import type { AgentAvatarProps } from '../../components/AgentAvatar'
import { RoleWiringSearchPicker } from '../../components/RoleWiringSearchPicker'
import { AGENT_DRAG_MIME, parseAgentDragPayload, peekAgentDrag } from '../../lib/pinnedAgents'
import { fetchAsOwner, readApiJson } from '../../lib/api'
import { newReceiptUuid } from '../../lib/nativeSendId'
import { useAvatarMotionEnabled } from '../../lib/motionPreference'
import './ConversationRoleDock.css'

type Direction = 'input' | 'output'
type Stage = { id: string; agent_id: string; direction: Direction }
type ReceiptStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled' | 'blocked'
type Receipt = {
  id: string; stage_id: string; agent_id: string; direction: Direction; turn_id: string
  status: ReceiptStatus; version: number; updated_at: string; lease_expires_at?: string | null
  error_code?: string | null
}
type Plan = {
  agent: string; conversation: string; revision: number; stages: Stage[]; receipts: Receipt[]
  cursor: number; supported: boolean; eligible_bot_ids: string[]
}
type Candidate = { id: string; label: string; role?: string | null }
type Notice = (message: string) => void
const URL = '/v1/conversation-role-pipeline/'
const labels: Record<string,string> = {
  idle:'Not run yet', queued:'Waiting', running:'Running', completed:'Completed', failed:'Failed',
  interrupted:'Interrupted', cancelled:'Cancelled', blocked:'Not run', unknown:'Status unavailable',
}
const reasons: Record<string,string> = {
  structured_input_preserved:'Original structured input preserved',
  structured_reply_preserved:'Original structured reply preserved',
  gate_refused:'Safety gate refused the transformation',
  lease_expired:'Worker stopped responding', transform_failed:'Transform failed',
}
const isActive = (receipt: Receipt) => receipt.status === 'queued' || receipt.status === 'running'

export function RoleAvatarFrame({children, role, kind}: {
  children: ReactElement
  role?: string
  kind: 'assignment' | 'fleet'
}) {
  return <span className="os-role-avatar-frame">
    {children}
    <span className="os-agent-role-badge os-role-avatar-ring" data-role={role}
      data-role-ring={kind} aria-hidden="true"/>
  </span>
}

export interface ConversationRoleDockProps {
  agent: string
  conversation: string
  eligible: boolean
  candidates: Candidate[]
  Avatar: ComponentType<AgentAvatarProps>
  children: ReactElement<HTMLAttributes<HTMLElement>>
  retracted?: boolean
  notify?: Notice
}

export function ConversationRoleDock({agent,conversation,eligible,candidates,Avatar,children,retracted,notify}: ConversationRoleDockProps) {
  const [plan,setPlan] = useState<Plan | null>(null)
  const [receipts,setReceipts] = useState<Record<string,Receipt>>({})
  const [live,setLive] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [open,setOpen] = useState(false)
  const [direction,setDirection] = useState<Direction>('input')
  const [dropBot,setDropBot] = useState<string | null>(null)
  const scope = eligible && agent && conversation ? agent+'\u0000'+conversation : ''
  const scopeRef = useRef(scope)
  scopeRef.current = scope
  const busyRef=useRef(false)
  const notifyRef=useRef(notify)
  notifyRef.current=notify
  const reducedMotionAllowed = useAvatarMotionEnabled()
  const current = plan?.agent===agent && plan.conversation===conversation && eligible ? plan : null
  const stageKey = current?.stages.map(s=>s.id).sort().join(',') || ''
  const path = URL+'?'+new URLSearchParams({agent,conversation}).toString()
  const report=useCallback((message:string) => {setError(message); notifyRef.current?.(message)},[])

  const refresh = useCallback(async (signal?:AbortSignal) => {
    if (!scope) return
    try {
      const response=await fetchAsOwner(path,{signal})
      if (!response.ok) {
        if (!signal?.aborted && scopeRef.current===scope) setPlan(null)
        return
      }
      const next=await readApiJson<Plan>(path,response)
      if (!signal?.aborted && scopeRef.current===scope && next.agent===agent && next.conversation===conversation && next.supported) {
        setPlan(old=>old?.agent===next.agent && old.conversation===next.conversation && old.revision>next.revision ? old : next)
      }
    } catch {
      if (!signal?.aborted && scopeRef.current===scope) setLive(false)
    }
  },[scope,path,agent,conversation])

  useEffect(()=>{
    setPlan(null);setReceipts({});setLive(false);setBusy(false);busyRef.current=false
    setOpen(false);setDropBot(null);setError('')
    const ctrl=new AbortController()
    void refresh(ctrl.signal)
    return ()=>ctrl.abort()
  },[scope,refresh])

  useEffect(()=>{
    setLive(false);setReceipts({})
    if (!scope || !stageKey) return
    const ids=stageKey.split(',')
    const allowed=new Set(ids)
    let disposed=false, socket:WebSocket|null=null, timer:ReturnType<typeof setTimeout>|undefined
    let cursor=0, attempt=0, snapshotSeen=false
    const validReceipt=(row:Receipt) => {
      return row && typeof row.id==='string' && allowed.has(row.stage_id) &&
        typeof row.version==='number' && row.status in labels
    }
    const connect=()=>{
      if (disposed || scopeRef.current!==scope) return
      snapshotSeen=false
      const scheme=location.protocol==='https:'?'wss:':'ws:'
      try{socket=new WebSocket(scheme+'//'+location.host+'/ws/conversation-role-pipeline/')}
      catch {timer=setTimeout(connect,2000);return}
      const currentSocket=socket
      currentSocket.onopen=()=>{
        if (!disposed && currentSocket===socket) currentSocket.send(JSON.stringify({type:'subscribe',agent,conversation,stage_ids:ids}))
      }
      currentSocket.onmessage=event=>{
        if (disposed || currentSocket!==socket || scopeRef.current!==scope) return
        try {
          const frame=JSON.parse(event.data) as (Plan & {type:'snapshot'}) | {type:'stage';seq:number;receipt:Receipt}
          if (frame.type==='snapshot') {
            if(frame.agent!==agent || frame.conversation!==conversation ||
              !Array.isArray(frame.stages) || frame.stages.length!==ids.length ||
              frame.stages.some(stage=>!allowed.has(stage.id))) {currentSocket.close();return}
            const next:Record<string,Receipt>={}
            for(const receipt of frame.receipts || []) if(validReceipt(receipt)) next[receipt.id]=receipt
            cursor=frame.cursor; snapshotSeen=true;attempt=0
            setReceipts(next);setLive(true)
          } else if(frame.type==='stage' && snapshotSeen && Number.isInteger(frame.seq) && frame.seq>cursor && validReceipt(frame.receipt)) {
            cursor=frame.seq
            setReceipts(old=> {
              const prev=old[frame.receipt.id]
              if(prev && prev.version>=frame.receipt.version) return old
              // Keep all active receipts and only the latest terminal for each stage.
              const next={...old,[frame.receipt.id]:frame.receipt}
              if(!isActive(frame.receipt)) for(const [id,row] of Object.entries(next)) {
                if(id!==frame.receipt.id && row.stage_id===frame.receipt.stage_id && !isActive(row) && row.updated_at<=frame.receipt.updated_at) delete next[id]
              }
              return next
            })
          }
        } catch { currentSocket.close() }
      }
      currentSocket.onerror=()=>currentSocket.close()
      currentSocket.onclose=event=>{
        if(disposed || currentSocket!==socket) return
        snapshotSeen=false;setLive(false)
        if(event.code===4401 || event.code===4403) {void refresh();return}
        // Revoked assignments require a fresh plan before the next subscription.
        if(event.code===1013) void refresh()
        timer=setTimeout(connect,Math.min(1000*2**attempt++,10000))
      }
    }
    connect()
    return ()=>{
      disposed=true;clearTimeout(timer)
      if(socket) {
        // Closing/unmounting only removes the event reader, not the running work.
        socket.close()
      }
    }
  },[scope,stageKey,agent,conversation,refresh])

  const mutate=async(stages:Stage[])=>{
    if(!current || busyRef.current) return
    busyRef.current=true;setBusy(true);setError('')
    try{
      const response=await fetchAsOwner(URL,{method:'PATCH',body:JSON.stringify({agent,conversation,revision:current.revision,stages})})
      if(scopeRef.current!==scope) return
      if(response.status===409){
        const updated=await response.json() as Plan
        if(scopeRef.current===scope && updated.agent===agent && updated.conversation===conversation) setPlan(updated)
        report('The role plan changed. Review it before trying again.')
        return
      }
      if(!response.ok) {
        const detail=await response.json().catch(()=>({}))
        report(typeof detail.detail==='string'?detail.detail:'Could not change the conversation role bots.')
        return
      }
      const next=await readApiJson<Plan>(URL,response)
      if(scopeRef.current===scope && next.agent===agent && next.conversation===conversation) setPlan(next)
    } catch {
      if(scopeRef.current===scope) {
        report('Could not confirm the change. Reloading the saved role plan.')
        await refresh()
      }
    } finally {
      if(scopeRef.current===scope){busyRef.current=false;setBusy(false)}
    }
  }

  const openPicker=(dir:Direction='input',target:string|null=null)=>{
    if(!current || busyRef.current) return
    setDirection(dir);setDropBot(target);setOpen(true);setError('')
  }
  const genuineDrag=(event:DragEvent)=>Boolean(peekAgentDrag() || Array.from(event.dataTransfer?.types||[]).includes(AGENT_DRAG_MIME))
  const dragOver=(event:DragEvent)=>{
    if(!current || !genuineDrag(event))return
    event.preventDefault();event.stopPropagation()
    event.dataTransfer.dropEffect='copy'
  }
  const drop=(event:DragEvent,dir:Direction)=>{
    if(!current || !genuineDrag(event)) return
    event.preventDefault();event.stopPropagation()
    const bot=parseAgentDragPayload(event.dataTransfer)
    if(!bot || !current.eligible_bot_ids.includes(bot.id)) {
      report('Only an eligible API bot can be assigned to this conversation.')
      return
    }
    openPicker(dir,bot.id)
  }

  if(!current) return children
  const named=(id:string)=>candidates.find(c=>c.id===id)?.label || id
  const roleStatus=(stage:Stage)=>{
    const rows=Object.values(receipts).filter(r=>r.stage_id===stage.id && r.agent_id===stage.agent_id && r.direction===stage.direction)
    const running=rows.find(r=>r.status==='running' && (!r.lease_expires_at || Date.parse(r.lease_expires_at)>Date.now()))
    const queued=rows.find(r=>r.status==='queued')
    const latest=running || queued || [...rows].sort((a,b)=>b.updated_at.localeCompare(a.updated_at))[0]
    const expired=latest && isActive(latest) && latest.lease_expires_at && Date.parse(latest.lease_expires_at)<=Date.now()
    const state=latest ? (expired?'interrupted':!live && isActive(latest)?'unknown':latest.status) : live?'idle':'unknown'
    return {state,detail:latest?.error_code ? reasons[latest.error_code] : undefined}
  }
  const stageButton=(stage:Stage)=>{
    const {state,detail}=roleStatus(stage)
    const label=named(stage.agent_id)+' · '+(stage.direction==='input'?'Input':'Output')+' · '+labels[state]
    const working=state==='running' && live && reducedMotionAllowed
    const assignedRole = normalizeAgentRole(candidates.find(row => row.id === stage.agent_id)?.role)
    const tintRole = assignedRole === 'default'
      ? (stage.direction === 'input' ? 'filter_in' : 'filter_out')
      : assignedRole
    return <button type="button" key={stage.id} className="os-role-stage-pill" data-stage-id={stage.id}
      data-stage-status={state} aria-label={label} title={label+(detail?' · '+detail:'')}
      onClick={()=>openPicker(stage.direction)}>
      <RoleAvatarFrame role={tintRole} kind="assignment">
        <Avatar agentId={stage.agent_id} alt="" size="sm" gl={false}
          scopedActivity={working} active={working} status={working?'working':state==='failed'?'error':'idle'} />
      </RoleAvatarFrame>
      <span className="os-role-stage-indicator" aria-hidden="true"/>
    </button>
  }
  const addButton=<button type="button" className="os-role-pipeline-add" aria-label="Assign conversation role bot"
    title="Assign conversation role bot" onClick={e=>{e.stopPropagation();openPicker()}}>
    <Plus size={14} aria-hidden="true"/>
  </button>
  const main=cloneElement(children,{
    onDragOver:dragOver,
    onDrop:(event:DragEvent<HTMLElement>)=>drop(event,'input'),
    children:<>{children.props.children}{current.stages.length===0?addButton:null}</>,
  })
  const lane=(dir:Direction)=><div className={'os-role-pipeline-lane os-role-pipeline-lane--'+dir}
    aria-label={dir==='input'?'Input role bots':'Output role bots'}
    onDragOver={dragOver} onDrop={e=>drop(e,dir)}>
    {current.stages.filter(s=>s.direction===dir).map(stageButton)}
  </div>
  const move=(id:string,delta:number)=>{
    const stages=[...current.stages]
    const index=stages.findIndex(s=>s.id===id)
    const other=index+delta
    if(other<0 || other>=stages.length || stages[index].direction!==stages[other].direction)return
    ;[stages[index],stages[other]]=[stages[other],stages[index]]
    void mutate(stages)
  }
  const available=candidates.filter(c=>current.eligible_bot_ids.includes(c.id) && (!dropBot || dropBot===c.id)
                     && !current.stages.some(s=>s.direction===direction && s.agent_id===c.id))
  // The dropped target may have a rail alias not currently in the palette.
  if(dropBot && current.eligible_bot_ids.includes(dropBot) && !available.some(c=>c.id===dropBot)
       && !current.stages.some(s=>s.direction===direction && s.agent_id===dropBot)) available.push({id:dropBot,label:named(dropBot)})
  return <>
    {current.stages.length ? <div className={'os-role-pipeline-frame'+(retracted?' os-role-pipeline-frame--retracted':'')}
      data-testid="conversation-role-pills">
      {lane('input')}{main}{lane('output')}
    </div> : main}
    <RoleWiringSearchPicker isOpen={open} label="Assign conversation role bot"
      options={busy||current.stages.filter(s=>s.direction===direction).length>=4?[]:available}
      onClose={()=>{setOpen(false);setDropBot(null)}}
      onPick={id=>void mutate([...current.stages,{id:newReceiptUuid(),agent_id:id,direction}])}
      emptyCatalogText={busy?'Saving role bots…':'No eligible bots available for this direction.'}
      testId="conversation-role-picker" searchTestId="conversation-role-search" optionTestIdPrefix="conversation-role-option"
      filters={<div className="os-role-pipeline-picker-controls">
        <div role="group" aria-label="Role direction" className="os-role-direction">
          {(['input','output'] as const).map(dir=><label key={dir}><input type="radio" checked={direction===dir}
            onChange={()=>setDirection(dir)} name="conversation-role-direction" />{dir==='input'?'Input':'Output'}</label>)}
        </div>
        {current.stages.length>0 && <div className="os-role-config-list" aria-label="Assigned role bots">
          {current.stages.map((s,i)=><div key={s.id} className="os-role-config-row">
            <span>{named(s.agent_id)} <small>{s.direction==='input'?'Input':'Output'}</small></span>
            <button type="button" disabled={busy || current.stages[i-1]?.direction!==s.direction}
              onClick={()=>move(s.id,-1)} aria-label={'Move '+named(s.agent_id)+' earlier'}><ArrowUp size={16}/></button>
            <button type="button" disabled={busy || current.stages[i+1]?.direction!==s.direction}
              onClick={()=>move(s.id,1)} aria-label={'Move '+named(s.agent_id)+' later'}><ArrowDown size={16}/></button>
            <button type="button" disabled={busy} onClick={()=>void mutate(current.stages.filter(row=>row.id!==s.id))}
              aria-label={'Remove '+named(s.agent_id)+' '+s.direction+' role'}><Trash2 size={16}/></button>
          </div>)}
        </div>}
        <p className="text-xs opacity-70">Changes affect future turns. Running stages continue.</p>
        {error && <p role="alert" className="text-sm text-error">{error}</p>}
      </div>}
    />
  </>
}
