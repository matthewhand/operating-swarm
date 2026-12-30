import {useEffect, useState} from 'react'
import {resolveRoleIdentity} from './agentRoles'
import {familyForAvatarTheme, isAvatarTheme, loadEnabledAvatarFamilies, normalizeAvatarTheme, resolveAvatarTheme, saveEnabledAvatarThemes, type AvatarTheme} from './avatarTheme'

/** Distinct silhouettes; support resolves to Primary and retired CoS stays distinct. */
export const ROLE_AVATAR_DEFAULTS: Readonly<Record<string, AvatarTheme>> = {
  primary:'robot3d', admin:'chassis', gate:'cube', skeptic:'vampire-squid',
  advisor:'vela', engineer:'torque', suggestions:'bee', filter_in:'prism',
  filter_out:'inky', default:'blobs', chief_of_staff:'rover',
}
const KEY='swarm_role_avatar_defaults_v1'
const EVENT='swarm:set-role-avatar-defaults'
type Policy = { enabled:boolean; initialized:boolean; protectedIds:string[]; byRole:Record<string,AvatarTheme> }
const EMPTY:Policy={enabled:false,initialized:false,protectedIds:[],byRole:{}}
export function loadRoleAvatarPolicy(): Policy {
  try {
    const raw=JSON.parse(localStorage.getItem(KEY) || 'null')
    if (!raw || typeof raw!=='object') return EMPTY
    return {enabled:raw.enabled===true,initialized:raw.initialized===true,
      protectedIds:Array.isArray(raw.protectedIds)?raw.protectedIds.filter((id:unknown)=>typeof id==='string'):[],
      byRole:Object.fromEntries(Object.entries(raw.byRole || {}).filter(([,value])=>isAvatarTheme(value))) as Record<string,AvatarTheme>}
  } catch {return EMPTY}
}
function save(policy:Policy) {
  try {localStorage.setItem(KEY,JSON.stringify(policy)); window.dispatchEvent(new Event(EVENT))} catch {/* unavailable */}
}
export function roleTheme(role:unknown, policy=loadRoleAvatarPolicy()):AvatarTheme|undefined {
  const key=resolveRoleIdentity(role)
  return policy.byRole[key]??ROLE_AVATAR_DEFAULTS[key]
}
export function setRoleDefaultsEnabled(enabled:boolean, assigned:Record<string,AvatarTheme>) {
  const policy=loadRoleAvatarPolicy()
  // Legacy random and explicit assignments shared one map. Never guess which
  // ones were intentionally chosen: preserve them until their owner opts in.
  const protectedIds=policy.initialized?policy.protectedIds:Object.keys(assigned)
  if(enabled){
    const required=[...Object.values(ROLE_AVATAR_DEFAULTS),...Object.values(policy.byRole)]
    saveEnabledAvatarThemes([...new Set([...loadEnabledAvatarFamilies(),...required.map(familyForAvatarTheme)])])
  }
  save({...policy,enabled,initialized:true,protectedIds})
}
export function saveRoleAvatarDefault(role:unknown, choice:AvatarTheme|undefined) {
  const policy=loadRoleAvatarPolicy(), key=resolveRoleIdentity(role)
  const byRole={...policy.byRole}
  if(choice) byRole[key]=choice; else delete byRole[key]
  save({...policy,byRole})
}
export function markAgentAvatarChoice(agentId:string, explicit:boolean) {
  const policy=loadRoleAvatarPolicy()
  if(!policy.initialized)return
  const ids=new Set(policy.protectedIds)
  if(explicit)ids.add(agentId);else ids.delete(agentId)
  save({...policy,protectedIds:[...ids]})
}
export function resolveRoleAvatarTheme(agentId:string|undefined|null,role:unknown,perAgent:string|undefined|null,enabled:AvatarTheme[],global:AvatarTheme,policy:Policy) {
  const explicit=normalizeAvatarTheme(perAgent)
  if(!agentId||!policy.enabled||policy.protectedIds.includes(agentId))return resolveAvatarTheme(explicit,enabled,global)
  const mapped=roleTheme(role,policy)
  return mapped&&enabled.includes(mapped)?mapped:resolveAvatarTheme(explicit,enabled,global)
}
export function useRoleAvatarPolicy():Policy {
  const [policy,setPolicy]=useState(loadRoleAvatarPolicy)
  useEffect(()=>{
    const refresh=()=>setPolicy(loadRoleAvatarPolicy())
    const storage=(event:StorageEvent)=>{if(event.key===KEY||event.key===null)refresh()}
    window.addEventListener(EVENT,refresh);window.addEventListener('storage',storage)
    return()=>{window.removeEventListener(EVENT,refresh);window.removeEventListener('storage',storage)}
  },[])
  return policy
}
