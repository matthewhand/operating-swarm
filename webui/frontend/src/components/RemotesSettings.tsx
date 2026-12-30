import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { ReactElement } from 'react'
import { filterRemoteSessionRows, remoteAgentsFromOperate, remoteListsSessions, sessionsFromOperateResult } from '../lib/remoteSessions'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Plus, Server } from 'lucide-react'
import { Alert, Button, Input, Select, Textarea, useToast } from './DaisyUI'
import {
  addRemote,
  fetchRemoteRoutines,
  OPERATE_LIST_TIMEOUT_MS,
  OPERATE_SEND_TIMEOUT_MS,
  operateRemote,
  patchRemote,
  probeRemoteHealth,
  testRemoteCandidate,
  type RemoteConnection,
  type RemoteHealthResult,
  type RemoteKind,
  type RemoteOperateResult,
  type RemoteRoutine,
} from '../lib/api'
import { isOpenMousBotKind, OPENMOUSBOT_LABEL, remoteKindLabel } from '../lib/remoteKinds'
import { herdrLocationLabel, isHerdrKind, isOrcaKind, isSendEligible } from '../lib/remotes'
import OpenMousBotThreads from './OpenMousBotThreads'
import OrcaChat from './OrcaChat'

export const REMOTES_QUERY_KEY = ['remotes-list'] as const

/**
 * #494 scope 3 — the "i" affordance next to the API-key story: names the env
 * var this seat reads, whether it is currently set, and the *actual*
 * precedence relationship from provenance (env does not blanket-override).
 * Also corrects the standing misconception: this field takes an env-var NAME,
 * never a literal key (persist_remote refuses plaintext).
 */
export function ApiKeyInfo({ remote }: { remote: RemoteConnection }): ReactElement {
  const [open, setOpen] = useState(false)
  const envVar = remote.api_key_env || ''
  const badge = remote.provenance?.api_key
  const badgeLine = badge?.label || ''
  return (
    <div className="mt-1">
      <button
        type="button"
        className="btn btn-ghost btn-xs px-1 gap-1 text-base-content/60"
        data-testid="remote-api-key-info-toggle"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
        How API keys work here
      </button>
      {open ? (
        <div
          className="mt-1 rounded-box bg-base-200/60 p-2 text-xs leading-relaxed text-base-content/80"
          data-testid="remote-api-key-info"
        >
          <p>
            Auth reads the environment variable{' '}
            {envVar ? (
              <code className="rounded bg-base-300 px-1">{envVar}</code>
            ) : (
              'named in the API key env field'
            )}
            {remote.api_key_set ? ' — currently set.' : ' — currently not set.'}
          </p>
          {badgeLine ? (
            <p className="mt-1">Precedence: {badgeLine}.</p>
          ) : (
            <p className="mt-1">
              Precedence: the stored env-var name is used unless an override forces
              the environment value (see the badge on each field).
            </p>
          )}
          <p className="mt-1">
            This field takes an env var <strong>name</strong> (or{' '}
            <code className="rounded bg-base-300 px-1">${'{{PLACEHOLDER}}'}</code>) — a literal key
            can never be stored here. Export the variable on this host, then retry.
          </p>
        </div>
      ) : null}
    </div>
  )
}

export function configuredRemoteSection(id: string): `remotes-${string}` {
  return `remotes-${id}`
}

export function EmptyRemotesPane({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-lg font-semibold">Remotes</h4>
        <p className="mt-1 text-sm text-base-content/70">
          No remotes configured. Add a kind to health-check it, list its bots,
          and send a message. Unused kinds stay out of this list.
        </p>
      </div>
      <Button type="button" variant="primary" size="sm" onClick={onAdd}>
        <Plus className="h-4 w-4" aria-hidden="true" />
        Add remote
      </Button>
    </div>
  )
}

export function AddRemoteForm({
  kinds,
  onAdded,
}: {
  kinds: RemoteKind[]
  onAdded: (remote: RemoteConnection) => void
}) {
  const { success, error } = useToast()
  const queryClient = useQueryClient()
  const options = kinds.length
    ? kinds
    : [
        { id: 'hermes', label: 'Hermes' },
        { id: 'omb', label: OPENMOUSBOT_LABEL },
        { id: 'rakazo', label: 'Rakazo' },
        { id: 'herdr', label: 'Herdr' },
      ]
  const [kind, setKind] = useState(options[0]?.id ?? 'omb')
  const [remoteId, setRemoteId] = useState('')
  const [title, setTitle] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKeyEnv, setApiKeyEnv] = useState('')
  const [herdrMode, setHerdrMode] = useState<'local' | 'ssh'>('local')
  const [sshTarget, setSshTarget] = useState('')
  const [sshIdentityEnv, setSshIdentityEnv] = useState('')
  const [sshAgent, setSshAgent] = useState(true)
  const herdr = isHerdrKind(kind)
  const orca = isOrcaKind(kind)

  const addMutation = useMutation({
    mutationFn: () =>
      addRemote({
        kind,
        ...(remoteId.trim() ? { id: remoteId.trim() } : {}),
        // #503: an optional human name makes two instances of one kind
        // distinguishable in the picker/rail without editing config JSON.
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(orca
          ? {}
          : herdr
          ? {
              herdr_mode: herdrMode,
              ...(herdrMode === 'local' && baseUrl.trim() ? { base_url: baseUrl.trim() } : {}),
              ...(herdrMode === 'ssh'
                ? {
                    ssh_target: sshTarget.trim(),
                    ...(sshIdentityEnv.trim() ? { ssh_identity_env: sshIdentityEnv.trim() } : {}),
                    ssh_agent: sshAgent,
                  }
                : {}),
            }
          : {
              base_url: baseUrl.trim(),
              api_key_env: apiKeyEnv.trim() || undefined,
            }),
      }),
    onSuccess: (remote) => {
      queryClient.setQueryData(REMOTES_QUERY_KEY, (prev: { object?: string; kinds?: RemoteKind[]; configured?: RemoteConnection[]; data?: RemoteConnection[] } | undefined) => {
        const kinds = prev?.kinds ?? []
        const data = [...(prev?.data ?? []).filter((row) => row.id !== remote.id), remote]
        const configured = Array.isArray(prev?.configured)
          ? [...prev.configured.filter((row) => row.id !== remote.id), remote]
          : undefined
        return {
          object: 'list' as const,
          kinds,
          ...(configured ? { configured } : {}),
          data,
        }
      })
      queryClient.invalidateQueries({ queryKey: REMOTES_QUERY_KEY })
      success('Remote added', remoteKindLabel(remote.id, remote.label))
      onAdded(remote)
    },
    onError: (err: Error) => {
      error('Could not add remote', err.message)
    },
  })

  const [testResult, setTestResult] = useState<RemoteHealthResult | null>(null)
  const [isTesting, setIsTesting] = useState(false)
  const mountedRef = useRef(true)
  const testSeqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      testSeqRef.current += 1
    }
  }, [])

  useEffect(() => {
    testSeqRef.current += 1
    setTestResult(null)
    setIsTesting(false)
  }, [kind, remoteId, baseUrl, apiKeyEnv, herdrMode, sshTarget, sshIdentityEnv, sshAgent])

  const handleTestConnection = async () => {
    const seq = ++testSeqRef.current
    setIsTesting(true)
    setTestResult(null)
    try {
      const res = await testRemoteCandidate({
        kind,
        id: remoteId.trim() || undefined,
        ...(orca
          ? {}
          : {
              base_url: baseUrl.trim() || undefined,
              api_key_env: apiKeyEnv.trim() || undefined,
            }),
        herdr_mode: herdr ? herdrMode : undefined,
        ssh_target: herdr && herdrMode === 'ssh' ? sshTarget.trim() : undefined,
        ssh_identity_env: herdr && herdrMode === 'ssh' && sshIdentityEnv.trim() ? sshIdentityEnv.trim() : undefined,
        ssh_agent: herdr && herdrMode === 'ssh' ? sshAgent : undefined,
      })
      if (!mountedRef.current || seq !== testSeqRef.current) return
      setTestResult(res)
      if (res.ok) {
        success('Connection test passed', res.detail || `${res.latency_ms ?? 0}ms latency`)
      } else {
        error('Connection test failed', res.detail || 'Endpoint unreachable')
      }
    } catch (err) {
      if (!mountedRef.current || seq !== testSeqRef.current) return
      const msg = err instanceof Error ? err.message : String(err)
      setTestResult({
        remote: remoteId.trim() || kind,
        ok: false,
        state: 'DOWN',
        detail: msg,
      })
      error('Connection test error', msg)
    } finally {
      if (mountedRef.current && seq === testSeqRef.current) {
        setIsTesting(false)
      }
    }
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    addMutation.mutate()
  }

  return (
    <form className="space-y-4" onSubmit={handleSubmit}>
      <div>
        <h4 className="text-lg font-semibold">Add remote</h4>
        <p className="mt-1 text-sm text-base-content/70">
          {herdr
            ? 'Herdr is SSH-shaped — not an HTTP remote like OpenMousBot, Hermes, or Rakazo. Local talks to Herdr on this host (no SSH). Remote SSHs to that Herdr host, then uses Herdr’s CLIs there.'
            : orca
            ? 'Swarm uses the host-resolved orca-ide CLI for read-only inventory. Chat access requires a local chat assigned to your account.'
            : 'Pick a kind, then enter a base URL and an optional api-key-env name (placeholder only — never paste a token).'}
        </p>
      </div>
      <Select
        label="Kind"
        name="remote-kind"
        value={kind}
        onChange={(event) => setKind(event.target.value)}
        required
      >
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {remoteKindLabel(option.id, option.label)}
          </option>
        ))}
      </Select>
      <Input
        label="Remote ID (optional)"
        name="remote-id"
        value={remoteId}
        onChange={(event) => setRemoteId(event.target.value)}
        placeholder={kind === 'trueforge' ? 'e.g. trueforge_prod (defaults to kind)' : 'Defaults to kind'}
        autoComplete="off"
        spellCheck={false}
      />
      {herdr ? (
        <>
          <Select
            label="Herdr location"
            name="herdr-mode"
            value={herdrMode}
            onChange={(event) => setHerdrMode(event.target.value === 'ssh' ? 'ssh' : 'local')}
          >
            <option value="local">Local Herdr (this host, no SSH)</option>
            <option value="ssh">Remote Herdr (SSH to Herdr host)</option>
          </Select>
          {herdrMode === 'local' ? (
            <Input
              label="Local URL (optional)"
              name="remote-base-url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="http://127.0.0.1 — only if you chose localhost"
              autoComplete="off"
              spellCheck={false}
            />
          ) : (
            <>
              <Input
                label="Remote target"
                name="herdr-ssh-target"
                value={sshTarget}
                onChange={(event) => setSshTarget(event.target.value)}
                placeholder="user@host:port, ssh://user@host:port, or plain host"
                autoComplete="off"
                spellCheck={false}
                required
              />
              <details className="rounded-box border border-base-300 px-3 py-2">
                <summary className="cursor-pointer select-none text-sm text-base-content/70">
                  Advanced SSH options
                </summary>
                <div className="mt-2 flex flex-col gap-2">
                  <Input
                    label="SSH identity env (optional)"
                    name="herdr-ssh-identity-env"
                    value={sshIdentityEnv}
                    onChange={(event) => setSshIdentityEnv(event.target.value)}
                    placeholder="HERDR_SSH_IDENTITY"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="checkbox checkbox-sm"
                      name="herdr-ssh-agent"
                      checked={sshAgent}
                      onChange={(event) => setSshAgent(event.target.checked)}
                    />
                    Use SSH agent
                  </label>
                </div>
              </details>
            </>
          )}
        </>
      ) : orca ? (
        <Input
          label="Name (optional)"
          name="remote-title"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="e.g. Local Orca"
          autoComplete="off"
          spellCheck={false}
        />
      ) : (
        <>
          <Input
            label="Name (optional)"
            name="remote-title"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            placeholder="e.g. Forge B — shown in pickers when you run two of a kind"
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            label="Base URL"
            name="remote-base-url"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            placeholder="http://127.0.0.1:9"
            autoComplete="off"
            spellCheck={false}
            required
          />
          <Input
            label="API key env (optional)"
            name="remote-api-key-env"
            value={apiKeyEnv}
            onChange={(event) => setApiKeyEnv(event.target.value)}
            placeholder="OMB_API_KEY"
            autoComplete="off"
            spellCheck={false}
          />
        </>
      )}
      {testResult && (
        <Alert
          type={testResult.ok ? 'success' : 'warning'}
          icon={<AlertCircle className="h-5 w-5" />}
          className="text-xs"
        >
          <div className="flex flex-col gap-0.5">
            <span className="font-semibold">
              {testResult.state || (testResult.ok ? 'UP' : 'DOWN')}
              {typeof testResult.latency_ms === 'number' ? ` (${testResult.latency_ms}ms)` : ''}
            </span>
            <span>{testResult.detail}</span>
          </div>
        </Alert>
      )}
      <div className="flex items-center gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={isTesting}
          disabled={isTesting || addMutation.isPending}
          onClick={handleTestConnection}
        >
          Test connection
        </Button>
        <Button type="submit" variant="primary" size="sm" loading={addMutation.isPending}>
          Add remote
        </Button>
      </div>
    </form>
  )
}

export function botsFromOperate(result: RemoteOperateResult | undefined, kind = ''): Array<{ id: string; name?: string }> {
  if (!result?.data) return []
  if (kind.trim().toLowerCase() === 'rakazo') {
    const rakazoRows = remoteAgentsFromOperate(result.data, 'rakazo')
    if (rakazoRows.length > 0) {
      return rakazoRows.map((row) => ({ id: row.id, name: row.label }))
    }
  }
  const sessions = sessionsFromOperateResult(result)
  if (sessions.length > 0) {
    return sessions.map((row) => ({ id: row.id, name: row.title }))
  }
  const raw = result.data
  let list: unknown = raw
  if (raw && typeof raw === 'object') {
    if ('bots' in raw) {
      list = (raw as { bots: unknown }).bots
    } else if ('members' in raw) {
      list = (raw as { members: unknown }).members
    } else if ('agents' in raw) {
      list = (raw as { agents: unknown }).agents
    } else if ('sessions' in raw) {
      list = (raw as { sessions: unknown }).sessions
    } else if ('data' in raw) {
      const d = (raw as { data: unknown }).data
      if (Array.isArray(d)) {
        list = d
      } else if (d && typeof d === 'object' && 'bots' in d) {
        list = (d as { bots: unknown }).bots
      } else if (d && typeof d === 'object' && 'sessions' in d) {
        list = (d as { sessions: unknown }).sessions
      }
    }
  }
  if (!Array.isArray(list)) return []
  return list
    .map((item) => {
      if (typeof item === 'string') return { id: item }
      if (item && typeof item === 'object') {
        const rec = item as { id?: unknown; name?: unknown; title?: unknown }
        const label =
          rec.name != null ? String(rec.name) : rec.title != null ? String(rec.title) : undefined
        const id = rec.id != null ? String(rec.id) : label || ''
        if (!id) return null
        return { id, name: label }
      }
      return null
    })
    .filter((item): item is { id: string; name?: string } => Boolean(item?.id))
}

export function humanizeCron(cron: string): string {
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return cron

  const [min, hour, dom, mon, dow] = parts

  if (cron === '* * * * *') return 'Every minute'
  if (min.startsWith('*/') && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${min.slice(2)} minutes`
  }
  if (min === '0' && hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    return 'Every hour'
  }
  if (min === '0' && hour.startsWith('*/') && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${hour.slice(2)} hours`
  }
  if (dom === '*' && mon === '*') {
    const pad = (v: string) => v.padStart(2, '0')
    const timeStr = `${pad(hour)}:${pad(min)}`
    if (dow === '*') return `Daily at ${timeStr}`
    if (dow === '1-5') return `Weekdays at ${timeStr}`
    if (dow === '0,6' || dow === '6,0' || dow === '6-0' || dow === '0-1') return `Weekends at ${timeStr}`
    const dayNames: Record<string, string> = {
      '0': 'Sunday',
      '1': 'Monday',
      '2': 'Tuesday',
      '3': 'Wednesday',
      '4': 'Thursday',
      '5': 'Friday',
      '6': 'Saturday',
      '7': 'Sunday',
    }
    if (dayNames[dow]) return `Every ${dayNames[dow]} at ${timeStr}`
  }

  return cron
}

export function RemoteOperatePane({ remote,connectionOnly=false,canConfigure=true }: { remote: RemoteConnection;connectionOnly?:boolean;canConfigure?:boolean }) {
  const { error, success } = useToast()
  const queryClient = useQueryClient()
  const label = remoteKindLabel(remote.id, remote.label || remote.title)
  // #503: null = form closed; string = the draft being edited.
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const renameMutation = useMutation({
    mutationFn: () => patchRemote(remote.id, { title: nameDraft?.trim() ?? '' }),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: REMOTES_QUERY_KEY })
      setNameDraft(null)
      success('Instance renamed', remoteKindLabel(updated.id, updated.label || updated.title))
    },
    onError: (err: Error) => {
      error('Rename failed', err.message)
    },
  })
  const [connectionDraft,setConnectionDraft]=useState<{base_url:string;api_key_env:string}|null>(null)
  const configureMutation=useMutation({
    mutationFn:()=>patchRemote(remote.id,{
      ...connectionDraft && connectionDraft.base_url!==remote.base_url ? {base_url:connectionDraft.base_url.trim()}:{},
      ...connectionDraft && connectionDraft.api_key_env!==(remote.api_key_env||'') ? {api_key_env:connectionDraft.api_key_env.trim()}:{},
    }),
    onSuccess:()=>{setConnectionDraft(null);void queryClient.invalidateQueries({queryKey:REMOTES_QUERY_KEY});void queryClient.invalidateQueries({queryKey:['configured-remotes']});success('Connection saved','')},
    onError:(err:Error)=>error('Could not save connection',err.message),
  })
  const isOmb = isOpenMousBotKind(remote.kind || '') || isOpenMousBotKind(remote.id)
  const isHerdr = isHerdrKind(remote.kind?.trim() || remote.id)
  const isOrca = isOrcaKind(remote.kind || remote.id)
  const canList = !connectionOnly && remote.capabilities?.list !== false
  const canSend = isSendEligible(remote)
  const remoteKind = remote.kind || remote.id
  const diagnosticUnavailable = ['trueforge', 'openmuse'].includes(remoteKind)
  const isSessionsRemote = remoteListsSessions(remote)
  const requiresListedTarget = isSessionsRemote || isOmb
  // #453 follow-up, browser-verified on the LAN app: switching the Remote
  // picker reused this component instance (same element type, same position),
  // so `listed`, `botId`, and the target adopted from them survived the switch.
  // The Herdr pane inherited OpenMousBot's 20 bots and auto-filled its target
  // with an OMB bot UUID — a target no Herdr pane can accept. SettingsSheet now
  // keys the pane by remote id, and these checks keep a late or mismatched
  // response out of the pane regardless: a target list from one remote is never
  // a valid target for another.
  const belongsHere = (result: { remote?: string }) => result.remote === remote.id
  const hasRoutines = !connectionOnly && Boolean(remote.capabilities?.routines)
  const [health, setHealth] = useState<RemoteHealthResult | null>(null)
  const [listed, setListed] = useState<RemoteOperateResult | null>(null)
  const [sent, setSent] = useState<RemoteOperateResult | null>(null)
  const [botId, setBotId] = useState('')
  const [nativeLocked, setNativeLocked] = useState(false)
  // A draft belongs to the recipient it was written for, even after
  // refreshing a roster or returning from another bot.
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draftKey = JSON.stringify([remote.id, botId.trim()])
  const prompt = drafts[draftKey] ?? ''
  const setPrompt = (text: string) => setDrafts(previous => ({ ...previous, [draftKey]: text }))
  const selectBot = (id: string) => {
    setBotId(id)
    setSent(null)
  }
  const [sessionQuery, setSessionQuery] = useState('')

  const routinesQuery = useQuery({
    queryKey: ['remote-routines', remote.id],
    queryFn: () => fetchRemoteRoutines(remote.id),
    enabled: hasRoutines && health?.state !== 'DOWN',
    staleTime: 10_000,
  })

  const healthMutation = useMutation({
    mutationFn: () => probeRemoteHealth(remote.id),
    onSuccess: (result) => {
      if (belongsHere(result)) setHealth(result)
    },
    onError: (err: Error) => {
      setHealth({
        remote: remote.id,
        ok: false,
        state: 'DOWN',
        detail: err.message || 'health probe failed',
      })
    },
  })

  const listMutation = useMutation({
    mutationFn: () => isHerdr ? operateRemote(remote.id,{op:'herdr-native-catalog',machine_id:'local'},{timeoutMs:OPERATE_LIST_TIMEOUT_MS}) : operateRemote(remote.id, { op: 'list' }, { timeoutMs: OPERATE_LIST_TIMEOUT_MS }),
    onSuccess: (result) => {
      if (!belongsHere(result)) return
      setListed(result)
    },
    onError: (err: Error) => {
      setListed({
        remote: remote.id,
        op: 'list',
        ok: false,
        detail: err.message || 'list failed',
      })
    },
  })

  const autoListedRef = useRef(false)
  useEffect(() => {
    if (!canList || autoListedRef.current) return
    autoListedRef.current = true
    listMutation.mutate()
    // Mount-only. Depending on the mutation identity would re-list on every
    // render, and the ref already makes this idempotent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sendMutation = useMutation({
    mutationFn: () =>
      operateRemote(
        remote.id,
        {
          op: remoteKind === 'hermes' ? 'diagnostic-send' : 'send',
          prompt: prompt.trim(),
          target: botId.trim(),
          session_id: botId.trim() || undefined,
        },
        { timeoutMs: OPERATE_SEND_TIMEOUT_MS },
      ),
    onSuccess: (result) => {
      if (belongsHere(result)) setSent(result)
    },
    onError: (err: Error) => {
      error('Send failed', err.message)
      setSent({
        remote: remote.id,
        op: 'send',
        ok: false,
        detail: err.message || 'send failed',
      })
    },
  })

  const bots = useMemo(() => botsFromOperate(listed ?? undefined, remote.kind || remote.id), [listed, remote.kind, remote.id])
  const herdrMachines = isHerdr && listed?.ok && listed.remote===remote.id && listed.data && typeof listed.data==='object' && Array.isArray((listed.data as {machines?:unknown}).machines) ? (listed.data as {machines:{id:string;label:string}[]}).machines : []
  const validTarget = Boolean(botId.trim()) && (
    !requiresListedTarget || (listed?.ok && !listMutation.isPending && bots.some(bot => bot.id === botId.trim()))
  )
  const sendBlocked = !validTarget || sendMutation.isPending || nativeLocked || diagnosticUnavailable
  const visibleBots = useMemo(
    () =>
      filterRemoteSessionRows(
        bots.map((bot) => ({ id: bot.id, title: bot.name || bot.id })),
        sessionQuery,
      ).map((row) => ({ id: row.id, name: row.title !== row.id ? row.title : undefined })),
    [bots, sessionQuery],
  )
  const healthTone =
    health?.state === 'UP' ? 'success' : health?.state === 'DOWN' ? 'warning' : health ? 'info' : undefined

  return (
    <div className="space-y-4">
      <div>
        <div className="flex items-start justify-between gap-2">
          <h4 className="text-lg font-semibold">{label}</h4>
          {/* #503: name an instance in the product — no config-JSON hand-editing. */}
          {canConfigure && <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => setNameDraft(remote.title || '')}
          >
            Rename
          </button>}
        </div>
        {nameDraft !== null && (
          <form
            className="mt-2 space-y-2 rounded-lg border border-base-300 bg-base-200/40 p-3"
            onSubmit={(event) => {
              event.preventDefault()
              renameMutation.mutate()
            }}
          >
            <Input
              label="Instance name"
              name="remote-instance-name"
              value={nameDraft}
              onChange={(event) => setNameDraft(event.target.value)}
              placeholder="Shown in pickers and the rail; empty reverts to Kind (id)"
              autoComplete="off"
              spellCheck={false}
            />
            <div className="flex items-center gap-2">
              <Button type="submit" variant="primary" size="sm" loading={renameMutation.isPending}>
                Save name
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setNameDraft(null)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
        <p className="mt-1 text-sm text-base-content/70">
          {isHerdr
            ? herdrLocationLabel(remote)
            : isOrca
            ? remote.host_label || 'Local Orca (read-only metadata)'
            : `${remote.base_url || 'No base URL'}${remote.api_key_env ? ` · env ${remote.api_key_env}` : ''}`}
        </p>
        {connectionOnly && canConfigure && !isHerdr && !isOrca && <Button type="button" size="xs" variant="ghost"
          onClick={()=>setConnectionDraft({base_url:remote.base_url,api_key_env:remote.api_key_env||''})}>Edit connection</Button>}
        {connectionDraft && <form aria-label="Edit connection" className="space-y-2" onSubmit={event=>{event.preventDefault();configureMutation.mutate()}}>
          <Input label="Base URL" name="remote-edit-base-url" value={connectionDraft.base_url} onChange={event=>setConnectionDraft({...connectionDraft,base_url:event.target.value})} />
          <Input label="API key environment name" name="remote-edit-key-env" value={connectionDraft.api_key_env} onChange={event=>setConnectionDraft({...connectionDraft,api_key_env:event.target.value})} autoComplete="off" />
          <Button type="submit" size="sm" loading={configureMutation.isPending} disabled={!connectionDraft.base_url.trim()||(!connectionDraft.api_key_env.trim()&&Boolean(remote.api_key_env))||(connectionDraft.base_url===remote.base_url&&connectionDraft.api_key_env===(remote.api_key_env||''))}>Save connection</Button>
          <Button type="button" size="sm" variant="ghost" onClick={()=>setConnectionDraft(null)}>Cancel</Button>
        </form>}
        {!isOrca && <ApiKeyInfo remote={remote} />}
        {isHerdr ? (
          <p className="mt-1 text-sm text-base-content/70">
            Remote Herdr is SSH-shaped — not an HTTP remote like OpenMousBot / Hermes / Rakazo.
            Read-only native machines and terminal tabs are available. Open Herdr from the rail and use History; prompt sending is not supported.
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={healthMutation.isPending}
          onClick={() => healthMutation.mutate()}
        >
          Check connection
        </Button>
        {canList ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={listMutation.isPending}
            disabled={nativeLocked || (isOmb && sendMutation.isPending)}
            onClick={() => listMutation.mutate()}
          >
            {isOmb ? 'List bots' : isHerdr ? 'List machines' : 'List'}
          </Button>
        ) : null}
      </div>

      {health && (
        <Alert
          type={healthTone === 'success' ? 'success' : healthTone === 'warning' ? 'warning' : 'info'}
          icon={<Server className="h-5 w-5" />}
        >
          <div className="space-y-1 text-sm">
            <p>
              <span className="font-medium">Connection {health.state}</span>
            </p>
            <p className="text-base-content/70">{health.detail}</p>
            {!connectionOnly&&canSend&&<p>Sending depends on the selected target and its permissions.</p>}
          </div>
        </Alert>
      )}

      {listed && isHerdr && (
        <div className="space-y-2"><p className="text-sm font-medium">Native machines{listed.ok ? ` (${herdrMachines.length})` : ' unavailable'}</p>
        {herdrMachines.length>0?<ul className="space-y-1 text-sm">{herdrMachines.map(machine=><li key={machine.id}>{machine.label}</li>)}</ul>:<p className="text-sm">{listed.detail}</p>}</div>
      )}
      {listed && !isHerdr && (
        <div className="space-y-2">
          <p className="text-sm font-medium">
            {isOmb ? 'Bots' : isHerdr ? 'CLIs / panes' : isSessionsRemote ? 'Sessions' : 'List'}{listed.ok ? ` (${bots.length})` : ' unavailable'}
          </p>
          {listed.ok && bots.length > 5 ? (
            <Input
              label="Search sessions"
              name="remote-session-search"
              value={sessionQuery}
              onChange={(event) => setSessionQuery(event.target.value)}
              placeholder="Filter by name or id"
              autoComplete="off"
              spellCheck={false}
            />
          ) : null}
          {listed.ok && visibleBots.length > 0 ? (
            <ul className="space-y-1 text-sm os-scrollable-picker-list pr-1">
              {visibleBots.map((bot) => (
                <li key={bot.id}>
                  <button
                    type="button"
                    className={`w-full rounded-lg border px-3 py-2 font-mono text-left ${
                      botId === bot.id
                        ? 'border-primary bg-primary/10'
                        : 'border-base-300 bg-base-200/60'
                    }`}
                    aria-pressed={botId === bot.id}
                    disabled={sendMutation.isPending || nativeLocked}
                    onClick={() => selectBot(bot.id)}
                  >
                    <span className="block truncate" title={bot.id}>{bot.name || bot.id}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : listed.ok && bots.length > 0 && visibleBots.length === 0 ? (
            <Alert type="info" icon={<AlertCircle className="h-5 w-5" />}>
              <span className="text-sm">No sessions match “{sessionQuery}”.</span>
            </Alert>
          ) : (
            <Alert type={listed.ok ? 'info' : 'warning'} icon={<AlertCircle className="h-5 w-5" />}>
              <span className="text-sm">{listed.detail}</span>
            </Alert>
          )}
        </div>
      )}

      {!connectionOnly && (isOrca ? (
        remote.assigned_chats?.length ? (
          <OrcaChat key={remote.id} remoteId={remote.id} chats={remote.assigned_chats} />
        ) : (
          <p className="text-sm text-base-content/70">
            No Orca chats are assigned to your account. Ask your Swarm administrator to assign a local Orca chat.
          </p>
        )
      ) : canSend && diagnosticUnavailable ? (
        <p className="text-sm">Diagnostic send is unavailable for this provider because a rejected target can create a new conversation. Use the provider's chat or task view.</p>
      ) : canSend ? (
        <form aria-label="Diagnostic send"
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!sendBlocked && prompt.trim()) sendMutation.mutate()
          }}
        >
          <p className="text-sm font-semibold">Diagnostic send</p>
          <p className="text-sm">Choose a test target and enter a short test message. This sends to the selected remote.</p>
          <Input
            label={isOmb ? 'Bot id' : isHerdr ? 'CLI / pane' : 'Target'}
            name="remote-bot-id"
            value={botId}
            disabled={sendMutation.isPending || nativeLocked}
            onChange={(event) => selectBot(event.target.value)}
            readOnly={requiresListedTarget}
            placeholder={requiresListedTarget ? 'Select a target above' : 'Enter an explicit target'}
            autoComplete="off"
            spellCheck={false}
          />
          <Textarea
            label="Test message"
            name="remote-send-prompt"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Message to send"
            rows={3}
            required
          />
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={sendMutation.isPending}
            disabled={sendBlocked || !prompt.trim()}
          >
            Send test message
          </Button>
        </form>
      ) : (
        <p className="text-xs text-base-content/65">
          {isHerdr ? 'Native terminal is read-only; no prompt controls are available.' : 'Read-only local metadata connection; chat dispatch is not supported.'}
        </p>
      ))}

      {!connectionOnly && isOmb && canSend && (validTarget || listMutation.isPending || nativeLocked) && botId.trim() ? (
        <fieldset disabled={sendMutation.isPending || listMutation.isPending} className="min-w-0">
          <OpenMousBotThreads key={JSON.stringify([remote.id, botId.trim()])}
            remoteId={remote.id} botId={botId.trim()} onLockChange={setNativeLocked} />
        </fieldset>
      ) : null}

      {!connectionOnly && sent && (
        <Alert type={sent.ok ? 'success' : 'warning'} icon={<AlertCircle className="h-5 w-5" />}>
          <span className="text-sm">Diagnostic {sent.ok ? 'accepted' : 'failed'} for {botId}. {sent.detail}</span>
        </Alert>
      )}

      {hasRoutines && health?.state !== 'DOWN' && (
        <div className="space-y-3 border-t border-base-300 pt-4" data-testid="remote-routines-section">
          <div className="flex items-center justify-between">
            <h5 className="text-sm font-semibold text-base-content">
              Routines (TrueForge schedules)
            </h5>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              loading={routinesQuery.isFetching}
              onClick={() => void routinesQuery.refetch()}
            >
              Refresh
            </Button>
          </div>

          {routinesQuery.isPending ? (
            <p className="text-sm text-base-content/60" data-testid="remote-routines-loading">
              Loading routines…
            </p>
          ) : routinesQuery.isError ? (
            <Alert type="warning" icon={<AlertCircle className="h-5 w-5" />}>
              <span className="text-sm">
                {routinesQuery.error?.message || 'Failed to load routines'}
              </span>
            </Alert>
          ) : ((routinesQuery.data?.data?.routines ?? []) as RemoteRoutine[]).length === 0 ? (
            <p className="text-sm text-base-content/60" data-testid="remote-routines-empty">
              No routines configured on this remote.
            </p>
          ) : (
            <ul className="space-y-2 os-scrollable-picker-list" data-testid="remote-routines-list">
              {((routinesQuery.data?.data?.routines ?? []) as RemoteRoutine[]).map((routine) => {
                const isActive = (routine.status || 'active').toLowerCase() === 'active'
                const lastRun = routine.last_run
                const lastRunStatus = (lastRun?.status || '').toLowerCase()
                const scheduleHuman = humanizeCron(routine.cron || '')
                return (
                  <li
                    key={routine.id || routine.name}
                    className="rounded-lg border border-base-300 bg-base-200/50 p-3 space-y-1.5 text-sm"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-base-content">{routine.name}</span>
                      <span
                        className={`badge badge-sm ${
                          isActive ? 'badge-success' : 'badge-ghost text-base-content/70'
                        }`}
                      >
                        {routine.status || 'active'}
                      </span>
                    </div>

                    <div className="text-xs text-base-content/80 space-y-0.5">
                      {routine.agent && (
                        <p>
                          <span className="font-medium">Agent:</span> {routine.agent}
                        </p>
                      )}
                      {routine.cron && (
                        <p>
                          <span className="font-medium">Schedule:</span> {routine.cron}
                          {scheduleHuman && scheduleHuman !== routine.cron
                            ? ` (${scheduleHuman})`
                            : ''}
                          {routine.timezone ? ` · ${routine.timezone}` : ''}
                        </p>
                      )}
                      {routine.task && (
                        <p className="truncate">
                          <span className="font-medium">Task:</span> {routine.task}
                        </p>
                      )}
                    </div>

                    <div className="border-t border-base-300/50 pt-1.5 text-xs text-base-content/70 flex items-center justify-between">
                      <span>Last run:</span>
                      {lastRun ? (
                        <span className="flex items-center gap-1.5">
                          <span
                            className={`badge badge-xs ${
                              lastRunStatus === 'triggered'
                                ? 'badge-success'
                                : lastRunStatus === 'failed'
                                ? 'badge-error'
                                : 'badge-ghost'
                            }`}
                          >
                            {lastRun.status || 'unknown'}
                          </span>
                          <span>{lastRun.scheduled_for || '—'}</span>
                        </span>
                      ) : (
                        <span>No runs recorded</span>
                      )}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
