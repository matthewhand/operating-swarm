/**
 * Opt-in remotes catalog (REQ-59).
 *
 * Settings and remote dropdowns list only configured remotes. Kind labels
 * use OpenMousBot for the ``omb`` id — never the letters OMB in UI copy.
 */

import type { RemoteConnection, RemoteKind, RemotesListResponse } from './api'

export const ADD_REMOTE_VALUE = '__add_remote__'

export const FALLBACK_REMOTE_KINDS: RemoteKind[] = [
  { id: 'hermes', label: 'Hermes' },
  { id: 'anythingllm', label: 'AnythingLLM' },
  { id: 'openwebui', label: 'Open WebUI' },
  { id: 'flowise', label: 'Flowise' },
  { id: 'n8n', label: 'n8n' },
  { id: 'omb', label: 'OpenMousBot' },
  { id: 'rakazo', label: 'Rakazo' },
  { id: 'herdr', label: 'Herdr' },
  { id: 'open-swarm', label: 'open-swarm' },
  { id: 'trueforge', label: 'TrueForge' },
  { id: 'octop', label: 'Tencent Octop' },
  { id: 'orca', label: 'Orca' },
]

const FALLBACK_LABELS: Record<string, string> = Object.fromEntries(
  FALLBACK_REMOTE_KINDS.map((kind) => [kind.id, kind.label]),
)

export function remoteKindLabel(id: string, kinds: RemoteKind[] = FALLBACK_REMOTE_KINDS): string {
  const rid = (id || '').trim().toLowerCase()
  const aliases: Record<string, string> = {
    openmausbot: 'omb',
    openmaus: 'omb',
    openmousbot: 'omb',
    openswarm: 'open-swarm',
    open_swarm: 'open-swarm',
    'tencent-octop': 'octop',
    tencentoctop: 'octop',
    tencent_octop: 'octop',
  }
  const resolved = aliases[rid] || rid
  const fromKinds = kinds.find((kind) => kind.id === resolved)?.label
  if (fromKinds) return fromKinds
  return FALLBACK_LABELS[resolved] || resolved
}

export function remoteKinds(response?: RemotesListResponse | null): RemoteKind[] {
  const listed = response?.kinds
  if (Array.isArray(listed) && listed.length > 0) {
    return listed.map((kind) => ({
      id: kind.id,
      label: kind.label || remoteKindLabel(kind.id),
    }))
  }
  return FALLBACK_REMOTE_KINDS
}

/**
 * Only remotes the user (or env) has added. Defaults / unused kinds stay out.
 */
export function configuredRemotes(
  response?: RemotesListResponse | RemoteConnection[] | null,
): RemoteConnection[] {
  if (!response) return []
  if (Array.isArray(response)) {
    return response.filter((remote) => Boolean(remote?.id))
  }
  if (Array.isArray(response.configured)) {
    return response.configured
  }
  return (response.data ?? []).filter((remote) => remote.source && remote.source !== 'default')
}

/** Only known Hermes gateway profile routes are sibling bots. Keep their exact
 * legacy IDs for routing/history/authentication; project a single connection.
 * No guessing from labels, IP alone, or a shared reverse proxy. */
type ProfileRow = {id:string;kind?:string;title:string;base_url?:string;label?:string}
function hermesGateway(row: ProfileRow) {
  if (row.kind !== 'hermes' || !row.base_url) return ''
  const route = row.base_url.match(/^https?:\/\/([^\s/?#@\\]+)\/p\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\/?$/i)
  if (!route || [...route[1]].some(character => character.charCodeAt(0) > 127)) return ''
  try {
    const url = new URL(row.base_url)
    return url.port === '0' ? '' : url.origin
  } catch {
    return ''
  }
}

export function hermesProfileConnection<T extends ProfileRow>(rows:readonly T[],id:string) {
  const row=rows.find(x=>x.id===id), gateway=row ? hermesGateway(row) : ''
  if(!gateway) return undefined
  const members=rows.filter(x=>hermesGateway(x)===gateway).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)
  if(members.length<2 || new Set(members.map(x=>new URL(x.base_url!).pathname.replace(/\/$/,''))).size!==members.length) return undefined
  return {gateway, anchor:members[0].id, members,
    title:'Hermes ('+new URL(gateway).host+')',
    options:members.map(x=>({id:x.id,label:(x.title||x.label||x.id).replace(/^Hermes\s+/i,'')||x.id}))}
}
export function preferredHermesProfile(connection:NonNullable<ReturnType<typeof hermesProfileConnection>>,active:string,remembered:string) {
  return [active,remembered,connection.anchor].find(id=>connection.members.some(row=>row.id===id))||connection.anchor
}
export function projectHermesConnections<T extends ProfileRow>(rows:readonly T[],choose?:(group:NonNullable<ReturnType<typeof hermesProfileConnection<T>>>)=>string):T[] {
  const seen=new Set<string>()
  return rows.flatMap(row=>{
    const group=hermesProfileConnection(rows,row.id)
    if(!group)return [row]
    if(seen.has(group.gateway)) return []
    seen.add(group.gateway)
    const chosen=group.members.find(x=>x.id===choose?.(group))||group.members[0]
    return [{...chosen,title:group.title,label:group.title}]
  })
}
/** One settings row per real connection; profiles have separate exact settings. */
export function groupedRemoteConnections(remotes: readonly RemoteConnection[]) {
  return projectHermesConnections(remotes).map(remote=>{
    const group=hermesProfileConnection(remotes,remote.id)
    return group ? {key:'hermes:'+group.gateway,label:group.title,remotes:group.members}
      : {key:'remote:'+remote.id,label:'',remotes:[remote]}
  })
}

/** Empty catalog vs remotes-exist-but-unbound. Never "No remotes" while remotes exist. */
export function remoteSelectPlaceholder(configuredCount: number, selectedId = ''): string {
  if (configuredCount === 0) return 'No remotes'
  // #1093 (5): the picker defaults — 'default' beats imperative 'Pick a …'.
  if (!selectedId) return 'default'
  return 'Remote'
}

/** Add-agent Remote tab: impls under kind=remote, never a parallel Herdr kind. */
export function addAgentRemoteImpls(
  response?: RemotesListResponse | null,
): RemoteKind[] {
  const listed = remoteKinds(response)
  const seen = new Set(listed.map((kind) => kind.id))
  const merged = [...listed]
  for (const fallback of FALLBACK_REMOTE_KINDS) {
    if (!seen.has(fallback.id)) {
      merged.push(fallback)
      seen.add(fallback.id)
    }
  }
  return merged
    .filter((kind) => !isOrcaKind(kind.id) && kind.id !== "openrig")
    .map((kind) => ({
      ...kind,
      kind: 'remote',
      impl: kind.impl || kind.id,
    }))
}

export function unusedRemoteKinds(
  response?: RemotesListResponse | null,
): RemoteKind[] {
  const used = new Set(configuredRemotes(response).map((remote) => remote.id))
  return remoteKinds(response).filter((kind) => kind.id === 'trueforge' || !used.has(kind.id))
}

export function remoteOptionLabel(remote: RemoteConnection, kinds?: RemoteKind[]): string {
  return remote.label || remoteKindLabel(remote.kind || remote.id, kinds)
}

export function isHerdrKind(id: string | undefined): boolean {
  return (id || '').trim().toLowerCase() === 'herdr'
}

export function isSendEligible(remote: {
  id?: string
  kind?: string
  capabilities?: { send?: boolean }
}): boolean {
  return !isOrcaKind(remote.kind?.trim() || remote.id) && !isHerdrKind(remote.kind?.trim() || remote.id) && !isOpenRigKind(remote.kind?.trim() || remote.id) && remote.capabilities?.send !== false
}

/** Native Herdr offers its own terminal view, never a generic message transport. */
export function isHerdrNativeEligible(remote:{id?:string;kind?:string;capabilities?:{list?:boolean;send?:boolean}}):boolean {
  return isHerdrKind(remote.kind?.trim()||remote.id) && remote.capabilities?.list!==false
}
export function isOpenRigKind(id: string | undefined): boolean {
  return /^openrig(?:[-_][a-z0-9_-]+)?$/.test((id || '').trim().toLowerCase())
}

/** A native queue may be opened but must never become a generic chat target. */
export function isRemoteOpenEligible(remote:{id?:string;kind?:string;capabilities?:{list?:boolean;send?:boolean;native_queue?:boolean}}):boolean {
  return isSendEligible(remote)||isHerdrNativeEligible(remote)
    || (isOpenRigKind(remote.kind?.trim() || remote.id) && remote.capabilities?.native_queue === true)
}

export function isOrcaKind(id: string | undefined): boolean {
  const normalized = (id || '').trim().toLowerCase()
  return normalized === 'orca' || normalized === 'orca-ade' || normalized === 'orca_ade' || normalized === 'orca-ide'
}

export function herdrLocationLabel(remote: Pick<RemoteConnection, 'herdr_mode' | 'transport' | 'ssh_host' | 'ssh_user' | 'ssh_port' | 'base_url'>): string {
  const mode = remote.herdr_mode || remote.transport
  if (mode === 'ssh' && remote.ssh_host && remote.ssh_user) {
    const port = remote.ssh_port && remote.ssh_port !== 22 ? `:${remote.ssh_port}` : ''
    return `SSH ${remote.ssh_user}@${remote.ssh_host}${port}`
  }
  if (mode === 'ssh') return 'Remote Herdr (SSH — host/user missing)'
  return remote.base_url || 'Local Herdr (no SSH)'
}
