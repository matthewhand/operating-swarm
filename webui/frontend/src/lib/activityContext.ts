/** A temporary, route-scoped reveal; never writes the hidden/pinned preferences. */
export function activityReveal(state:unknown, activeAgent:string, activeConversation:string):boolean {
  if (!state || typeof state!=='object' || !('activityReveal' in state))return false
  const target=state.activityReveal
  return Boolean(target && typeof target==='object' && 'agent' in target && 'conversation' in target &&
    activeAgent && activeConversation && target.agent===activeAgent && target.conversation===activeConversation)
}

import {applySeatParamPatch,seatParamsForPick} from './seatRouting'
import type {ActivityTarget} from '../features/chat/workspace/ActivityPanel'

/** Use the real seat/session route, clearing incompatible prior provider state. */
export function activityContextDestination(previous:URLSearchParams,target:ActivityTarget,section?:'Routines',messageKey?:string){
  const search=applySeatParamPatch(previous,seatParamsForPick('api',target.agent))
  search.set('session',target.conversation)
  return {search,state:{activityReveal:{agent:target.agent,conversation:target.conversation},activitySection:section,activityMessage:messageKey}}
}
