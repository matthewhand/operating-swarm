import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { operateRemote } from '../lib/api'
import { herdrBinding, herdrTerminalData, readHerdrBinding, rememberHerdrBinding, type HerdrTab, type HerdrPane, type HerdrBinding } from '../lib/herdrNative'

function TerminalPane({remote,identity,pane,owner,onStale}:{
  remote:string;identity:HerdrBinding;pane:HerdrPane;owner:string;onStale:()=>void
}) {
  const query=useQuery({queryKey:['herdr-terminal',owner,remote,identity.machine_id,identity.workspace_id,identity.tab_id,identity.pane_id,identity.terminal_id],queryFn:async()=>{
    const r=await operateRemote(remote,{op:'herdr-native-read',...identity})
    const data=herdrTerminalData(remote,identity,r)
    if(!data)throw new Error('Selected terminal unavailable or changed. Refresh the catalogue and reselect.')
    return data
  },enabled:Boolean(owner),retry:false,refetchInterval:q=>q.state.status==='error'?false:3000,refetchOnWindowFocus:false})
  useEffect(()=>{if(query.isError)onStale()},[query.isError,query.errorUpdatedAt])
  return <div className="flex min-h-0 flex-1 flex-col p-3 gap-2" aria-label="Herdr managed terminal">
    <div className="flex items-center justify-between"><span>Terminal · {query.data?.pane.state||pane.state}</span><button className="btn btn-ghost btn-sm" onClick={()=>void query.refetch()}>Refresh</button></div>
    {query.isError?<p role="alert">{query.error.message}</p>:query.isSuccess?<pre className="flex-1 min-h-0 overflow-auto whitespace-pre font-mono text-sm rounded-box bg-base-200 p-3" aria-label="Native terminal output">{query.data.text}</pre>:<p role="status">Loading terminal…</p>}
    <p role="status" className="text-sm">Read-only operator terminal view. Prompt sending is unavailable.</p>
    </div>
}
export default function HerdrNativeTerminal({remote,machine,tab,owner,onStale}:{remote:string;machine:string;tab:HerdrTab|null;owner:string;onStale:()=>void}){
  const [binding,setBinding]=useState<HerdrBinding|null>(()=>tab?readHerdrBinding(owner,remote,machine,tab):null)
  if(!tab)return <p role="status" className="p-4 text-sm">Select a Herdr machine and tab from History.</p>
  const pane=binding&&tab.panes.find(p=>p.pane_id===binding.pane_id&&p.terminal_id===binding.terminal_id)
  const choose=(value:string)=>{
    const selected=tab.panes.find(p=>JSON.stringify([p.pane_id,p.terminal_id])===value)
    if(!selected)return
    const exact=herdrBinding(machine,tab,selected)
    rememberHerdrBinding(owner,remote,exact)
    setBinding(exact)
  }
  return <div className="flex min-h-0 h-full flex-col">
    {(tab.panes.length>1||!pane)&&<label className="px-3 pt-2">Terminal<select className="select select-sm ms-2" value={pane?JSON.stringify([pane.pane_id,pane.terminal_id]):''} onChange={e=>choose(e.target.value)}><option value="">Select a terminal</option>{tab.panes.map(p=><option key={JSON.stringify([p.pane_id,p.terminal_id])} value={JSON.stringify([p.pane_id,p.terminal_id])}>{p.label} · {p.state}</option>)}</select></label>}
    {pane&&binding?<TerminalPane key={JSON.stringify([owner,remote,binding])} {...{remote,identity:binding,pane,owner,onStale}}/>:<p role="status" className="p-4 text-sm">{binding?'The selected terminal changed. Explicitly select a terminal again.':'Choose a live terminal in this tab.'}</p>}
  </div>
}
