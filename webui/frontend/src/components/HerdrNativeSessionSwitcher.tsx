import { lazy, Suspense, useState } from 'react'
import { History } from 'lucide-react'
import type { NativeSessionPickerSession } from './SessionPicker'
import { herdrTabKey, type HerdrTree } from '../lib/herdrNative'
import { osSessionListState } from '../lib/agentSessions'
import { providerScopeKey } from '../lib/seatRouting'

const SessionPicker = lazy(() => import('./SessionPicker'))

export default function HerdrNativeSessionSwitcher({remote,tree,current,onSelect,loading,error}:{
  remote:string;tree:HerdrTree|null;current:string;onSelect:(id:string)=>void;loading:boolean;error:boolean
}) {
  const [open,setOpen]=useState(false)
  const provider=providerScopeKey({kind:'remote',id:remote})
  const rows:NativeSessionPickerSession[]=tree?.workspaces.flatMap((w,workspaceGroupOrder)=>w.tabs.map(t=>({id:herdrTabKey(tree.machine_id,w.id,t.id),memberId:herdrTabKey(tree.machine_id,w.id,t.id),
    groupId:remote,groupKind:'remote' as const,provider,title:t.label,snippet:t.panes.length>1?String(t.panes.length)+' terminals':'',
    nativeStateLabel:t.panes.some(p=>p.state==='blocked')?'Needs input':t.panes.some(p=>p.state==='working')?'Working':t.panes.some(p=>p.state==='idle')?'Idle':t.panes.some(p=>p.state==='done')?'Done':'Terminal',
    workspaceGroup:w.label,workspaceGroupId:w.id,workspaceGroupOrder,status:t.panes.some(p=>p.state==='blocked')?'blocked':t.panes.some(p=>p.state==='working')?'running':t.panes.some(p=>p.state==='idle')?'idle':t.panes.every(p=>p.state==='done')&&t.panes.length?'finished':'unknown',
    startedAt:0,href:''})))??[]
  return <><button type="button" className="btn btn-ghost btn-sm btn-square" aria-label="Select Herdr session"
    aria-haspopup="dialog" title="Select session" onClick={()=>setOpen(true)}><History className="h-4 w-4"/></button>
    {open&&<Suspense fallback={null}><SessionPicker open title="Herdr" sessions={rows} provider={provider} currentSessionId={current}
      listState={osSessionListState(loading?{loading:true}:error?{error:'Herdr session catalogue unavailable'}:{rows})}
      onClose={()=>setOpen(false)} onSelect={row=>{if(rows.some(t=>t.id===row.id))onSelect(row.id);setOpen(false)}}/></Suspense>}</>
}
