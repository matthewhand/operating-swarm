import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { apiGet, apiPatch, isAuthError } from '../../../lib/api/client'
import { Pencil } from 'lucide-react'
import { useOptionalToast } from '../../../components/DaisyUI'
import { fetchAgentDesktopPool, fetchDesktopPoolDesktops } from '../../../lib/desktopPool'
import { parseVoiceBind } from '../../../lib/agentVoiceBind'
import AgentAvatar from '../../../components/AgentAvatar'
import AgentDesktopPoolPicker from '../../../components/AgentDesktopPoolPicker'
import { ProfileRoutines } from './ProfileRoutines'
import { useDraftPrincipal } from '../usePerAgentDraft'
import type { ChatMessage } from '../chatMessages'
import { ActivityWithFeed, type ActivityTarget, type OpenActivityContext } from './ActivityPanel'
import { InlineEditText } from '../../../components/InlineEditText'
import { loadAgentEdit, saveAgentEdit } from '../../../lib/agentEdits'
import { FOLDER_FORMAT_ERROR, isValidFolderPath } from '../../../lib/agentFolder'
import { SUPPORT_AGENT_ID } from '../../../lib/supportAgent'
import {
  fetchAgentProfile, MAX_DISPLAY_NAME, primarySeatDisplayName, saveAgentProfile, useAgentProfile,
} from '../../../lib/agentProfile'

export interface AgentDockIdentity {
  name: string
  roleLabel?: string
  roleId?: string
  faceId?: string
  faceSrc?: string
  editableId?: string
  desktopPool?: boolean
  routines?: boolean
  ideas?: boolean
  signInHref?: string
  openDesktopPool?: () => void
  workspaceEditable?: boolean
  editAvatar?: () => void
  editSpeech?: () => void
  activitySupported?: boolean
  activity?: { conversationId: string; messages: ChatMessage[] }
}

export function AgentDockHeader({ identity }: { identity: AgentDockIdentity }) {
  const { name, faceId, faceSrc, editableId, editAvatar } = identity
  const profile = useAgentProfile(editableId)
  useEffect(() => {
    if (editableId) void fetchAgentProfile(editableId)
  }, [editableId])
  const selectedName = profile.display_name || name
  const displayName = editableId === SUPPORT_AGENT_ID
    ? primarySeatDisplayName(selectedName, 'primary')
    : selectedName
  const face = <AgentAvatar agentId={faceId} role={identity.roleId} src={faceSrc} size="xl" alt="" />
  return (
    <div className="os-agent-dock-identity">
      {editAvatar ? <button type="button" className="os-agent-dock-avatar" onClick={editAvatar}
        aria-label="Edit avatar" title="Edit avatar">{face}<Pencil size={16} aria-hidden /></button> : face}
      {editableId ? (
        <InlineEditText className="os-agent-dock-name" label="Agent name" testId="dock-agent-name"
          maxLength={MAX_DISPLAY_NAME} value={displayName}
          onSave={async displayName => {
            const saved = await saveAgentProfile(editableId, { display_name: displayName })
            saveAgentEdit(editableId, { name: saved.display_name })
          }} />
      ) : <h2>{displayName}</h2>}
      {identity.roleLabel && <span className="text-xs font-medium">{identity.roleLabel}</span>}
    </div>
  )
}

type RuntimeInstruction = { supported: false } | {
  supported: true; instruction: string; max_length: number
}
function isRuntimeInstruction(value: RuntimeInstruction | undefined): value is Extract<RuntimeInstruction, {supported: true}> {
  return value?.supported === true && 'instruction' in value && 'max_length' in value
}

function AboutDescription({ agentId, signInHref }: { agentId: string; signInHref?: string }) {
  const path = `/v1/agents/${encodeURIComponent(agentId)}/runtime-instruction/`
  const cache = useQueryClient()
  const toast = useOptionalToast()
  const lastNotice = useRef(0)
  const principal = useDraftPrincipal()
  const key = ['runtime-instruction', principal, agentId]
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }): Promise<RuntimeInstruction> => {
      const result = await apiGet<RuntimeInstruction>(path, { signal, credential: 'session' })
      if (result?.supported === false) return result
      if (result?.supported !== true || typeof result.instruction !== 'string' || !Number.isSafeInteger(result.max_length) || result.max_length <= 0) {
        throw new Error('Description response could not be verified.')
      }
      return result
    },
    retry: false,
  })
  const error = query.error
  const permissionDenied = isAuthError(error)
  useEffect(() => {
    if (error && lastNotice.current !== query.errorUpdatedAt) {
      lastNotice.current = query.errorUpdatedAt
      toast?.error('Description unavailable', permissionDenied
        ? 'Sign in as a host operator to edit this agent’s description.'
        : 'Try loading this agent’s description again.')
    }
  }, [query.errorUpdatedAt, error, permissionDenied, toast])
  // Profile-only storefront text is still editable in complete agent
  // configuration. It is not a behaviour instruction and does not belong in
  // the quick dock’s single instruction field.
  if (!query.isError && query.data?.supported === false) return null
  const runtime = !query.isError && isRuntimeInstruction(query.data) ? query.data : undefined
  return <section aria-label="About">
    <h3>About</h3>
    {query.isPending ? <p role="status">Loading description…</p>
      : query.isError || !runtime ? permissionDenied && signInHref
        ? <a className="os-profile-setting-action" href={signInHref}>Sign in to edit description</a>
        : <button type="button" className="os-profile-setting-action" onClick={() => void query.refetch()}>Retry description</button>
      : <InlineEditText label="Description" testId="dock-system-instruction" maxLength={runtime.max_length}
        multiline allowEmpty value={runtime.instruction} placeholder="Add a description to control the bot’s behaviour."
        hint="Appended to this agent’s built-in system instructions."
        onSave={async next => {
          try {
            const result = await apiPatch<{ instruction: string }>(path, { instruction: next }, { credential: 'session' })
            if (typeof result.instruction !== 'string') throw new Error('Description save could not be verified.')
            cache.setQueryData<RuntimeInstruction>(key, () => ({ supported: true, instruction: result.instruction, max_length: runtime.max_length } as const))
          } catch (failure) {
            const detail = isAuthError(failure) ? 'Sign in as a host operator, then retry.' : 'Your edit is still here. Try saving it again.'
            toast?.error('Could not save description', detail)
            throw new Error(detail)
          }
        }} />}
  </section>
}

export function AgentDockSettings({ identity }: { identity: AgentDockIdentity }) {
  const { editableId, signInHref } = identity
  const [computerOpen, setComputerOpen] = useState(false)
  const principal = useDraftPrincipal()
  const toast = useOptionalToast()
  const noticed = useRef({ pool: 0, inventory: 0, speech: 0 })
  const pool = useQuery({
    queryKey: ['agent-desktop-pool', principal, editableId],
    enabled: Boolean(editableId && identity.desktopPool),
    queryFn: async () => {
      const result = await fetchAgentDesktopPool(editableId!)
      if (result?.agent_id !== editableId || !['off','fixed','auto'].includes(result.desktop_pool?.mode)
        || !Array.isArray(result.desktop_pool?.desktop_ids)) throw new Error('Desktop Pool assignment could not be verified.')
      return result
    },
    retry: false,
  })
  const mode = pool.isError ? undefined : pool.data?.desktop_pool.mode
  const poolRestricted = isAuthError(pool.error)
  const inventory = useQuery({
    queryKey: ['desktop-pool-desktops', principal, editableId],
    enabled: Boolean(editableId && identity.desktopPool && mode && mode !== 'off'),
    queryFn: () => fetchDesktopPoolDesktops(editableId),
    retry: false,
  })
  const desktops = inventory.data?.desktops
  const available = !inventory.isError && Array.isArray(desktops) ? desktops.filter(desktop =>
    desktop.status === 'available' &&
    (mode !== 'fixed' || pool.data?.desktop_pool.desktop_ids.includes(desktop.id)),
  ).length : null
  const speech = useQuery({
    queryKey: ['profile-speech-settings', principal, editableId],
    enabled: Boolean(editableId && identity.editSpeech),
    queryFn: async () => {
      const settings = await apiGet<{ agent_id: string }>(
        '/v1/agents/' + encodeURIComponent(editableId!) + '/settings/',
      )
      if (settings.agent_id !== editableId) throw Error('Speech settings identity mismatch')
      return parseVoiceBind(settings)
    },
    staleTime: 0,
    retry: false,
  })
  useEffect(() => {
    const events = [
      ['pool', pool, 'Desktop assignment unavailable'],
      ['inventory', inventory, 'Desktop availability unavailable'],
      ['speech', speech, 'Voice settings unavailable'],
    ] as const
    for (const [name, query, title] of events) {
      if (query.error && noticed.current[name] !== query.errorUpdatedAt) {
        noticed.current[name] = query.errorUpdatedAt
        toast?.error(title, isAuthError(query.error) ? 'Sign in with host access to manage this setting.' : 'Retry to load the current setting.')
      }
    }
  }, [pool.error, pool.errorUpdatedAt, inventory.error, inventory.errorUpdatedAt, speech.error, speech.errorUpdatedAt, toast])
  return <div className="os-agent-dock-settings">
    {editableId && <AboutDescription key={editableId} agentId={editableId} signInHref={signInHref} />}
    {editableId && identity.desktopPool && <section aria-label="Computer">
      <h3>Computer</h3>
      {pool.isPending ? <p role="status">Checking assignment…</p>
        : poolRestricted && signInHref ? <a className="os-profile-setting-action" href={signInHref}>Sign in to manage desktops</a>
        : pool.isError || !mode ? <>
          <button type="button" className="os-profile-setting-action" onClick={() => void pool.refetch()}>Retry assignment</button>
          {identity.openDesktopPool && <button type="button" className="os-profile-setting-action" onClick={identity.openDesktopPool}>Open Desktop Pool settings</button>}
        </> : <>
          {mode !== 'off' && <p>{mode === 'fixed' ? 'Fixed assignment' : 'Automatic assignment'}{available === null ? '' : ' · ' + available + ' reported available'}</p>}
          {inventory.isError && <button type="button" className="os-profile-setting-action" onClick={() => void inventory.refetch()}>Retry availability</button>}
          <details onToggle={event => setComputerOpen(event.currentTarget.open)}>
            <summary>{mode === 'off' ? 'Assign a desktop' : 'Manage Desktop Pool assignment'}</summary>
            <p>Assignment does not grant active control. Saving Fixed or Auto removes this agent’s direct desktop-x11 grants.</p>
            <AgentDesktopPoolPicker agentId={editableId} active={computerOpen} queryScope={principal} />
            {identity.openDesktopPool && <button type="button" className="os-profile-setting-action" onClick={identity.openDesktopPool}>Open Desktop Pool settings</button>}
          </details>
        </>}
    </section>}
    {identity.editSpeech && <section aria-label="Speech playback">
      <h3>Speech playback</h3>
      {speech.isPending ? <p role="status">Checking configured voice…</p>
        : speech.isError ? isAuthError(speech.error) && signInHref
          ? <a className="os-profile-setting-action" href={signInHref}>Sign in to manage voice</a>
          : <button type="button" className="os-profile-setting-action" onClick={() => void speech.refetch()}>Retry voice settings</button>
        : <>
          {(speech.data?.speech_mode === 'inherit' || speech.data?.tts_voice) && <p>{speech.data.speech_mode === 'inherit' ? 'Workspace voice' : speech.data.tts_voice}</p>}
          <button type="button" className="os-profile-setting-action" onClick={identity.editSpeech}>{speech.data?.speech_mode === 'inherit' || speech.data?.tts_voice ? 'Change playback voice' : 'Choose playback voice'}</button>
        </>}
    </section>}
  </div>
}

export function AgentDockRoutines({ identity }: { identity: AgentDockIdentity }) {
  const agent = identity.editableId
  if (!agent) return null
  const conversation = identity.activity?.conversationId
  return <div className="os-agent-dock-settings">
    <ProfileRoutines key={JSON.stringify([agent, conversation])}
      agent={agent} agentName={identity.name} conversation={conversation} signInHref={identity.signInHref} />
  </div>
}

export function AgentDockWorkspace({ agentId }: { agentId: string }) {
  const [saved, setSaved] = useState(() => loadAgentEdit(agentId).folder ?? '')
  const [folder, setFolder] = useState(saved)
  const invalid = Boolean(folder.trim() && !isValidFolderPath(folder))
  return (
    <form onSubmit={(event) => {
      event.preventDefault()
      if (invalid) return
      saveAgentEdit(agentId, { folder: folder.trim() })
      setSaved(folder.trim())
      setFolder(folder.trim())
    }}>
      <label className="form-control block">
        <span>Working folder</span>
        <input className="input input-sm input-bordered w-full" type="text"
          aria-label="Working folder" aria-invalid={invalid || undefined}
          data-testid="agent-identity-workspace" placeholder="/path/to/project"
          value={folder} onChange={event => setFolder(event.target.value)} />
      </label>
      {invalid && <small role="alert">{FOLDER_FORMAT_ERROR}</small>}
      <button type="submit" disabled={invalid || folder.trim() === saved}>Save folder</button>
    </form>
  )
}

export function AgentDockActivity({ identity, openMessage, selectedJob, openContext, openRoutine }: { identity: AgentDockIdentity; openMessage?:(key:string)=>void; selectedJob?:string; openContext?:OpenActivityContext; openRoutine?:(target:ActivityTarget)=>void }) {
  const activity=identity.activity
  if (identity.activitySupported && identity.editableId) return <ActivityWithFeed key={identity.editableId+':'+(activity?.conversationId??'')}
    agent={identity.editableId} conversation={activity?.conversationId??''} messages={activity?.messages??[]} openMessage={openMessage} selectedJob={selectedJob} openContext={openContext} openRoutine={openRoutine}/>
  return null // Unsupported providers have no generic Activity surface.
}
