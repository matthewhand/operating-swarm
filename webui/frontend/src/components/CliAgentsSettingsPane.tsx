import { useEffect, useRef, useState, type FormEvent, type Ref } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertCircle, Check, Plus, Server, Settings, Sparkles, TriangleAlert } from 'lucide-react'
import { Alert, Badge, Button, Input, useToast } from './DaisyUI'
import {
  fetchCliAgents,
  fetchCliCandidates,
  fetchConfigSection,
  patchConfigSection,
  testCliBinary,
  type CliProbeResult,
} from '../lib/api'
import {
  compactCliRows,
  configuredCliNames,
  focusedCliName,
  splitCliString,
  suggestedCliEntries,
  type CompactCliRow,
  type CompactCliStatus,
} from '../lib/cliAgents'
import type { AcpProbeStatus, AcpSeatMode } from '../lib/api'
import ProviderRateLimitFields from './ProviderRateLimitFields'
import { providerDependents, providerUsageLabel } from '../lib/providerUsage'
import { ConfirmDialog, type ConfirmOutcome } from './settings/ConfirmDialog'
import { useSettingsUnsavedDraft } from './settings/unsavedEdits'

function statusLabel(status: CompactCliStatus): string {
  return status === 'not-detected' ? 'not detected' : status
}

function statusBadgeType(status: CompactCliStatus): 'success' | 'info' | 'ghost' {
  if (status === 'configured') return 'success'
  if (status === 'detected') return 'info'
  return 'ghost'
}

function acpStatusLabel(status?: AcpProbeStatus): string {
  if (status === 'acp') return 'ACP'
  if (status === 'adapter_missing') return 'adapter missing'
  if (status === 'raw') return 'raw'
  return ''
}

function acpBadgeType(status?: AcpProbeStatus): 'success' | 'warning' | 'ghost' {
  if (status === 'acp') return 'success'
  if (status === 'adapter_missing') return 'warning'
  return 'ghost'
}

function CliRowSettings({
  row,
  open,
  onOpen,
  focusProviderId,
  panelRef,
  onAdd,
  onRemove,
  onUpdateCmd,
  onUpdateMode,
  addPending,
  removePending,
}: {
  row: CompactCliRow
  open: boolean
  onOpen: () => void
  focusProviderId?: string | null
  panelRef?: Ref<HTMLDivElement>
  onAdd: (name: string, cmd: string[]) => void
  onRemove: (name: string) => void
  onUpdateCmd: (name: string, cmd: string[]) => void
  onUpdateMode: (name: string, mode: AcpSeatMode) => void
  addPending: boolean
  removePending: boolean
}) {
  const currentCmdStr = (row.cmd || []).join(' ')
  const [manual, setManual] = useState(currentCmdStr)
  const [selectedCandidate, setSelectedCandidate] = useState('')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<CliProbeResult | null>(null)
  const [showOverride, setShowOverride] = useState(false)

  const candidatesQuery = useQuery({
    queryKey: ['cli-candidates', row.name],
    queryFn: () => fetchCliCandidates(row.name),
    enabled: open,
    staleTime: 5000,
  })

  const candidates = candidatesQuery.data?.candidates ?? []

  useEffect(() => {
    setManual((row.cmd || []).join(' '))
    setProbe(null)
  }, [row.cmd, open])

  const targetCmd = manual.trim() || selectedCandidate || (row.cmd || []).join(' ')
  const isDirty = targetCmd !== (row.cmd || []).join(' ')

  const handleTest = async () => {
    const target = manual.trim() || selectedCandidate
    if (!target) return
    // HTTP /v1/cli-agents/test only accepts a single catalog/configured binary
    // token (no extra flags), so strip arguments before probing.
    const binaryToken = splitCliString(target)[0] || target
    setProbing(true)
    try {
      const result = await testCliBinary(binaryToken)
      setProbe(result)
    } catch (err) {
      setProbe({ ok: false, message: err instanceof Error ? err.message : 'Probe failed' })
    } finally {
      setProbing(false)
    }
  }

  const handleSaveCustom = (force = false) => {
    const target = manual.trim() || selectedCandidate
    if (!target) return
    if (!force && probe && !probe.ok) return
    const parts = splitCliString(target)
    onUpdateCmd(row.name, parts)
    setShowOverride(false)
  }

  return (
    <div
      ref={open ? panelRef : undefined}
      className={`dropdown dropdown-end ${open ? 'dropdown-open' : ''}`}
    >
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="os-cli-settings-btn btn-square"
        aria-label={`Settings for ${row.name}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onMouseEnter={onOpen}
        onFocus={onOpen}
        onClick={onOpen}
      >
        <Settings className="h-4 w-4" aria-hidden="true" />
      </Button>
      {open ? (
        <div
          role="dialog"
          aria-label={`${row.name} settings`}
          className="dropdown-content z-20 mt-1 w-96 rounded-box border border-base-300 bg-base-100 p-3 shadow-lg space-y-3"
        >
          <div className="flex items-center justify-between">
            <span className="font-mono text-sm font-semibold">{row.name}</span>
            <Badge size="xs" type={statusBadgeType(row.status)} outline>
              {statusLabel(row.status)}
            </Badge>
          </div>

          <p className="break-all font-mono text-xs text-base-content/60">
            Current: {(row.cmd || []).join(' ') || '—'}
          </p>

          <div className="space-y-2 rounded-lg border border-base-200 bg-base-200/40 p-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-base-content/80">Binary / Wrapper Override</span>
              <button
                type="button"
                className="text-xs text-primary underline"
                onClick={() => setShowOverride((v) => !v)}
              >
                {showOverride ? 'Hide' : 'Change path…'}
              </button>
            </div>

            {showOverride ? (
              <div className="space-y-2 pt-1">
                {candidates.length > 0 ? (
                  <div className="space-y-1">
                    <label className="text-[11px] text-base-content/60">Detected candidates on PATH</label>
                    <select
                      className="select select-bordered select-xs w-full font-mono text-xs"
                      value={selectedCandidate}
                      onChange={(e) => {
                        setSelectedCandidate(e.target.value)
                        if (e.target.value) setManual(e.target.value)
                      }}
                    >
                      <option value="">Select a detected binary…</option>
                      {candidates.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}

                <div className="space-y-1">
                  <label className="text-[11px] text-base-content/60">Command or wrapper (quotes supported)</label>
                  <input
                    type="text"
                    className="input input-bordered input-xs w-full font-mono text-xs"
                    value={manual}
                    onChange={(e) => setManual(e.target.value)}
                    placeholder="e.g. /usr/local/bin/claude or wrapper script"
                  />
                </div>

                {probe?.ok && probe.version ? (
                  <div className="flex items-center gap-1.5 text-xs text-success">
                    <Check className="h-3.5 w-3.5 shrink-0" />
                    <span>Test passed — {probe.version}</span>
                  </div>
                ) : null}

                {probe && !probe.ok ? (
                  <div
                    role="alert"
                    className="flex gap-2 rounded-lg border border-warning/30 bg-warning/10 p-2 text-xs text-warning"
                  >
                    <TriangleAlert className="h-4 w-4 shrink-0 mt-0.5" />
                    <div className="space-y-1.5">
                      <p>Test failed — {probe.message}. Register this path anyway?</p>
                      <div className="flex gap-2">
                        <Button type="button" size="xs" variant="outline" onClick={() => setProbe(null)}>
                          Edit path
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="primary"
                          className="btn-warning"
                          onClick={() => handleSaveCustom(true)}
                        >
                          Save anyway
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : null}

                <div className="flex justify-end gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={handleTest}
                    disabled={probing || !manual.trim()}
                  >
                    {probing ? 'Testing…' : 'Test binary'}
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="xs"
                    onClick={() => handleSaveCustom(false)}
                    disabled={!isDirty || probing || addPending}
                  >
                    Save path
                  </Button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="space-y-1">
            <label className="text-[11px] text-base-content/60" htmlFor={`acp-mode-${row.name}`}>
              Session mode
            </label>
            <select
              id={`acp-mode-${row.name}`}
              className="select select-bordered select-xs w-full"
              aria-label={`Session mode for ${row.name}`}
              value={row.acpMode || 'auto'}
              onChange={(event) => onUpdateMode(row.name, event.target.value as AcpSeatMode)}
            >
              <option value="auto">auto — ACP when capable, else raw</option>
              <option value="acp">acp — force Agent Client Protocol</option>
              <option value="raw">raw — one-shot print mode</option>
            </select>
            {row.acpWarning ? (
              <p role="status" className="text-xs text-warning">
                {row.acpWarning}
              </p>
            ) : (
              <p className="text-[11px] text-base-content/50">
                Probe: {acpStatusLabel(row.acpStatus) || 'unknown'}. Default permissions are
                approve-reads unless this seat is configured for always-approve.
              </p>
            )}
          </div>

          <ProviderRateLimitFields
            providerKey={`cli:${row.name}`}
            autoFocus={focusProviderId === `cli:${row.name}`}
          />

          <div className="flex flex-wrap items-center justify-between border-t border-base-200 pt-2">
            <div>
              {row.status === 'configured' ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-error hover:bg-error/10"
                  onClick={() => onRemove(row.name)}
                  disabled={removePending}
                >
                  Remove
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => onAdd(row.name, row.cmd)}
                  disabled={addPending}
                >
                  Add
                </Button>
              )}
            </div>
            {(row.cmd || []).length > 0 && (row.cmd || [])[0] !== row.name && row.status === 'configured' ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => onUpdateCmd(row.name, [row.name])}
                disabled={addPending}
              >
                Reset to default
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export default function CliAgentsSettingsPane({
  focusProviderId = null,
  prefillCliName = null,
}: {
  focusProviderId?: string | null
  prefillCliName?: string | null
  /**
   * #1882 / **A-132** — the `surface` prop this pane used to take is **gone**, and
   * that is the move rather than a cleanup.
   *
   * It existed for exactly one control group: `hop-context`, the hop reading
   * preference, filed `every-user` inside a section filed `operator`. The gate it
   * drove was therefore a no-op in both surfaces, and no amount of gating could make
   * the control reachable — what a simple surface filters is the **section**. The
   * disclosure now renders in `RailPane.tsx`, declared in `RAIL_CONTROL_AUDIENCE`,
   * where `rail` is filed `every-user` and *is* one of the four rows the simple
   * surface offers.
   *
   * Every other control in this pane is seat wiring or provider credentials, i.e. the
   * question `cli-agents`' section row is filed on, so the pane declares no
   * per-control rows and has nothing left for a surface to decide. A prop that can
   * no longer select anything is dead metadata, and `noUnusedLocals` would refuse it
   * anyway; the one caller that passed it (`SettingsSheet.tsx`) drops it with this
   * commit.
   */
} = {}) {
  const { success, error: toastError } = useToast()
  const queryClient = useQueryClient()
  const configQuery = useQuery({
    queryKey: ['settings-cli-agents'],
    queryFn: () => fetchConfigSection('cli_agents'),
    retry: 1,
  })
  const catalogQuery = useQuery({
    queryKey: ['cli-agents'],
    queryFn: fetchCliAgents,
    retry: 1,
  })
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [cmdText, setCmdText] = useState('')
  const [showUnavailable, setShowUnavailable] = useState(false)
  const focusName = focusedCliName(focusProviderId)
  const [openCli, setOpenCli] = useState<string | null>(focusName)
  const openRef = useRef<HTMLDivElement | null>(null)

  // #2194 — the add form is this pane's own local state and reaches the server
  // only on submit, so a section switch used to discard a typed CLI name or a
  // half-written command line without a word. Nothing else in this pane is a
  // per-person preference any more: the hop-context disclosure moved to `RailPane`
  // in **A-132**, which is also why this pane has no draft but the add form's own
  // two fields. Submit already clears both, so a saved form un-registers on its own.
  useSettingsUnsavedDraft(
    'cli-agents',
    adding && (name.trim() || cmdText.trim())
      ? 'A CLI agent you added here has not been saved.'
      : null,
  )

  useEffect(() => {
    if (focusName) setOpenCli(focusName)
  }, [focusName])

  // The host-CLI tip's "Add provider" hands the detected name, so the
  // add form opens already filled from the same PATH-seeded catalog entry the
  // tip read. Ref-guarded so a re-render never stomps what the operator typed,
  // and gated on the catalog so the command is never guessed before it lands.
  const prefillAppliedRef = useRef<string | null>(null)
  useEffect(() => {
    const target = (prefillCliName || '').trim()
    if (!target || !catalogQuery.data) return
    if (prefillAppliedRef.current === target) return
    const entry = suggestedCliEntries(catalogQuery.data).find(
      (item) => item.name.toLowerCase() === target.toLowerCase(),
    )
    prefillAppliedRef.current = target
    setAdding(true)
    setName(entry?.name || target)
    setCmdText((entry?.cmd?.length ? entry.cmd : [target]).join(' '))
  }, [prefillCliName, catalogQuery.data])

  useEffect(() => {
    if (!openCli) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenCli(null)
    }
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && openRef.current?.contains(target)) return
      setOpenCli(null)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onPointer)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onPointer)
    }
  }, [openCli])

  const data = (configQuery.data?.data || {}) as Record<
    string,
    { cmd?: string[]; acp_mode?: AcpSeatMode }
  >
  const names = Object.keys(data)
  const configuredFromCatalog = configuredCliNames(catalogQuery.data)
  const configured = names.length > 0 ? names : configuredFromCatalog
  const rows = compactCliRows(catalogQuery.data, data, {
    showUnavailable,
    focusName,
  })

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['settings-cli-agents'] })
    void queryClient.invalidateQueries({ queryKey: ['cli-agents'] })
  }

  const addMutation = useMutation({
    mutationFn: (entry: { name: string; cmd: string[]; acp_mode?: AcpSeatMode }) => {
      const current = data[entry.name] || {}
      return patchConfigSection('cli_agents', {
        upsert: {
          [entry.name]: {
            ...current,
            cmd: entry.cmd,
            ...(entry.acp_mode ? { acp_mode: entry.acp_mode } : {}),
          },
        },
      })
    },
    onSuccess: (_void, entry) => {
      invalidate()
      setAdding(false)
      setName('')
      setCmdText('')
      success('CLI agent saved', `${entry.name} is now configured.`)
    },
    onError: (err: Error) => {
      toastError('Could not save CLI agent', err.message)
    },
  })

  const removeMutation = useMutation({
    mutationFn: (cliName: string) => patchConfigSection('cli_agents', { delete: [cliName] }),
    onSuccess: () => {
      invalidate()
      setOpenCli(null)
      success('CLI agent removed', 'Dropped from swarm_config.json. It may still appear as a suggestion if the binary is on PATH.')
    },
    onError: (err: Error) => {
      toastError('Could not remove CLI agent', err.message)
    },
  })

  // #1830 — both remove routes (the row control and the row's own settings
  // panel) go through this one state, so the second route cannot skip the
  // consent gate the first one has.
  const [pendingCliRemove, setPendingCliRemove] = useState<string | null>(null)

  const confirmCliRemove = async (cliName: string): Promise<ConfirmOutcome | void> => {
    try {
      await removeMutation.mutateAsync(cliName)
      setPendingCliRemove(null)
    } catch (err) {
      return { error: err instanceof Error ? err.message : 'Request failed.' }
    }
  }

  const handleAdd = (event: FormEvent) => {
    event.preventDefault()
    if (!name.trim() || !cmdText.trim()) return
    const cmd = splitCliString(cmdText)
    addMutation.mutate({ name: name.trim(), cmd })
  }

  const handleSuggestAdd = (cliName: string, cmd: string[]) => {
    addMutation.mutate({ name: cliName, cmd: cmd.length ? cmd : [cliName] })
  }

  const loading = configQuery.isPending || catalogQuery.isPending
  const failed = configQuery.isError && catalogQuery.isError
  // #642: a configured CLI whose rail seats still reference it cannot be
  // removed — greyed with the reason until the last dependent is gone.
  const cliUsage = (cliName: string) => {
    const count = providerDependents.cli(catalogQuery.data, cliName)
    return { count, locked: count > 0, tip: providerUsageLabel(count) }
  }

  const knownClis = catalogQuery.data?.known ?? catalogQuery.data?.clis ?? []
  const unconfiguredDrivers = knownClis.filter((c) => !configured.includes(c))

  return (
    <div className="space-y-4">
      <div>
        <h4 className="text-lg font-semibold">CLI agents</h4>
        <p className="mt-1 text-sm text-base-content/70">
          Only CLIs you add appear here and in the chat CLI dropdown. Startup
          discovers installed binaries without checking auth. Each CLI keeps its
          own login — Operating Swarm never stores those secrets.
        </p>
      </div>

      {loading ? (
        <p className="text-sm text-base-content/60">Loading CLI agents…</p>
      ) : failed ? (
        <Alert type="warning" icon={<AlertCircle className="h-5 w-5" />}>
          <span className="text-sm">Could not load cli_agents from config.</span>
        </Alert>
      ) : (
        <>
          {configured.length === 0 && !adding ? (
            <Alert type="info" icon={<Server className="h-5 w-5" />}>
              <span className="text-sm">No CLI agents configured yet.</span>
            </Alert>
          ) : null}

          {rows.length > 0 ? (
            <ul className="space-y-2" aria-label="CLI agents">
              {rows.map((row) => (
                <li
                  key={row.name}
                  data-testid={`cli-row-${row.name}`}
                  data-status={row.status}
                  className={`os-cli-agent-row flex items-center justify-between gap-3 rounded-lg border px-3 py-2 ${
                    row.status === 'configured'
                      ? 'border-base-300 bg-base-200/60'
                      : row.status === 'detected'
                        ? 'border-dashed border-base-300'
                        : 'border-base-300/70'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-mono text-sm">{row.name}</p>
                      <Badge size="xs" type={statusBadgeType(row.status)} outline>
                        {statusLabel(row.status)}
                      </Badge>
                      {row.acpStatus ? (
                        <span data-testid={`cli-acp-${row.name}`}>
                          <Badge
                            size="xs"
                            type={acpBadgeType(row.acpStatus)}
                            outline
                          >
                            {acpStatusLabel(row.acpStatus)}
                          </Badge>
                        </span>
                      ) : null}
                    </div>
                    <p className="truncate text-xs text-base-content/60">
                      {(row.cmd || []).join(' ') || '—'}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {row.status === 'detected' ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => handleSuggestAdd(row.name, row.cmd)}
                        disabled={addMutation.isPending}
                      >
                        Add
                      </Button>
                    ) : null}
                    {row.status === 'configured' ? (
                      (() => {
                        const usage = cliUsage(row.name)
                        return (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-testid={`cli-remove-${row.name}`}
                            onClick={() => {
                              // Consent first; the usage lock below is the
                              // separate correctness guard.
                              if (!usage.locked) setPendingCliRemove(row.name)
                            }}
                            disabled={removeMutation.isPending || usage.locked}
                            aria-disabled={usage.locked ? 'true' : undefined}
                            title={usage.locked ? usage.tip : undefined}
                          >
                            Remove
                          </Button>
                        )
                      })()
                    ) : null}
                    {row.status !== 'not-detected' ? (
                      <CliRowSettings
                        row={row}
                        open={openCli === row.name}
                        onOpen={() => setOpenCli(row.name)}
                        focusProviderId={focusProviderId}
                        panelRef={openRef}
                        onAdd={handleSuggestAdd}
                        onRemove={(cliName) => setPendingCliRemove(cliName)}
                        onUpdateCmd={(cliName, cmd) => addMutation.mutate({ name: cliName, cmd })}
                        onUpdateMode={(cliName, mode) =>
                          addMutation.mutate({
                            name: cliName,
                            cmd: data[cliName]?.cmd || row.cmd,
                            acp_mode: mode,
                          })
                        }
                        addPending={addMutation.isPending}
                        removePending={removeMutation.isPending}
                      />
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          <label className="flex w-fit cursor-pointer items-center gap-2 text-xs text-base-content/60">
            <input
              type="checkbox"
              className="toggle toggle-xs"
              checked={showUnavailable}
              onChange={(event) => setShowUnavailable(event.target.checked)}
            />
            Show unavailable
          </label>
        </>
      )}

      {adding ? (
        <form className="space-y-3 rounded-box border border-base-300 p-3" onSubmit={handleAdd}>
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold">Configure CLI Driver</span>
            <span className="text-xs text-base-content/60">Protocol-compliant drivers only</span>
          </div>

          {unconfiguredDrivers.length > 0 ? (
            <div className="space-y-1">
              <label className="text-xs text-base-content/70">Pick from catalog drivers</label>
              <div className="flex flex-wrap gap-1.5">
                {unconfiguredDrivers.map((dName) => (
                  <Button
                    key={dName}
                    type="button"
                    size="xs"
                    variant="outline"
                    className="font-mono text-xs"
                    onClick={() => {
                      setName(dName)
                      setCmdText(dName)
                    }}
                  >
                    <Plus className="h-3 w-3" />
                    {dName}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          <Input
            label="Name"
            name="cli-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. grok, claude, agy"
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            label="Command (space or quotes separated)"
            name="cli-cmd"
            value={cmdText}
            onChange={(event) => setCmdText(event.target.value)}
            placeholder="e.g. /usr/local/bin/grok or wrapper script"
            autoComplete="off"
            spellCheck={false}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!name.trim() || !cmdText.trim() || addMutation.isPending}
            >
              Save CLI agent
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" size="sm" onClick={() => setAdding(true)}>
            <Plus className="h-4 w-4" aria-hidden="true" />
            Add CLI agent
          </Button>
        </div>
      )}

      {/* REQ-889 Support Agent Scaffolding Card */}
      <div className="rounded-box border border-base-300 bg-base-200/50 p-3 text-xs space-y-1.5">
        <div className="flex items-center gap-1.5 font-semibold text-base-content/90">
          <Sparkles className="h-3.5 w-3.5 text-primary" />
          <span>Need a new agentic CLI not in the catalog?</span>
        </div>
        <p className="text-base-content/70 leading-relaxed">
          Agentic CLIs require protocol wiring (prompt injection flags, session resumption, model listing). Open Chat and ask the <strong className="text-base-content">Support Agent</strong> to scaffold and register a custom <code>BaseCliAgent</code> driver for your tool.
        </p>
      </div>

      {/* #1830 — the CLI entry goes; the binary on this machine does not. That
          distinction is why the dialog is worth opening: an operator who reads
          "Remove" as "uninstall" is guessing. */}
      <ConfirmDialog
        isOpen={pendingCliRemove !== null}
        testId="cli-remove-confirm"
        title={pendingCliRemove ? `Remove CLI agent "${pendingCliRemove}"?` : ''}
        confirmLabel="Remove CLI agent"
        onCancel={() => setPendingCliRemove(null)}
        onConfirm={() =>
          pendingCliRemove ? confirmCliRemove(pendingCliRemove) : undefined
        }
        consequence={
          pendingCliRemove ? (
            <>
              <p>
                Drops <strong>{pendingCliRemove}</strong> from swarm_config.json, so
                it leaves the CLI dropdown and any seat pointed at it stops
                resolving. This cannot be undone from Settings without typing the
                command again.
              </p>
              <p>
                The binary itself is <strong>not</strong> uninstalled and its login
                is untouched — this only forgets how swarm was told to call it.
              </p>
            </>
          ) : null
        }
      />
    </div>
  )
}
