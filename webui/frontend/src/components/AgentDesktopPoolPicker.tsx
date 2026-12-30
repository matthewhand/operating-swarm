import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Monitor, RefreshCw } from 'lucide-react'
import { useOptionalToast } from './DaisyUI'
import {
  EMPTY_DESKTOP_POOL_CONFIG,
  desktopPoolDenied,
  retryDesktopPool,
  fetchAgentDesktopPool,
  fetchDesktopPoolDesktops,
  saveAgentDesktopPool,
  type DesktopPoolConfig,
  type DesktopPoolDriver,
  type DesktopPoolMode,
} from '../lib/desktopPool'

export interface AgentDesktopPoolPickerProps {
  agentId: string
  active: boolean
  queryScope?: string
}

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'available':
      return 'badge-success'
    case 'leased':
      return 'badge-warning'
    case 'auth_required':
      return 'badge-info'
    default:
      return 'badge-error'
  }
}

function driverBadgeClass(driver: string): string {
  switch (driver.toLowerCase()) {
    case 'vnc':
      return 'badge-primary'
    case 'rdp':
      return 'badge-secondary'
    case 'adb':
      return 'badge-accent'
    default:
      return 'badge-ghost'
  }
}

function scopedPoolKey(base: string, agentId: string, scope?: string) {
  return scope === undefined ? [base, agentId] : [base, scope, agentId]
}

export default function AgentDesktopPoolPicker({ agentId, active, queryScope }: AgentDesktopPoolPickerProps) {
  const toast = useOptionalToast()
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<DesktopPoolConfig>(EMPTY_DESKTOP_POOL_CONFIG)
  const [ttlInput, setTtlInput] = useState<string>(String(EMPTY_DESKTOP_POOL_CONFIG.ttl_seconds))
  const [dirty, setDirty] = useState(false)
  const activeAgentRef = useRef({agentId, queryScope})
  activeAgentRef.current = {agentId, queryScope}

  const configQuery = useQuery({
    queryKey: scopedPoolKey('agent-desktop-pool', agentId, queryScope),
    queryFn: () => fetchAgentDesktopPool(agentId),
    enabled: active && Boolean(agentId),
    retry: retryDesktopPool,
  })

  const desktopsQuery = useQuery({
    queryKey: scopedPoolKey('desktop-pool-desktops', agentId, queryScope),
    queryFn: () => fetchDesktopPoolDesktops(agentId),
    enabled: active && Boolean(agentId),
    retry: retryDesktopPool,
  })

  useEffect(() => {
    setDraft(EMPTY_DESKTOP_POOL_CONFIG)
    setTtlInput(String(EMPTY_DESKTOP_POOL_CONFIG.ttl_seconds))
    setDirty(false)
  }, [agentId, queryScope])

  useEffect(() => {
    if (configQuery.data?.desktop_pool && !dirty) {
      setDraft(configQuery.data.desktop_pool)
      setTtlInput(String(configQuery.data.desktop_pool.ttl_seconds))
    }
  }, [configQuery.data, dirty])

  const saveMutation = useMutation({
    mutationFn: (vars: { savedAgentId: string; savedScope?: string; config: DesktopPoolConfig }) =>
      saveAgentDesktopPool(vars.savedAgentId, vars.config),
    onSuccess: (res, vars) => {
      queryClient.setQueryData(scopedPoolKey('agent-desktop-pool', vars.savedAgentId, vars.savedScope), res)
      if (activeAgentRef.current.agentId === vars.savedAgentId && activeAgentRef.current.queryScope === vars.savedScope) {
        setDraft(res.desktop_pool)
        setTtlInput(String(res.desktop_pool.ttl_seconds))
        setDirty(false)
      }
      toast?.success('Desktop pool', 'Settings saved')
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Failed to save desktop pool settings'
      toast?.error('Desktop pool', msg)
    },
  })

  const updateDraft = (patch: Partial<DesktopPoolConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }))
    setDirty(true)
  }

  const toggleDesktop = (desktopId: string) => {
    const exists = draft.desktop_ids.includes(desktopId)
    const nextIds = exists
      ? draft.desktop_ids.filter((id) => id !== desktopId)
      : [...draft.desktop_ids, desktopId]
    updateDraft({ desktop_ids: nextIds })
  }

  const handleTtlChange = (raw: string) => {
    setTtlInput(raw)
    setDirty(true)
    if (raw.trim() === '') return
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) {
      setDraft((prev) => ({ ...prev, ttl_seconds: parsed }))
    }
  }

  const handleSave = () => {
    const trimmedTtl = ttlInput.trim()
    const resolvedTtl =
      trimmedTtl === ''
        ? EMPTY_DESKTOP_POOL_CONFIG.ttl_seconds
        : Math.max(10, Math.min(3600, Number.parseInt(trimmedTtl, 10) || EMPTY_DESKTOP_POOL_CONFIG.ttl_seconds))
    const nextConfig: DesktopPoolConfig = { ...draft, ttl_seconds: resolvedTtl }
    setTtlInput(String(resolvedTtl))
    saveMutation.mutate({ savedAgentId: agentId, savedScope: queryScope, config: nextConfig })
  }

  const desktops = desktopsQuery.data?.desktops ?? []
  const fixedMissingDesktops = draft.mode === 'fixed' && draft.desktop_ids.length === 0
  if ([configQuery.error, desktopsQuery.error, saveMutation.variables?.savedAgentId === agentId && saveMutation.variables?.savedScope === queryScope && saveMutation.error].some(desktopPoolDenied)) {
    return <p role="status">Desktop pool requires operator access.</p>
  }

  const configBlocked = configQuery.isLoading || configQuery.isError

  return (
    <section
      className="rounded-box border border-base-300 bg-base-200/40 p-3 space-y-3"
      data-testid="agent-desktop-pool-picker"
      aria-label="Desktop pool configuration"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Monitor className="h-4 w-4 text-base-content/70" />
          <h4 className="text-sm font-semibold">Desktop pool</h4>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-xs gap-1"
          data-testid="desktop-pool-refresh"
          onClick={() => {
            void configQuery.refetch()
            void desktopsQuery.refetch()
          }}
          disabled={desktopsQuery.isFetching}
        >
          <RefreshCw className={`h-3 w-3 ${desktopsQuery.isFetching ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <p className="text-xs text-base-content/60">
        Assign shared VNC, RDP, or ADB desktops from the desktop-pool hub. Leases are acquired for each
        turn and released automatically when the turn ends.
      </p>

      {configQuery.isError ? (
        <p className="text-xs text-error" data-testid="desktop-pool-config-error">
          Could not load saved desktop-pool configuration. Refresh to retry before saving.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Desktop pool mode">
        {(
          [
            { id: 'off', label: 'Off' },
            { id: 'fixed', label: 'Fixed' },
            { id: 'auto', label: 'Auto-select idle' },
          ] as { id: DesktopPoolMode; label: string }[]
        ).map((opt) => (
          <label
            key={opt.id}
            className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs ${
              draft.mode === opt.id
                ? 'border-primary bg-primary/10 font-medium'
                : 'border-base-300 bg-base-100/60'
            }`}
          >
            <input
              type="radio"
              name={`desktop-pool-mode-${agentId}`}
              className="radio radio-xs"
              checked={draft.mode === opt.id}
              data-testid={`desktop-pool-mode-${opt.id}`}
              onChange={() => updateDraft({ mode: opt.id })}
            />
            <span>{opt.label}</span>
          </label>
        ))}
      </div>

      {draft.mode !== 'off' ? (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {draft.mode === 'auto' ? (
              <>
                <label className="form-control w-full">
                  <span className="label-text text-xs text-base-content/70">Driver filter</span>
                  <select
                    className="select select-bordered select-xs mt-1"
                    data-testid="desktop-pool-driver-filter"
                    value={draft.driver}
                    onChange={(e) => updateDraft({ driver: e.target.value as DesktopPoolDriver })}
                  >
                    <option value="">Any driver</option>
                    <option value="vnc">VNC</option>
                    <option value="rdp">RDP</option>
                    <option value="adb">ADB</option>
                  </select>
                </label>

                <label className="form-control w-full">
                  <span className="label-text text-xs text-base-content/70">OS filter</span>
                  <input
                    type="text"
                    className="input input-bordered input-xs mt-1"
                    placeholder="e.g. linux, windows"
                    data-testid="desktop-pool-os-filter"
                    value={draft.os}
                    onChange={(e) => updateDraft({ os: e.target.value })}
                  />
                </label>
              </>
            ) : null}

            <label className="form-control w-full">
              <span className="label-text text-xs text-base-content/70">Lease TTL (s)</span>
              <input
                type="number"
                min={10}
                max={3600}
                placeholder="300"
                className="input input-bordered input-xs mt-1"
                data-testid="desktop-pool-ttl"
                value={ttlInput}
                onChange={(e) => handleTtlChange(e.target.value)}
              />
            </label>
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-base-content/70">
              {draft.mode === 'fixed' ? 'Assigned desktops' : 'Candidate desktops (optional)'}
            </span>
            {desktopsQuery.isLoading ? (
              <p className="text-xs text-base-content/60">Loading desktops from hub…</p>
            ) : desktopsQuery.isError ? (
              <p className="text-xs text-warning" data-testid="desktop-pool-hub-error">
                Could not reach desktop-pool hub. You can still keep saved selections.
              </p>
            ) : desktops.length === 0 ? (
              <p className="text-xs text-base-content/60">No desktops reported by the hub.</p>
            ) : (
              <ul className="space-y-1" data-testid="desktop-pool-list">
                {desktops.map((desk) => {
                  const checked = draft.desktop_ids.includes(desk.id)
                  return (
                    <li key={desk.id}>
                      <label className="flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-base-300 bg-base-100/60 px-2.5 py-1.5 text-xs hover:bg-base-100">
                        <span className="flex min-w-0 items-center gap-2">
                          <input
                            type="checkbox"
                            className="checkbox checkbox-xs"
                            checked={checked}
                            data-testid={`desktop-pool-check-${desk.id}`}
                            onChange={() => toggleDesktop(desk.id)}
                          />
                          <span className="truncate font-medium">{desk.id}</span>
                          <span
                            className={`badge badge-xs uppercase ${driverBadgeClass(desk.driver)}`}
                            data-testid={`desktop-pool-driver-${desk.id}`}
                          >
                            {desk.driver}
                          </span>
                          {desk.os ? (
                            <span className="hidden truncate text-base-content/60 sm:inline">
                              {desk.os}
                            </span>
                          ) : null}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {desk.leased_by ? (
                            <span className="text-[11px] text-base-content/60">{desk.leased_by}</span>
                          ) : null}
                          <span
                            className={`badge badge-xs ${statusBadgeClass(desk.status)}`}
                            data-testid={`desktop-pool-status-${desk.id}`}
                          >
                            {desk.status}
                          </span>
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
            {fixedMissingDesktops ? (
              <p className="text-xs text-warning" data-testid="desktop-pool-fixed-validation">
                Select at least one desktop when using Fixed mode.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          className="btn btn-primary btn-xs"
          data-testid="desktop-pool-save"
          disabled={!dirty || configBlocked || fixedMissingDesktops || saveMutation.isPending}
          onClick={handleSave}
        >
          {saveMutation.isPending ? 'Saving…' : 'Save desktop pool'}
        </button>
      </div>
    </section>
  )
}
