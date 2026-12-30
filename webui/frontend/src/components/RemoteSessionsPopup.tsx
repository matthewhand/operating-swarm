import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Check, ExternalLink, Server, Settings2 } from 'lucide-react'
import type { RemoteConnection } from '../lib/api'
import { remoteDisplayName } from '../lib/remotesCatalog'
import { isRemoteOpenEligible } from '../lib/remotes'
import { REMOTE_HEALTH_CHANGED_EVENT, remoteHealthObservation, MAX_FUTURE_CLOCK_SKEW_MS } from '../lib/remoteHealth'
import { CHAT_CONNECTION_EVENT, getChatConnection, type ChatConnectionStatus } from '../lib/chatConnection'

export interface RemoteSessionsPopupProps {
  isOpen: boolean
  onClose: () => void
  remotes: RemoteConnection[]
  onOpenSettingsRemotes: () => void
  localInstanceTitle?: string
  selectedInstanceId?: string
  onSwitchInstance?: (id:string)=>void
  catalogState?: 'loading'|'error'|'ready'
  align?: 'start' | 'end'
  /** The persistent instance or remote-sessions trigger owns the one flyout. */
  anchorRef?: RefObject<HTMLElement | null>
}

export function isSwarmInstance(remote: Pick<RemoteConnection,'id'|'kind'>):boolean {
  return String(remote.kind || remote.id).trim().toLowerCase()==='swarm'
}

/** Keep the actual configured browser route, but never send credentials from a URL. */
export function cleanRemoteUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    if(!['http:','https:'].includes(parsed.protocol)||!parsed.hostname)return ''
    parsed.username=''
    parsed.password=''
    const sensitive = ['token', 'api_key', 'apikey', 'key', 'auth', 'auth_token', 'password', 'secret']
    for (const param of Array.from(parsed.searchParams.keys())) {
      if (sensitive.some((s) => param.toLowerCase().includes(s))) parsed.searchParams.delete(param)
    }
    if(/(?:token|api[_-]?key|password|secret|auth)=/i.test(parsed.hash))parsed.hash=''
    return parsed.toString()
  } catch {
    return ''
  }
}

export function isBrowsableRemote(remote: RemoteConnection): boolean {
  if(remote.configured===false||remote.base_url_placeholder===true)return false
  return Boolean(cleanRemoteUrl(remote.ui_url?.trim() || remote.base_url?.trim() || ''))
}

function Observation({remote}:{remote:RemoteConnection}) {
  // Read the exact configuration's shared observation. No probe on open,
  // including remote instances not currently observed by the rail.
  const observation=remoteHealthObservation(remote.id,remote)
  const stamp=observation.checkedAt
  const now=Date.now()
  const valid=stamp!==null&&Number.isFinite(stamp)&&stamp>0&&stamp<=now+MAX_FUTURE_CLOCK_SKEW_MS
  const stale=valid&&now-stamp!>120000
  const unconfigured=remote.configured===false||remote.base_url_placeholder===true||observation.latestStatus==='unconfigured'
  const state=unconfigured?'Not configured':!valid||observation.latestStatus==='pending'?'Unknown':
    observation.latestStatus==='ok'?'Last check passed':'Last check failed'
  const freshFailed=state==='Last check failed'&&!stale
  return <span className="flex flex-col gap-0.5 text-[11px] text-base-content/60">
    <span className="flex items-center gap-1.5">
      {freshFailed&&<span data-testid={'remote-health-dot-'+remote.id} className="inline-block size-1.5 rounded-full bg-error" aria-hidden/>}
      {state}{stale&&state!=='Unknown'&&state!=='Not configured'?' · Stale':''}
    </span>
    {valid&&<time dateTime={new Date(stamp!).toISOString()}>{new Date(stamp!).toLocaleString()}</time>}
  </span>
}

export default function RemoteSessionsPopup({
  isOpen,onClose,remotes,onOpenSettingsRemotes,localInstanceTitle='Local',
  selectedInstanceId='',onSwitchInstance,catalogState='ready',align='start',anchorRef,
}:RemoteSessionsPopupProps) {
  const popupRef=useRef<HTMLDivElement|null>(null)
  const [,setHealthTick]=useState(0)
  const [wsStatus,setWsStatus]=useState<ChatConnectionStatus>(()=>getChatConnection())
  // Failure/loading is not permission to paint a previous owner's identity.
  const verifiedRemotes=catalogState==='ready'?remotes:[]
  const instances=verifiedRemotes.filter(isSwarmInstance)
  const providers=verifiedRemotes.filter(row=>!isSwarmInstance(row))

  useEffect(()=>{
    if(!isOpen)return
    const handleKeyDown=(event:KeyboardEvent)=>{
      if(event.key==='Escape'){
        event.preventDefault();event.stopPropagation();onClose();anchorRef?.current?.focus();return
      }
      if(!popupRef.current?.contains(document.activeElement)||!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return
      const items=Array.from(popupRef.current.querySelectorAll<HTMLElement>('button:not(:disabled),a[href]'))
      if(!items.length)return
      const index=items.indexOf(document.activeElement as HTMLElement)
      event.preventDefault()
      const next=event.key==='Home'?0:event.key==='End'?items.length-1:
        (index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length
      items[next]?.focus()
    }
    const outside=(event:PointerEvent)=>{
      const node=event.target as Node
      if(popupRef.current&&!popupRef.current.contains(node)&&!anchorRef?.current?.contains(node))onClose()
    }
    const onHealth=()=>setHealthTick(n=>n+1)
    const onConnection=(event:Event)=>{const detail=(event as CustomEvent<ChatConnectionStatus>).detail;if(detail)setWsStatus(detail)}
    window.addEventListener('keydown',handleKeyDown)
    window.addEventListener('pointerdown',outside)
    window.addEventListener(REMOTE_HEALTH_CHANGED_EVENT,onHealth)
    window.addEventListener(CHAT_CONNECTION_EVENT,onConnection)
    setWsStatus(getChatConnection())
    // Refresh displayed age only; no health request on opening or ticking.
    const ageTimer=window.setInterval(onHealth,30_000)
    return ()=>{
      window.clearInterval(ageTimer)
      window.removeEventListener('keydown',handleKeyDown)
      window.removeEventListener('pointerdown',outside)
      window.removeEventListener(REMOTE_HEALTH_CHANGED_EVENT,onHealth)
      window.removeEventListener(CHAT_CONNECTION_EVENT,onConnection)
    }
  },[isOpen,onClose,anchorRef])

  useLayoutEffect(()=>{
    if(!isOpen||!anchorRef||!popupRef.current)return
    const panel=popupRef.current
    const position=()=>{
      const trigger=anchorRef.current?.getBoundingClientRect()
      if(!trigger)return
      const edge=align==='end'?trigger.right-panel.offsetWidth:trigger.left
      panel.style.left=Math.max(6,Math.min(edge,window.innerWidth-panel.offsetWidth-6))+'px'
      panel.style.bottom=Math.max(6,window.innerHeight-trigger.top+6)+'px'
      panel.style.maxHeight=Math.max(48,trigger.top-12)+'px'
    }
    position()
    window.addEventListener('resize',position)
    ;(panel.querySelector<HTMLElement>('button[aria-checked=true]:not(:disabled)')||
      panel.querySelector<HTMLElement>('button:not(:disabled),a[href]'))?.focus({preventScroll:true})
    return ()=>window.removeEventListener('resize',position)
  },[isOpen,anchorRef,align])

  if(!isOpen)return null
  const localWsDown=wsStatus==='closed'||wsStatus==='failed'
  const localStatus=wsStatus==='open'?'Browser connection active':localWsDown?'Browser disconnected':'Unknown'
  const switchTo=(id:string)=>{onClose();if(id!==selectedInstanceId)onSwitchInstance?.(id)}
  const groupClass='px-2 py-1 font-semibold text-base-content/80 text-[11px] uppercase tracking-wider'
  const rowClass='flex items-start gap-2 w-full min-h-11 py-2 px-2 rounded hover:bg-base-200 text-left disabled:opacity-70 disabled:cursor-default'
  const menu=<div ref={popupRef} id="os-remote-sessions-popup" role="menu" aria-label="Remote sessions"
    className={anchorRef?'fixed w-[min(19rem,calc(100vw-12px))] rounded-box border border-base-300 bg-base-100 shadow-xl z-[100] overflow-y-auto':
      `absolute bottom-full ${align==='end'?'right-0':'left-0'} mb-2 w-64 rounded-box border border-base-300 bg-base-100 shadow-xl z-50 overflow-hidden`}
    data-testid="remote-sessions-popup" data-align={align}>
    <div className="p-2">
      {catalogState!=='ready'&&<p role="status" className="px-2 py-1 text-xs text-base-content/65">{catalogState==='loading'?'Reading configured connections…':'Configuration unavailable. Sign in or refresh to verify connections.'}</p>}
      <div role="group" aria-label="Operating Swarm instances">
        <h3 className={groupClass}>Operating Swarm instances</h3>
        <button type="button" role="menuitemradio" aria-checked={!selectedInstanceId} className={rowClass}
          disabled={!onSwitchInstance} onClick={()=>switchTo('')}>
          <Server className="size-4 shrink-0 mt-0.5" aria-hidden/>
          <span className="min-w-0 flex-1"><span className="block font-medium truncate">{localInstanceTitle}</span>
            <span data-testid="popup-local-status" className="block text-[11px] text-base-content/60">
              {localWsDown&&<span data-testid="popup-local-health-dot" className="inline-block size-1.5 rounded-full bg-error mr-1" aria-hidden/>}
              {localStatus}</span></span>
          {!selectedInstanceId&&<Check className="size-4 shrink-0 text-primary" aria-hidden/>}
        </button>
        {instances.map(row=>{
          const selectable=Boolean(catalogState==='ready'&&onSwitchInstance&&row.configured!==false&&row.base_url_placeholder!==true&&row.usable!==false&&isRemoteOpenEligible(row))
          return <button type="button" role="menuitemradio" aria-checked={row.id===selectedInstanceId}
            key={row.id} className={rowClass} disabled={!selectable}
            onClick={()=>switchTo(row.id)}>
            <Server className="size-4 shrink-0 mt-0.5" aria-hidden/>
            <span className="min-w-0 flex-1"><span className="block font-medium truncate">{remoteDisplayName(row)}</span>
              <Observation remote={row}/>{!selectable&&<small className="text-base-content/60">Switch unavailable</small>}</span>
            {row.id===selectedInstanceId&&<Check className="size-4 shrink-0 text-primary" aria-hidden/>}
          </button>
        })}
      </div>
      <div role="group" aria-label="Configured remotes" className="mt-2 border-t border-base-300 pt-2">
        <h3 className={groupClass}>Configured remotes</h3>
        {providers.length===0&&catalogState==='ready'?<div className="px-2 py-2 text-xs text-base-content/65" data-testid="remotes-empty-state">
          <p>No remotes configured</p><button type="button" className="mt-1 text-primary hover:underline block text-left"
            onClick={()=>{onClose();onOpenSettingsRemotes()}}>Configure in Settings</button></div>:null}
        {providers.map(row=>{
          const content=<><span className="shrink-0 mt-0.5" data-testid={'remote-server-icon-'+row.id}><Server className="size-3.5 text-base-content/70" aria-hidden/></span>
            <span className="min-w-0 flex-1"><span className="block font-medium truncate">{remoteDisplayName(row)}</span><Observation remote={row}/></span></>
          const browse=catalogState==='ready'&&isBrowsableRemote(row)
          return browse?<a key={row.id} href={cleanRemoteUrl(row.ui_url?.trim()||row.base_url?.trim()||'')}
            target="_blank" rel="noopener noreferrer" role="menuitem" className={rowClass} onClick={onClose}>
            {content}<ExternalLink className="size-3.5 shrink-0 mt-0.5 text-base-content/60" aria-hidden/></a>:
            <div key={row.id} className={rowClass+' cursor-default'}>{content}<small className="text-base-content/60">{catalogState==='ready'?'No browser link':'Link unverified'}</small></div>
        })}
      </div>
      <div className="mt-1 border-t border-base-300 pt-1 px-2"><button type="button" role="menuitem"
        className="flex w-full min-h-11 items-center gap-1.5 py-1.5 text-xs text-base-content/70 hover:text-base-content hover:bg-base-200 rounded"
        data-testid="manage-remotes-link" onClick={()=>{onClose();onOpenSettingsRemotes()}}>
        <Settings2 className="size-3.5" aria-hidden/>Manage Remotes</button></div>
    </div>
  </div>
  return anchorRef?createPortal(menu,document.body):menu
}
