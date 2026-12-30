import {useEffect,useState} from 'react'
import {Robot3DAvatar} from "./Robot3DAvatar"
import AgentAvatar from './AgentAvatar'
import {useRoleAvatarPolicy,roleTheme,saveRoleAvatarDefault} from '../lib/roleAvatarDefaults'
import {useEnabledAvatarThemes} from '../lib/useAvatarTheme'
import {INSTALLABLE_AVATAR_THEMES,isAvatarTheme} from '../lib/avatarTheme'

export default function RoleAvatarDefaultPicker({role,label}:{role:string;label:string}) {
  const policy=useRoleAvatarPolicy(), enabled=useEnabledAvatarThemes()
  const mapped=roleTheme(role,policy)
  const [dance,setDance]=useState(false)
  useEffect(()=>{if(dance){const timer=window.setTimeout(()=>setDance(false),2400);return()=>window.clearTimeout(timer)}},[dance])
  const theme=mapped&&enabled.includes(mapped)?mapped:undefined
  return <div className="flex items-center gap-2 my-2" data-testid={'role-avatar-default-'+role}>
    {theme === 'robot3d' && role==='primary' ? <Robot3DAvatar size="xl" status={dance?'happy':'idle'} gl/> : theme && <AgentAvatar theme={theme} role={role} size="lg" status={dance?'happy':'idle'} />}
    <label className="flex-1 text-xs">Default avatar · {label}
      <select className="select select-sm w-full min-h-11" aria-label={'Default avatar for '+label} value={theme||''}
        onChange={event=>{const value=event.target.value; saveRoleAvatarDefault(role,isAvatarTheme(value)?value:undefined)}}>
        <option value="">Role default (pack not installed)</option>
        {INSTALLABLE_AVATAR_THEMES.filter(item=>enabled.includes(item.id)).map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
      </select>
    </label>
    {policy.enabled&&theme==='robot3d'&&role==='primary'&&<button type="button" className="btn btn-sm min-h-11" disabled={dance} onClick={()=>setDance(true)}>Preview dance</button>}
  </div>
}
