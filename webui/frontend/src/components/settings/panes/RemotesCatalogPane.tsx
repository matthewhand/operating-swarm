/** #856 slice B — RemotesCatalogPane (moved verbatim from SettingsSheet.tsx). */
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Plus, Server, X } from 'lucide-react'
import { Alert, Button, Input, Select, useToast } from '../.././DaisyUI'
import EnvOverrideBadge from '../.././EnvOverrideBadge'
import ProviderRateLimitFields from '../.././ProviderRateLimitFields'
import {
  createRemote,
  deleteRemote,
  disconnectHermesConnection,
  fetchRemotes,
} from '../../../lib/api'
import { parseRemote, parseRemotes } from '../../../lib/remotesCatalog'
import type { RemoteConnection } from '../../../lib/api'
import { providerDependents, providerUsageLabel } from '../../../lib/providerUsage'
import { RemoteSelect } from '../.././RemoteSelect'
import { RemoteOperatePane } from '../.././RemotesSettings'
import { OpenRigSetup, OpenRigConnectionDetails } from '../../../features/openrig/OpenRigSetup'
import { ConfirmDialog, type ConfirmOutcome } from '../ConfirmDialog'
import { useSettingsUnsavedDraft } from '../unsavedEdits'
import { getRailPreviewScope, subscribeRailPreviewScope, ensureRailPreviewScope } from '../../../lib/railPreviewScope'
import {
  configuredRemotes,
  groupedRemoteConnections,
  projectHermesConnections,
  hermesProfileConnection,
  herdrLocationLabel,
  isHerdrKind,
  isOrcaKind,
  remoteKindLabel,
  remoteKinds,
  remoteOptionLabel,
} from '../../../lib/remotes'

export function RemotesCatalogPane({
  startAdding = false,
  focusProviderId = null,
  focusRemoteId = null,
}: {
  startAdding?: boolean
  focusProviderId?: string | null
  focusRemoteId?: string | null
}) {
  const { success, error: toastError } = useToast()
  const queryClient = useQueryClient()
  const [adding, setAdding] = useState(startAdding)
  const [kind, setKind] = useState('')
  const [remoteId, setRemoteId] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKeyEnv, setApiKeyEnv] = useState('')
  const [herdrMode, setHerdrMode] = useState<'local' | 'ssh'>('local')
  const [sshTarget, setSshTarget] = useState('')
  const [sshIdentityEnv, setSshIdentityEnv] = useState('')
  const [sshAgent, setSshAgent] = useState(true)
  const [selectedId, setSelectedId] = useState(focusRemoteId ?? '')

  useEffect(() => {
    if (focusRemoteId) setSelectedId(focusRemoteId)
  }, [focusRemoteId])
  // #573: the available kinds live in a picker popup behind `+ Add remote`, not
  // in an always-visible form on the page. The page shows what is configured;
  // the popup is the single place a kind choice is made.
  const [kindPickerOpen, setKindPickerOpen] = useState(false)
  const kindPicker = useRef<HTMLDialogElement>(null)
  const addTrigger = useRef<HTMLButtonElement>(null)
  // #1830 — the remote awaiting a delete confirmation, or null. A single piece
  // of state so "about to remove" has exactly one answer.
  const [pendingRemove, setPendingRemove] = useState<RemoteConnection | null>(null)
  const [pendingConnectionRemove,setPendingConnectionRemove]=useState<RemoteConnection[]|null>(null)
  const owner=useSyncExternalStore(subscribeRailPreviewScope,getRailPreviewScope,()=>null)
  useEffect(()=>ensureRailPreviewScope(),[])
  const addingHerdr = isHerdrKind(kind)
  const addingOrca = isOrcaKind(kind)

  // #2194 — the add form's fields are this pane's own local state and reach the
  // server only on submit, so a section switch used to discard a half-typed
  // base URL, an env-var name or an SSH target without a word. `sshAgent` and
  // `herdrMode` are the two defaults the form opens with, so they are NOT part
  // of "is there a draft": an operator who opened the picker and nothing else has
  // nothing to lose. Submit already clears every field, so a saved form
  // un-registers on its own.
  useSettingsUnsavedDraft(
    'remotes',
    adding &&
      (remoteId.trim() ||
        baseUrl.trim() ||
        apiKeyEnv.trim() ||
        sshTarget.trim() ||
        sshIdentityEnv.trim())
      ? 'A remote you added here has not been saved.'
      : null,
  )

  const remotesQuery = useQuery({
    queryKey: ['remotes-list'],
    queryFn: fetchRemotes,
    retry: 1,
  })
  useEffect(() => {
    const dialog = kindPicker.current
    if (kindPickerOpen && dialog && !dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
  }, [kindPickerOpen, remotesQuery.isSuccess])
  const catalog = remotesQuery.data
  const configured = configuredRemotes(catalog)
  const connections=projectHermesConnections(configured)
  const selectedGroup=hermesProfileConnection(configured,selectedId)
  const kinds = remoteKinds(catalog)
  const kindConfigured = configured.some(remote => (remote.kind || remote.id) === kind)
  const proposedId = remoteId.trim().toLowerCase() || kind
  const idInUse = configured.some(remote => remote.id.toLowerCase() === proposedId)
  const needsNamedId = kindConfigured && !remoteId.trim()
  // #642: the Remove control locks while agents depend on the remote. The
  // backend stamps dependent agents onto each row; persisted per-agent
  // bindings (localStorage) count too. Catalog rows must be parsed so those
  // `agents` lists survive into `configured`.
  const rawCatalogEntries = parseRemotes(catalog)
  const catalogEntries = [...rawCatalogEntries]
  const seenEntryIds = new Set(catalogEntries.map((row) => row.id))
  for (const row of configured) {
    const parsed = parseRemote(row)
    if (parsed && !seenEntryIds.has(parsed.id)) {
      seenEntryIds.add(parsed.id)
      catalogEntries.push(parsed)
    }
  }
  const remoteUsage = (remoteId: string) => {
    const count = providerDependents.remote(catalogEntries, remoteId)
    return { count, locked: count > 0, tip: providerUsageLabel(count) }
  }

  useEffect(() => {
    if (!selectedId && configured[0]) setSelectedId(configured[0].id)
  }, [selectedId, configured])

  useEffect(() => {
    // #573: the bind path (zero remotes elsewhere) opens the kind picker, not
    // a pre-selected form — the kind choice always happens in the popup.
    if (startAdding) setKindPickerOpen(true)
  }, [startAdding])

  const addMutation = useMutation({
    mutationFn: () =>
      createRemote({
        kind,
        ...(remoteId.trim() ? { id: remoteId.trim() } : {}),
        ...(addingOrca
          ? {}
          : addingHerdr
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
              ...(baseUrl.trim() ? { base_url: baseUrl.trim() } : {}),
              ...(apiKeyEnv.trim() ? { api_key_env: apiKeyEnv.trim() } : {}),
            }),
      }),
    onSuccess: (created) => {
      queryClient.setQueryData(['remotes-list'], (prev: Awaited<ReturnType<typeof fetchRemotes>> | undefined) => ({
        object: 'list' as const,
        kinds: remoteKinds(prev),
        configured: [...configuredRemotes(prev).filter((row) => row.id !== created.id), created],
        data: prev?.data ?? [],
      }))
      void queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
      void queryClient.invalidateQueries({ queryKey: ['configured-remotes'] })
      setAdding(false)
      setRemoteId('')
      setBaseUrl('')
      setApiKeyEnv('')
      setHerdrMode('local')
      setSshTarget('')
      setSshIdentityEnv('')
      setSshAgent(true)
      setKind('')
      setSelectedId(created.id)
      success('Remote added', `${remoteKindLabel(created.kind || created.id, kinds)} is now configured.`)
    },
    onError: (err: Error) => {
      toastError('Could not add remote', err.message)
    },
  })

  const removeMutation = useMutation({
    mutationFn: (remoteId: string) => deleteRemote(remoteId),
    onSuccess: (_void, remoteId) => {
      queryClient.setQueryData(['remotes-list'], (prev: Awaited<ReturnType<typeof fetchRemotes>> | undefined) => ({
        object: 'list' as const,
        kinds: remoteKinds(prev),
        configured: configuredRemotes(prev).filter((row) => row.id !== remoteId),
        data: prev?.data ?? [],
      }))
      void queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
      void queryClient.invalidateQueries({ queryKey: ['configured-remotes'] })
      if (selectedId === remoteId) setSelectedId('')
      success('Remote removed', 'Dropped from Settings and remote dropdowns.')
    },
    onError: (err: Error) => {
      toastError('Could not remove remote', err.message)
    },
  })

  const connectionRemoveMutation=useMutation({
    mutationFn:(profiles:RemoteConnection[])=>disconnectHermesConnection(profiles[0].id,profiles.map(row=>row.id)),
    onSuccess:()=>{
      void queryClient.invalidateQueries({queryKey:['remotes-list']})
      void queryClient.invalidateQueries({queryKey:['configured-remotes']})
      setSelectedId('')
      setPendingConnectionRemove(null)
      success('Hermes disconnected','Profiles removed from Swarm. Provider and history were not deleted.')
    },
    onError:(err:Error)=>toastError('Could not disconnect Hermes',err.message),
  })
  const canRemove=(remote:RemoteConnection)=>Boolean(owner && (remote.config_removable ?? remote.source==='config') && !remoteUsage(remote.id).locked)
  const blockedReason=(remote:RemoteConnection)=>!owner ? 'Sign in as the owner to disconnect.'
    : !(remote.config_removable ?? remote.source==='config') ? 'Managed by environment configuration. Remove its registration there.'
    : remoteUsage(remote.id).locked ? remoteUsage(remote.id).tip+'. Disconnect their provider binding in agent Settings first.' : ''
  const confirmRemove = async (remote: RemoteConnection): Promise<ConfirmOutcome | void> => {
    try {
      await removeMutation.mutateAsync(remote.id)
      setPendingRemove(null)
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Request failed.' }
    }
  }

  const handleAdd = (event: FormEvent) => {
    event.preventDefault()
    if (!kind || idInUse || needsNamedId) return
    if (addingHerdr && herdrMode === 'ssh' && !sshTarget.trim()) return
    addMutation.mutate()
  }

  const openRigCreated = (created: RemoteConnection) => {
    queryClient.setQueryData(['remotes-list'], (prev: Awaited<ReturnType<typeof fetchRemotes>> | undefined) => ({
      ...prev, object: 'list' as const, kinds: remoteKinds(prev),
      configured: [...configuredRemotes(prev).filter(row => row.id !== created.id), created],
      data: prev?.data ?? [],
    }))
    void queryClient.invalidateQueries({ queryKey: ['remotes-list'] })
    void queryClient.invalidateQueries({ queryKey: ['configured-remotes'] })
    setAdding(false); setKind(''); setSelectedId(created.id)
    success('OpenRig added', 'Native queue grant verified.')
  }
  const selected = configured.find((remote) => remote.id === selectedId)
  const focusedRemoteUnavailable = Boolean(focusRemoteId && focusRemoteId === selectedId && !selected)

  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-lg font-semibold">Remotes</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Only remotes you add appear here and in remote dropdowns. Unused kinds
          stay off the list. Herdr is SSH-shaped (local Herdr vs SSH to a Herdr
          host) — not an HTTP remote like OpenMousBot / Hermes / Rakazo.
        </p>
      </div>

      {remotesQuery.isPending ? (
        <p className="text-sm text-base-content/60" data-testid="remotes-loading">
          Loading remotes…
        </p>
      ) : remotesQuery.isError ? (
        <div className="space-y-3" data-testid="remotes-error">
          <Alert type="error" icon={<AlertCircle className="h-5 w-5" />}>
            <span className="text-sm">Failed to load remotes catalog.</span>
          </Alert>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => void remotesQuery.refetch()}
          >
            Retry
          </button>
        </div>
      ) : (
        <>
          {configured.length > 0 ? (
            <RemoteSelect
              remotes={{...catalog,object:'list',configured:connections}}
              value={selectedGroup?.anchor||selectedId}
              onChange={setSelectedId}
              label="Remote"
            />
          ) : null}

          {configured.length === 0 && !adding ? (
            <Alert type="info" icon={<Server className="h-5 w-5" />}>
              <span className="text-sm">No remotes configured yet.</span>
            </Alert>
          ) : configured.length === 0 ? null : (
            <ul className="space-y-2 os-scrollable-picker-list" aria-label="Configured remotes">
              {groupedRemoteConnections(configured).flatMap((group) => {
                if(group.label) {
                  const members=group.remotes
                  const selected=members.find(row=>row.id===selectedId)||members[0]
                  const blocked = members.find(row => !canRemove(row))
                  const reason = blocked ? blockedReason(blocked) : catalog?.hermes_server_disconnect_allowed !== true
                    ? 'Disconnecting a Hermes server requires a Swarm operator.' : ''
                  return [<li key={group.key} className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2">
                    <div className="flex items-start justify-between gap-3">
                      <div><p className="font-medium">{group.label}</p><p className="text-xs text-base-content/60">{members.length} profiles</p></div>
                      {reason ? <p className="text-xs max-w-40">{reason}</p> :
                        <Button type="button" variant="ghost" size="xs" onClick={()=>setPendingConnectionRemove(members)}>Disconnect server</Button>}
                    </div>
                    <Button type="button" variant="ghost" size="xs" onClick={()=>setSelectedId(selected.id)}>Configure</Button>
                  </li>]
                }
                const rows = group.remotes.map((remote) => {
                /* #1752: the INSTANCE's own display name, not its kind's.
                 *
                 * This pane's `RemoteSelect` two hundred lines up already asks
                 * `remoteOptionLabel`, which reads the server's `label` — and
                 * #211/#503 made that label distinguish a named instance from a
                 * bare kind (`TrueForge` vs `TrueForge (trueforge-2)`). The row
                 * below the dropdown asked `remoteKindLabel` instead, so two
                 * instances of one kind rendered as two identical rows in the
                 * same pane, in the same response, while the dropdown directly
                 * above them read correctly. That is a missed call site in a
                 * migration that already landed everywhere else, not a missing
                 * feature: the fix is to read the name the server already sends.

                 * `remoteOptionLabel` falls back to `remoteKindLabel` when the
                 * server sends no label, so a single-remote install and every
                 * pre-#211 payload are unchanged — which is also this issue's
                 * "do not break single-remote installs" constraint. */
                const label = remoteOptionLabel(remote, kinds)
                return (
                  <li
                    key={remote.id}
                    className="flex items-start justify-between gap-3 rounded-lg border border-base-300 bg-base-200/60 px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="font-medium">{label}</p>
                      <p className="truncate font-mono text-xs text-base-content/60">
                        {isHerdrKind(remote.kind?.trim() || remote.id)
                          ? herdrLocationLabel(remote)
                          : isOrcaKind(remote.kind || remote.id)
                          ? remote.host_label || 'local Orca'
                          : remote.base_url || 'localhost'}
                      </p>
                      {!isOrcaKind(remote.kind || remote.id) && remote.kind !== 'openrig' && (
                        <>
                          <div className="mt-1">
                            <EnvOverrideBadge badge={remote.provenance?.base_url} />
                          </div>
                          {remote.provenance?.api_key ? (
                            <div className="mt-1">
                              <EnvOverrideBadge badge={remote.provenance.api_key} />
                            </div>
                          ) : null}
                        </>
                      )}
                      {/* #1752 — a remote row is an identity row.
                       *
                       * The label half of this issue was already right: the row above
                       * reads `remoteOptionLabel`, the resolver that carries the
                       * operator's own `(dev)` name. The PAINT half was not, and the
                       * browser gate written for it measured why with no theory at all:
                       *
                       *   [desktop light 1.0x dual] name "Open WebUI (dev)" is painted
                       *     under p.mt-1 at its own centre
                       *   [phone  light 1.0x dual] name "Open WebUI (dev)" is painted
                       *     under input.input at its own centre
                       *   [phone  light 1.5x dual] name "Open WebUI (dev)" is laid out
                       *     outside the viewport: {"x":55,"y":1476.56,"w":170.13,"h":72}
                       *
                       * The two names measure 320.72px apart (y=193 and y=513.72 at
                       * 1280x900) and this list is capped at 18rem — 288px. REQ-149
                       * wrote that cap for "~8-10 rows / 288px". The nodes that own the
                       * second name's centre are the operate pane's own base-URL
                       * paragraph and its Send target input, both painted BELOW this
                       * list, and every node in both cover chains measured
                       * `position: static` with `z-index: auto` — so there is no overlay
                       * to blame. A later static sibling cannot paint over an earlier
                       * one, so the only way it answers there is that the name is not
                       * painted there at all. The row was eleven times the budget the
                       * cap was written for, because a row carried
                       * `ProviderRateLimitFields`: a legend, a paragraph, three inputs
                       * and a Save button.
                       *
                       * So the editor moves behind a per-row disclosure, which is
                       * #1817's own rule for this surface — "list → detail … edit sheet
                       * for depth (not every advanced field on the list row)". A row is
                       * its name, its URL and its provenance badges again, so two
                       * instances of one kind both fit inside the same capped list with
                       * no scrolling, and a long roster is still bounded by the cap.
                       * The rate-limits deep link is not swallowed: `focusProviderId`
                       * (which `SettingsSheet` passes when it was navigated to with
                       * "show me this provider's rate limits") still opens the editor it
                       * names, because `open` defaults to exactly that question. */}
                      {remote.kind !== "openrig" && <details
                        className="mt-1"
                        open={focusProviderId === `remote:${remote.id}`}
                      >
                        <summary
                          className="cursor-pointer text-xs text-base-content/60 hover:text-base-content"
                          data-testid={`remote-rate-limits-open-${remote.id}`}
                        >
                          Rate limits
                        </summary>
                        <ProviderRateLimitFields
                          providerKey={`remote:${remote.id}`}
                          autoFocus={focusProviderId === `remote:${remote.id}`}
                        />
                      </details>}
                    </div>
                    {remote.kind === 'openrig'
                      ? <a className="btn btn-ghost btn-xs" href={'/chat?remote=' + encodeURIComponent(remote.id)}>Open queue</a>
                      : owner && (remote.config_removable ?? remote.source === 'config') && <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid={`remote-remove-${remote.id}`}
                      onClick={() => {
                        const usage = remoteUsage(remote.id)
                        // #1830 — the usage lock is a correctness guard; the
                        // dialog is the consent guard. Orthogonal, both stay:
                        // one stops an unusable delete, the other stops an
                        // unwanted one.
                        if (!usage.locked) setPendingRemove(remote)
                      }}
                      disabled={removeMutation.isPending || !canRemove(remote)}
                      aria-disabled={!canRemove(remote) ? 'true' : undefined}
                      title={blockedReason(remote) || undefined}
                    >
                      Remove
                    </Button>}
                    {remote.kind !== 'openrig' && blockedReason(remote) &&
                      <p className="text-xs text-base-content/70">{blockedReason(remote)}</p>}
                  </li>
                )
                })
                return rows
              })}
            </ul>
          )}

          {/* Keyed by remote id: without it React reuses this pane across a
              Remote switch, so the previous remote's list, adopted target, and
              result panes leak into the next one (#453 follow-up). */}
          {focusedRemoteUnavailable && (
            <p role="status" className="text-sm text-base-content/70">
              This connection is unavailable. Select a configured remote or add a connection.
            </p>
          )}
          {selectedGroup && <div className="space-y-2">
            <Select label="Profile configuration" value={selectedId} onChange={event=>setSelectedId(event.target.value)}>
              {selectedGroup.options.map(option=><option key={option.id} value={option.id}>{option.label}</option>)}
            </Select>
            {selected && (canRemove(selected) ?
              <Button type="button" variant="ghost" size="xs" onClick={()=>setPendingRemove(selected)}>Disconnect profile</Button>
              : <p className="text-xs">{blockedReason(selected)}</p>)}
          </div>}
          {selected ? selected.kind === 'openrig'
            ? <OpenRigConnectionDetails key={selected.id} remote={selected} />
            : <RemoteOperatePane key={selected.id} remote={selected} connectionOnly={selected.kind === 'hermes'}
                canConfigure={Boolean(owner && (selected.config_removable ?? selected.source === 'config'))} /> : null}
          {selectedGroup && selected && <ProviderRateLimitFields providerKey={`remote:${selected.id}`} autoFocus={focusProviderId===`remote:${selected.id}`} />}

          {adding && kind === "openrig" ? <OpenRigSetup canConfigure={catalog?.openrig_setup_allowed === true} onCreated={openRigCreated}
            onCancel={() => { setAdding(false); setKind('') }} /> : adding && kind ? (
            <form
              className="space-y-3 rounded-box border border-base-300 p-3"
              aria-label="Add remote form"
              onSubmit={handleAdd}
            >
              <p className="text-sm text-base-content/70" data-testid="remotes-add-kind">
                Kind: <strong>{remoteKindLabel(kind, kinds)}</strong>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs ml-2"
                  onClick={() => {
                    setKind('')
                    setRemoteId('')
                    setBaseUrl('')
                    setApiKeyEnv('')
                    setSshTarget('')
                    setSshIdentityEnv('')
                    setKindPickerOpen(true)
                  }}
                >
                  Change
                </button>
              </p>
              <Input
                label={kindConfigured ? "Unique remote ID" : "Remote ID (optional)"}
                name="remote-id"
                size="sm"
                value={remoteId}
                onChange={(event) => setRemoteId(event.target.value)}
                placeholder={kindConfigured ? `e.g. ${kind}_work` : 'Defaults to kind'}
                autoComplete="off"
                spellCheck={false}
              />
              {(idInUse || needsNamedId) && (
                <p role="status" className="text-sm">Enter a new remote ID to keep the existing connection.</p>
              )}
              {addingHerdr ? (
                <>
                  <p className="text-sm text-base-content/70">
                    Remote Herdr is SSH-shaped — not HTTP. Local talks to Herdr
                    on this host (no SSH). Remote SSHs to that Herdr host, then
                    uses Herdr’s CLIs (agy / pi / grok). Identity is an env-var
                    name only — never paste a private key.
                  </p>
                  <Select
                    label="Herdr location"
                    name="herdr-mode"
                    size="sm"
                    value={herdrMode}
                    onChange={(event) => setHerdrMode(event.target.value === 'ssh' ? 'ssh' : 'local')}
                  >
                    <option value="local">Local Herdr (this host, no SSH)</option>
                    <option value="ssh">Remote Herdr (SSH to Herdr host)</option>
                  </Select>
                  {herdrMode === 'local' ? (
                    <Input
                      label="Local URL (optional)"
                      name="remote-url"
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
              ) : addingOrca ? (
                <p className="text-sm text-base-content/70">
                  Swarm uses the host-resolved <code>orca-ide</code> CLI for read-only
                  inventory. To open or send messages, ask your Swarm administrator
                  to assign a local Orca chat to your account.
                </p>
              ) : (
                <>
                  <Input
                    label="URL"
                    name="remote-url"
                    value={baseUrl}
                    onChange={(event) => setBaseUrl(event.target.value)}
                    placeholder={kind === 'swarm' ? 'http://127.0.0.1:9' : 'http://127.0.0.1:8802'}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  {kind === 'swarm' ? (
                    <p className="text-sm text-base-content/70">
                      Nested open-swarm is another process (own DB). Do not add this
                      instance as its own remote.
                    </p>
                  ) : null}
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
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={
                    !kind || idInUse || needsNamedId ||
                    addMutation.isPending ||
                    (addingHerdr && herdrMode === 'ssh' && !sshTarget.trim())
                  }
                >
                  Save remote
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setAdding(false)
                    setKind('')
                    setRemoteId('')
                    setBaseUrl('')
                    setApiKeyEnv('')
                    setSshTarget('')
                    setSshIdentityEnv('')
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <Button
              ref={addTrigger}
              type="button"
              variant="outline"
              size="sm"
              aria-haspopup="dialog"
              aria-expanded={kindPickerOpen}
              data-testid="remotes-add-button"
              onClick={() => setKindPickerOpen((open) => !open)}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add remote
            </Button>
          )}

          {kindPickerOpen ? (
            <dialog
              ref={kindPicker}
              aria-label="Available remote kinds"
              data-testid="remotes-kind-popup"
              className="fixed inset-0 m-auto flex max-h-[calc(100dvh-2rem)] w-[min(26rem,calc(100vw-2rem))] max-w-none flex-col gap-2 overflow-hidden rounded-box border border-base-300 bg-base-100 p-3 text-base-content backdrop:bg-black/45"
              onCancel={(event) => {
                event.preventDefault()
                kindPicker.current?.close?.()
                setKindPickerOpen(false)
                addTrigger.current?.focus()
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <h5 className="text-sm font-semibold">Add a remote</h5>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  aria-label="Close remote kinds popup"
                  autoFocus
                  onClick={() => {
                    kindPicker.current?.close?.()
                    setKindPickerOpen(false)
                    addTrigger.current?.focus()
                  }}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
              <ul className="min-h-0 space-y-1 overflow-y-auto overscroll-contain">
                {kinds.map((item) => {
                  const count = configured.filter(remote => (remote.kind || remote.id) === item.id).length
                  const available = count === 0 || !isOrcaKind(item.id)
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        className={`btn btn-sm w-full justify-between ${available ? '' : 'btn-disabled'}`}
                        disabled={!available}
                        title={
                          available
                            ? `Add a ${item.label} remote`
                            : `This host already has an Orca connection`
                        }
                        data-testid={`remote-kind-${item.id}`}
                        onClick={() => {
                          setKind(item.id)
                          setAdding(true)
                          setKindPickerOpen(false)
                        }}
                      >
                        <span>{item.label}</span>
                        {count > 0 ? (
                          <span className="badge badge-ghost badge-sm">{count} configured</span>
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </dialog>
          ) : null}
        </>
      )}

      {/* #1830 — names the remote, says what goes away, and says what does not:
          the far-side host and its credential are both untouched, because a
          configured remote is a pointer, not the thing at the other end. */}
      <ConfirmDialog
        isOpen={pendingConnectionRemove !== null && catalog?.hermes_server_disconnect_allowed === true}
        title="Disconnect Hermes server?"
        confirmLabel="Disconnect server"
        onCancel={()=>setPendingConnectionRemove(null)}
        onConfirm={async()=>{
          if(!pendingConnectionRemove)return
          try{await connectionRemoveMutation.mutateAsync(pendingConnectionRemove)}
          catch(err){return {error:err instanceof Error?err.message:'Request failed.'}}
        }}
        consequence={<p>Disconnects {pendingConnectionRemove?.map(row=>row.title).join(', ')} from Swarm. Existing conversations, provider data, and credential references are not deleted.</p>}
      />
      <ConfirmDialog
        isOpen={pendingRemove !== null}
        testId="remote-remove-confirm"
        title={
          pendingRemove
            ? `Remove remote "${pendingRemove.id}"?`
            : ''
        }
        confirmLabel="Remove remote"
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => (pendingRemove ? confirmRemove(pendingRemove) : undefined)}
        consequence={
          pendingRemove ? (
            <>
              <p>
                Removes <strong>{pendingRemove.id}</strong> from this
                installation: it disappears from Settings and from every remote
                dropdown, and its seats lose the endpoint.
              </p>
              <p>This cannot be undone from Settings — re-adding it needs the URL again.</p>
              <p>
                Nothing on the far side changes. The host keeps running, and the API key
                stays in your environment — removing the remote does not delete or
                rotate a credential.
              </p>
            </>
          ) : null
        }
      />
    </div>
  )
}
