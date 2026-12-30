import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { apiPut } from '../lib/api'
import { useSettingsUnsavedDraft } from './settings/unsavedEdits'
// #2059: the sandbox payload, its query key and the probe endpoint live in
// `lib/sandboxSettings` so this pane and the edit-agent pane's chooser read ONE
// fetch. A second inline `useQuery` for the same payload is how two surfaces
// start disagreeing about what is configured.
import {
  probeSandboxProvider,
  useSandboxSettings,
  type SandboxSettings,
} from '../lib/sandboxSettings'

export type {
  SandboxProbeResult,
  SandboxProviderDescriptor,
  SandboxSettings,
} from '../lib/sandboxSettings'

const PROVIDER_HELP: Record<string, string> = {
  none: 'Execution tools are not attached to any agent. Safe default.',
  bare_metal: 'Agents execute Python/Bash directly on this host with no isolation.',
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return 'Could not load sandbox settings.'
}

const SANDBOXES_SECTION = 'sandboxes'

export default function SandboxesSettingsPane() {
  const queryClient = useQueryClient()
  const settingsQuery = useSandboxSettings()

  const [provider, setProvider] = useState<string>('none')
  const [timeoutSeconds, setTimeoutSeconds] = useState<number>(30)
  const [inheritEnv, setInheritEnv] = useState<boolean>(true)
  const [confirmDangerous, setConfirmDangerous] = useState<boolean>(false)
  const [dirty, setDirty] = useState<boolean>(false)
  const [providerChosen, setProviderChosen] = useState(false)

  // #2194 — this pane ALREADY had a `dirty` flag and an explicit "Unsaved changes"
  // hint, which is why the audit listed it as handled. The flag is local and dies
  // with the pane, so the sheet never heard about it and the work was still thrown
  // away on a section switch. Reusing the flag rather than diffing the fields is
  // deliberate: the pane already owns the definition, and a second definition here
  // is the thing that would drift from it.
  useSettingsUnsavedDraft(
    SANDBOXES_SECTION,
    dirty ? 'The sandbox settings have not been saved.' : null,
  )

  // Sync local state from the server payload whenever it arrives.
  useEffect(() => {
    const data = settingsQuery.data
    if (!data) return
    setProvider(data.provider)
    setTimeoutSeconds(data.timeout_seconds ?? 30)
    setInheritEnv(data.inherit_env ?? data.provider === 'bare_metal')
    setConfirmDangerous(Boolean(data.dangerous_confirmed))
    setDirty(false)
    setProviderChosen(false)
  }, [settingsQuery.data])

  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      apiPut<SandboxSettings>('/v1/settings/sandbox/', body),
    onSuccess: (saved) => {
      queryClient.setQueryData(['settings-sandbox'], saved)
      setProvider(saved.provider)
      setTimeoutSeconds(saved.timeout_seconds ?? 30)
      setInheritEnv(saved.inherit_env ?? saved.provider === 'bare_metal')
      setConfirmDangerous(Boolean(saved.dangerous_confirmed))
      setDirty(false)
      setProviderChosen(false)
    },
  })

  const probe = useMutation({
    // #2059: the shared probe helper, so "how do we ask the server" has one
    // answer for both surfaces that ask it.
    mutationFn: (target: string) => probeSandboxProvider(target),
  })

  if (settingsQuery.isPending) {
    return (
      <p className="text-sm text-base-content/60" data-testid="settings-sandboxes-pane">
        Loading sandbox settings…
      </p>
    )
  }

  if (settingsQuery.isError || !settingsQuery.data) {
    return (
      <div className="space-y-3" data-testid="settings-sandboxes-pane">
        <p className="text-sm text-error">{errorMessage(settingsQuery.error)}</p>
      </div>
    )
  }

  const readOnly = settingsQuery.data.read_only === true
  const blocked = settingsQuery.data.unavailable_provider
  const providers = settingsQuery.data.providers ?? []
  const selected = providers.find((p) => p.id === provider)
  const saveError = save.error ? errorMessage(save.error) : null

  return (
    <div className="space-y-4" data-testid="settings-sandboxes-pane">
      <p className="text-xs text-base-content/60">
        Sandbox provider for agent code-execution tools. The default (None) attaches no
        execution tools.
      </p>

      {readOnly && (
        <p role="status" className="text-sm">Shared login is read-only. Sign in with a personal account to change or test sandbox settings.</p>
      )}
      {blocked && (
        <section role="status" className="rounded-xl border border-warning/40 p-3 text-sm" data-testid="sandbox-unavailable-provider">
          <strong>{blocked.label} unavailable</strong>
          <p>{blocked.detail}</p>
          <p className="mt-1 text-xs text-base-content/70">{blocked.operator_hint}</p>
          <p className="mt-1 text-xs">Choose None to clear the unavailable setting.</p>
        </section>
      )}
      <div className="grid gap-2" role="radiogroup" aria-label="Sandbox provider">
        {providers.map((p) => {
          const active = p.id === provider
          return (
            <button
              key={p.id}
              type="button"
              disabled={readOnly}
              role="radio"
              aria-checked={active}
              data-testid={`sandbox-provider-${p.id}`}
              onClick={() => {
                setProvider(p.id)
                setProviderChosen(true)
                if (p.id === 'bare_metal') {
                  setInheritEnv(true)
                }
                setDirty(true)
                probe.reset()
              }}
              className={`rounded-xl border p-3 text-left transition-colors ${
                active
                  ? 'border-primary bg-primary/10'
                  : 'border-base-300 hover:border-base-content/30'
              }`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{p.label}</span>
                {p.dangerous ? (
                  <span
                    className="badge badge-error badge-sm"
                    data-testid="sandbox-dangerous-badge"
                  >
                    dangerous
                  </span>
                ) : p.id === 'none' ? (
                  <span className="badge badge-ghost badge-sm">default</span>
                ) : null}
                {(p.requires ?? []).map((req) => (
                  <span key={req} className="badge badge-outline badge-xs">
                    {req}
                  </span>
                ))}
              </div>
              <p className="mt-1 text-xs text-base-content/70">{p.description}</p>
              {active ? (
                <p className="mt-1 text-xs text-base-content/50">{PROVIDER_HELP[p.id]}</p>
              ) : null}
            </button>
          )
        })}
      </div>

      {provider === 'none' ? (
        <p className="text-xs text-base-content/50" data-testid="sandbox-tools-off-note">
          No execution tools are attached. Pick Bare metal host to equip
          agents with sandbox_run_bash / sandbox_run_python / file tools.
        </p>
      ) : (
        <p className="text-xs text-base-content/60" data-testid="sandbox-tools-on-note">
          Execution tools attach automatically: sandbox_run_bash, sandbox_run_python,
          sandbox_read_file, sandbox_write_file.
        </p>
      )}

      <label className="block text-sm">
        <span className="text-xs font-semibold uppercase tracking-wide text-base-content/50">
          Timeout (seconds)
        </span>
        <input
          disabled={readOnly}
          type="number"
          min={1}
          max={600}
          className="input input-bordered mt-1 w-32"
          value={timeoutSeconds}
          data-testid="sandbox-timeout-input"
          onChange={(e) => {
            setTimeoutSeconds(Number(e.target.value) || 30)
            setDirty(true)
          }}
        />
      </label>

      {provider === 'bare_metal' ? (
        <div className="space-y-2 rounded-xl border border-error/40 p-3" data-testid="bare-metal-options">
          <label className="flex items-start gap-2 text-sm" data-testid="sandbox-confirm-dangerous">
            <input
              disabled={readOnly}
              type="checkbox"
              className="checkbox checkbox-sm checkbox-error mt-0.5"
              checked={confirmDangerous}
              onChange={(e) => {
                setConfirmDangerous(e.target.checked)
                setDirty(true)
              }}
            />
            <span>
              I understand this runs unsandboxed on this host with swarm&apos;s privileges
              (dangerous).
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm" data-testid="sandbox-inherit-env">
            <input
              disabled={readOnly}
              type="checkbox"
              className="checkbox checkbox-sm mt-0.5"
              checked={inheritEnv}
              onChange={(e) => {
                setInheritEnv(e.target.checked)
                setDirty(true)
              }}
            />
            <span>
              Inherit the full host environment so git, gh, docker, and other CLIs keep
              their credentials.
            </span>
          </label>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={
            readOnly ||
            !dirty ||
            (Boolean(blocked) && !providerChosen) ||
            save.isPending ||
            (provider === 'bare_metal' && !confirmDangerous)
          }
          data-testid="sandbox-save"
          onClick={() =>
            save.mutate({
              provider,
              enable_sandbox_tools: provider !== 'none',
              timeout_seconds: timeoutSeconds,
              confirm_dangerous: provider === 'bare_metal' && confirmDangerous,
              inherit_env: inheritEnv,
            })
          }
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={readOnly || probe.isPending}
          data-testid="sandbox-test"
          onClick={() => probe.mutate(blocked && !providerChosen ? blocked.id : provider)}
        >
          {probe.isPending ? 'Testing…' : 'Test provider'}
        </button>
        {dirty ? (
          <span className="text-xs text-base-content/50" data-testid="sandbox-dirty-hint">
            Unsaved changes
          </span>
        ) : null}
      </div>

      {saveError ? (
        <p className="text-sm text-error" data-testid="sandbox-save-error" role="alert">
          {saveError}
        </p>
      ) : null}
      {save.isSuccess && !dirty ? (
        <p className="text-sm text-success" data-testid="sandbox-save-ok">
          Saved.
        </p>
      ) : null}

      {probe.error ? (
        <p className="text-sm text-error" data-testid="sandbox-probe-error" role="alert">
          {errorMessage(probe.error)}
        </p>
      ) : null}
      {probe.data ? (
        <div
          className={`rounded-xl border p-3 text-sm ${
            probe.data.ok ? 'border-success bg-success/10' : 'border-error bg-error/10'
          }`}
          data-testid="sandbox-probe-result"
        >
          <span className="font-semibold">{probe.data.ok ? 'OK' : 'Failed'}</span> —{' '}
          {probe.data.detail}
          {typeof (probe.data.latency_ms ?? probe.data.duration_ms) === 'number' ? (
            <span className="ml-1 text-xs text-base-content/50">
              ({Math.round(probe.data.latency_ms ?? probe.data.duration_ms ?? 0)} ms)
            </span>
          ) : null}
          {/* A failed probe names its failure class and the operator path. */}
          {!probe.data.ok && probe.data.classification ? (
            <span
              className="ml-1 font-mono text-xs"
              data-testid="sandbox-probe-classification"
            >
              [{probe.data.classification}]
            </span>
          ) : null}
          {!probe.data.ok && probe.data.operator_hint ? (
            <p
              className="mt-2 rounded-lg bg-base-200 p-2 font-mono text-xs break-words"
              data-testid="sandbox-probe-hint"
            >
              {probe.data.operator_hint}
            </p>
          ) : null}
        </div>
      ) : null}

      {selected && provider === 'bare_metal' ? (
        <p className="text-xs text-base-content/50">
          {PROVIDER_HELP.bare_metal}
        </p>
      ) : null}
    </div>
  )
}
