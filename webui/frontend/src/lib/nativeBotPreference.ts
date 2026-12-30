/** A remote bot preference is not a conversation address. Never retarget a
 * bound conversation or use a saved target that is not in today's catalogue. */
import { ApiError, apiGet, apiPatch } from './api'
import { getRailPreviewScope } from './railPreviewScope'
type NativeBotOption = { id: string; label: string }
type Preference = { id: string; revision: number | null; pending: boolean }
type ServerPreference = { id: string; revision: number }
function key(owner: string | null, remote: string) {
  return owner && remote ? 'swarm:native-bot:' + JSON.stringify([owner, remote]) : ''
}
export function readNativeBotPreference(owner: string | null, remote: string): Preference | null {
  const scope = key(owner,remote)
  if (!scope) return null
  try {
    const raw = localStorage.getItem(scope)
    if (!raw) return null
    if (!raw.startsWith('{')) return {id:raw,revision:null,pending:false}
    const p = JSON.parse(raw) as Partial<Preference>
    if (typeof p.id !== 'string' || (p.revision !== null && !(Number.isSafeInteger(p.revision) && Number(p.revision)>=0))) return null
    return {id:p.id,revision:p.revision as number|null,pending:p.pending===true}
  } catch { return null }
}
function store(owner:string|null,remote:string,p:Preference) {
  const scope = key(owner,remote)
  if (scope) try { localStorage.setItem(scope,JSON.stringify(p)) } catch { /* Optional browser storage. */ }
  return p
}
export function recordNativeBotChoice(owner:string|null, remote:string, id:string, options:readonly NativeBotOption[]) {
  if (!owner || !options.some(bot=>bot.id===id)) return null
  return store(owner,remote,{id, revision:readNativeBotPreference(owner,remote)?.revision ?? null,pending:true})
}
// Compatibility for existing snapshot cache callers; only explicit choices
// should invoke recordNativeBotChoice or the network synchronization method.
export function rememberNativeBot(owner:string|null, remote:string, id:string, options:readonly NativeBotOption[]) {
  recordNativeBotChoice(owner,remote,id,options)
}
export function resolveNativeBotPreference(owner:string|null,remote:string,server:ServerPreference):Preference {
  const cached = readNativeBotPreference(owner,remote)
  // Never replace a newer server selection with a stale offline write. A
  // failed response after a successful write is reconciled by the server.
  if (cached?.pending && ((cached.revision !== null && cached.revision >= server.revision) ||
        (cached.revision === null && server.revision===0 && !server.id))) {
    if(cached.id===server.id) return store(owner,remote,{...server,pending:false})
    return store(owner,remote,{...cached,revision:server.revision})
  }
  return store(owner,remote,{...server,pending:false})
}
export function preferredNativeBot(owner:string|null,remote:string,options:readonly NativeBotOption[]) {
  const saved=readNativeBotPreference(owner,remote)?.id
  return options.some(bot=>bot.id===saved) ? saved! : options[0]?.id ?? ''
}
export function nativeBotPickerVisible(state:string,options:readonly NativeBotOption[]) {
  return state==='ready' && new Set(options.map(bot=>bot.id).filter(Boolean)).size>1
}

function path(remote:string) {return '/v1/preferences/remote-bot/'+encodeURIComponent(remote)+'/'}
function parse(owner:string,remote:string,value:unknown):ServerPreference {
  const p=value as {object?:unknown;owner?:unknown;remote_id?:unknown;bot_id?:unknown;revision?:unknown}
  if (p?.object!=='remote_bot_preference' || p.owner!==owner || p.remote_id!==remote ||
      typeof p.bot_id!=='string' || !Number.isSafeInteger(p.revision) || Number(p.revision)<0) {
    throw new Error('Native bot preference owner or response mismatch.')
  }
  return {id:p.bot_id,revision:Number(p.revision)}
}
/** This request deliberately uses Django-session auth, not the API token. */
async function syncOne(owner:string, remote:string, options:readonly NativeBotOption[], explicitChoice?:string):Promise<Preference> {
  const server=parse(owner,remote,await apiGet(path(remote),{credential:'session',cache:'no-store'}))
  if(getRailPreviewScope()!==owner) throw new Error('Native bot preference owner changed.')
  const preference = explicitChoice && options.some(bot=>bot.id===explicitChoice)
    // A click made in this active document is an intent to change the current
    // preference. Rebase it on the fresh server read, not the old offline base.
    ? store(owner,remote,{id:explicitChoice,revision:server.revision,pending:true})
    : resolveNativeBotPreference(owner,remote,server)
  if (!preference.pending) return preference
  if (!options.some(bot=>bot.id===preference.id)) return store(owner,remote,{...server,pending:false})
  // Send only an explicitly chosen current native target with a validated
  // revision; if catalogue is stale, its absence cannot become a write.
  try {
    const saved=parse(owner,remote,await apiPatch(path(remote),{bot_id:preference.id,
      expected_revision:server.revision},{credential:'session'}))
    if(getRailPreviewScope()!==owner) throw new Error('Native bot preference owner changed.')
    const latest=readNativeBotPreference(owner,remote)
    // A newer click while this write was in-flight gets its own queued write.
    if(latest?.pending && latest.id!==saved.id && !explicitChoice) return store(owner,remote,{...latest,revision:saved.revision})
    return store(owner,remote,{...saved,pending:false})
  } catch(error) {
    if (error instanceof ApiError && error.status===409 && getRailPreviewScope()===owner) {
      const winner=parse(owner,remote,error.body)
      return store(owner,remote,{...winner,pending:false})
    }
    throw error
  }
}
const inFlight=new Map<string,Promise<Preference>>()
/** Serialize synchronization per owner+remote; never write for a previously
 * authenticated account after sign-out or an account transition. */
export function syncNativeBotPreference(owner:string,remote:string,options:readonly NativeBotOption[],explicitChoice?:string) {
  const scope=key(owner,remote)
  const prior=inFlight.get(scope)
  const next=(prior ? prior.catch(()=>undefined) : Promise.resolve()).then(()=>{
    if(getRailPreviewScope()!==owner) throw new Error('Native bot preference owner changed.')
    return syncOne(owner,remote,options,explicitChoice)
  })
  inFlight.set(scope,next)
  void next.finally(()=>{if(inFlight.get(scope)===next)inFlight.delete(scope)}).catch(()=>undefined)
  return next
}
