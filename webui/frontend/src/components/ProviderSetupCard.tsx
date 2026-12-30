/**
 * #894 — in-chat interactive provider setup card for the bootstrap
 * Admin/Support agent. Rendered inside the transcript when the bootstrap
 * reply includes a `swarm-provider-setup` fence: the first-time user picks
 * a provider preset, points the profile at a credential, probes the
 * connection, and upgrades the Admin bot off the bootstrap provider without
 * ever leaving the chat.
 *
 * #1827 — the preset pills come from the backend vendor catalogue
 * (`useVendorCatalog`), so this card has no vendor list of its own.
 *
 * #1828 — the credential is **write-only**. This card used to submit the value
 * pasted into its masked "API key" box, which was two problems at once: the API
 * refuses any credential that is not a `${NAME}` reference (400
 * `plaintext_secret`), so the save could never succeed, and it put a live secret
 * in a request body on its way to a server that has no way to accept it.
 *
 * The card now collects the *reference* — the environment variable's name, which
 * is what OpenRig stores — and the pasted value never leaves the browser. The
 * value box exists so the operator can check their paste before running the
 * export command the card prints; that is the one place a labelled reveal is
 * warranted, and it is gone the moment the profile is saved.
 */
import { useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { useMutation } from '@tanstack/react-query'
import { Button, Input, useToast } from './DaisyUI'
import SecretField from './settings/SecretField'
import {
  providerPresetById,
  providerPresets,
  type ProviderSetupCardSpec,
} from '../lib/providerSetupCard'
import { useVendorCatalog } from '../lib/providerVendors'
import { testLlmProfile, upsertLlmProfile } from '../lib/api'

export interface ProviderSetupCardProps {
  spec: ProviderSetupCardSpec
  /** Disable once the configuration has been saved (Answered state). */
  disabled?: boolean
}

type ModelCatalogState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; models: string[] }
  | { phase: 'error'; message: string }

type ProbeState =
  | { phase: 'idle' }
  | { phase: 'testing' }
  | { phase: 'ok'; detail: string }
  | { phase: 'error'; message: string }

export default function ProviderSetupCard({ spec, disabled = false }: ProviderSetupCardProps) {
  const { success, error: toastError } = useToast()
  const catalog = useVendorCatalog()
  const presets = useMemo(() => providerPresets(catalog), [catalog])
  const [pickedProvider, setPickedProvider] = useState('')
  // Base URL, model and the credential's env-var name are overrides, not
  // values: unset means "whatever the catalogue's pill for this vendor says".
  // The catalogue arrives asynchronously and a `useState` initialiser would
  // have frozen the empty pre-fetch answer for the life of the card — which is
  // how a hardcoded provider used to become a permanent silent default.
  const [baseUrlOverride, setBaseUrlOverride] = useState<string | null>(null)
  const [modelOverride, setModelOverride] = useState<string | null>(null)
  const [keyEnvOverride, setKeyEnvOverride] = useState<string | null>(null)
  // #1828 two separate things. `pastedKey` is a value the operator has just
  // pasted: it never leaves the browser and is never submitted. It exists so a
  // mis-paste can be caught before it is committed to the host.
  const [pastedKey, setPastedKey] = useState('')
  const [probe, setProbe] = useState<ProbeState>({ phase: 'idle' })
  const [configured, setConfigured] = useState(false)
  const [catalogueReceipt, setCatalogueReceipt] = useState<{ scope: string; state: ModelCatalogState } | null>(null)
  const modelCatalogId = useId()
  // Response ownership: a slow old result must never offer models for a
  // different provider, endpoint, credential, or a newer refresh.
  const catalogueGeneration = useRef(0)
  const probeGeneration = useRef(0)

  // The fence's requested vendor when the catalogue declares it, else the first
  // pill. Both are read from the catalogue, so before it lands the card has no
  // vendor and no fields — which is the honest state, not a stale default.
  // One id drives the pill, the fields, and the save. The fence's vendor wins
  // when the catalogue actually lists it; otherwise the first pill does. Using
  // the first pill for the radio and a different id for the fields saved a
  // profile the operator had not selected.
  const requested = spec.defaultProvider || 'openai'
  const catalogueHasRequested = presets.some((row) => row.id === requested)
  const providerId = pickedProvider || (catalogueHasRequested ? requested : presets[0]?.id) || ''
  const preset = useMemo(
    () => providerPresetById(providerId, catalog),
    [providerId, catalog],
  )
  const baseUrl = baseUrlOverride ?? preset?.baseUrl ?? ''
  const model = modelOverride ?? ''
  // #1828 the credential reference, resolved the same override-first way as the
  // other two fields: unset means the catalogue's name for this vendor.
  const keyEnv = keyEnvOverride ?? preset?.apiKeyEnv ?? ''

  const catalogueContext = JSON.stringify([providerId, baseUrl.trim(), keyEnv.trim()])
  const modelCatalog: ModelCatalogState = catalogueReceipt?.scope === catalogueContext ? catalogueReceipt.state : { phase: 'idle' }
  const catalogueContextRef = useRef(catalogueContext)
  catalogueContextRef.current = catalogueContext
  const probeContext = JSON.stringify([catalogueContext, model.trim()])
  const probeContextRef = useRef(probeContext)
  probeContextRef.current = probeContext

  const clearProbe = () => {
    probeGeneration.current += 1
    setProbe({ phase: 'idle' })
  }
  const clearCatalogueAndProbe = () => {
    catalogueGeneration.current += 1
    setCatalogueReceipt(null)
    clearProbe()
  }

  const refreshModels = async () => {
    const generation = ++catalogueGeneration.current
    const scope = catalogueContext
    const current = () => catalogueGeneration.current === generation && catalogueContextRef.current === scope
    const publish = (state: ModelCatalogState) => setCatalogueReceipt({ scope, state })
    publish({ phase: 'loading' })
    try {
      // Metadata only: no model argument, no completions, no saved health.
      const result = await testLlmProfile({
        action: 'list_models',
        base_url: baseUrl.trim(),
        api_key_env: keyEnv.trim() || preset?.apiKeyEnv || undefined,
      })
      if (!current()) return
      if (!result.ok) {
        publish({ phase: 'error', message: result.hint || result.error_class || 'Could not list models.' })
        return
      }
      const models = [...new Set((result.models ?? []).filter((id) => typeof id === 'string' && !!id.trim()))]
      publish({ phase: 'ready', models })
    } catch (err: unknown) {
      if (current()) publish({ phase: 'error', message: err instanceof Error ? err.message : 'Could not list models.' })
    }
  }

  const pickProvider = (id: string) => {
    setPickedProvider(id)
    setBaseUrlOverride(null)
    setModelOverride(null)
    // A pasted value belongs to the vendor it was pasted for, so it goes with
    // the switch; the env name falls back to the new vendor's catalogue hint.
    setKeyEnvOverride(null)
    setPastedKey('')
    clearCatalogueAndProbe()
  }

  const probeMutation = useMutation({
    mutationFn: async (scope: { generation: number; context: string; baseUrl: string; keyEnv?: string; model?: string }) => {
      return testLlmProfile({
        base_url: scope.baseUrl,
        api_key_env: scope.keyEnv,
        model: scope.model,
      })
    },
    onMutate: (scope) => {
      if (probeGeneration.current === scope.generation && probeContextRef.current === scope.context) {
        setProbe({ phase: 'testing' })
      }
    },
    onSuccess: (result, scope) => {
      if (probeGeneration.current !== scope.generation || probeContextRef.current !== scope.context) return
      const latency = result.latency_ms != null ? ` · ${result.latency_ms}ms` : ''
      if (result.ok && !result.error_class) {
        setProbe({ phase: 'ok', detail: `Connected${latency}` })
      } else {
        setProbe({ phase: 'error', message: result.hint || result.error_class || 'Probe failed.' })
      }
    },
    onError: (err: unknown, scope) => {
      if (probeGeneration.current !== scope.generation || probeContextRef.current !== scope.context) return
      setProbe({
        phase: 'error',
        message: err instanceof Error ? err.message : 'Probe failed.',
      })
    },
  })

  const saveMutation = useMutation({
    mutationFn: async () => {
      return upsertLlmProfile({
        id: providerId,
        model: model.trim(),
        base_url: baseUrl.trim() || undefined,
        provider: providerId,
        // #1828 the reference, never the value. A blank reference is omitted
        // rather than sent as `""`, because an empty submit must not clear a
        // stored credential — that is a server-side rule, and this keeps the
        // client from arguing with it.
        ...(keyEnv.trim() ? { api_key_env: keyEnv.trim() } : {}),
        set_default: true,
      })
    },
    onSuccess: () => {
      setConfigured(true)
      // #1828 the pasted value has done its only job — letting the operator
      // check it before they commit it to the host. It is never transmitted, so
      // dropping it here is what keeps a live key out of this component's state
      // for the rest of the conversation's life.
      setPastedKey('')
      success(
        'Provider saved',
        `${preset?.label ?? providerId} · ${model.trim()} is now the workspace default. The key must already be on the host as ${keyEnv.trim() || 'the catalogue environment variable'}.`,
      )
    },
    onError: (err: unknown) => {
      toastError(
        'Save failed',
        err instanceof Error ? err.message : 'Could not save the provider.',
      )
    },
  })

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    if (disabled || configured || !providerId || !model.trim() || saveMutation.isPending) return
    saveMutation.mutate()
  }

  const lockInputs = disabled || configured
  const savedLabel = preset?.label ?? providerId
  const hostKey = keyEnv.trim() || 'the catalogue environment variable'
  // "Connected" is reserved for a probe that succeeded. Saving only stores the
  // profile and makes it the workspace default; the key never leaves this page.
  const configuredCopy = probe.phase === 'ok'
    ? `✓ Connected to ${savedLabel} · ${model}. Saved as the workspace default. The key must already be on the host as ${hostKey}.`
    : `Saved ${savedLabel} · ${model} as the workspace default. The key must already be on the host as ${hostKey}. This save did not probe the connection.`

  return (
    <div
      className="os-provider-setup-card"
      role="form"
      aria-label="Provider setup"
      data-testid="provider-setup-card"
      data-configured={configured ? 'true' : 'false'}
    >
      {configured ? (
        <p className="os-provider-setup-configured" data-testid="provider-setup-configured">
          {configuredCopy}
        </p>
      ) : (
        <>
          <p className="os-provider-setup-title">Configure your inference provider</p>
          <div className="os-provider-setup-groups">
            {(['cloud', 'local'] as const).map((group) => (
              <div key={group} className="os-provider-setup-group">
                <span className="os-provider-setup-group-label">
                  {group === 'cloud' ? 'Cloud' : 'Local / self-hosted'}
                </span>
                <div className="os-provider-setup-pills" role="radiogroup" aria-label={`${group} providers`}>
                  {presets.filter((row) => row.group === group).map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      role="radio"
                      aria-checked={providerId === row.id}
                      className={`os-provider-setup-pill${providerId === row.id ? ' os-provider-setup-pill--active' : ''}`}
                      disabled={lockInputs}
                      onClick={() => pickProvider(row.id)}
                    >
                      {row.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <form className="os-provider-setup-fields" onSubmit={onSubmit}>
            {/* #1828 — one write-only credential field, shared with the Settings
                profile form. It renders no input at all once a credential is
                stored, so there is nothing for a value to leak into. */}
            <SecretField
              label="API key (from environment)"
              name="provider-key-env"
              testId="provider-setup-credential"
              value={keyEnv}
              onChange={(value) => {
                setKeyEnvOverride(value)
                clearCatalogueAndProbe()
              }}
              envHint={preset?.apiKeyEnv}
              configured={configured}
              // Once saved, the name the server holds is what was just submitted,
              // and the editor's value is the same string. Passed separately
              // anyway so the configured face never has to reach for editor state.
              storedEnvName={keyEnv.trim()}
              // The reference is a variable name, not a secret: unmasked, no
              // reveal. A reveal on it would be a control that hides nothing.
              sensitive={false}
              disabled={lockInputs || preset?.needsKey === false}
              emptyState={
                preset?.needsKey === false
                  ? `No credential needed for ${preset.label}. The model is reachable without one.`
                  : `OpenRig never stores a key. Put it in ${preset?.apiKeyEnv ?? 'an environment variable'} on this host, then save — the profile reads it from there.`
              }
            />
            {/* #1828 — the one place a *value* is entered. `sensitive` masks it and
                offers the labelled reveal, and it exists only in this state: once
                the profile is saved the card flips to the configured face, which
                renders no input and no reveal at all. The value is never
                submitted — the card prints the export command instead. */}
            {preset?.needsKey !== false && !configured ? (
              <SecretField
                label="Your key (not sent anywhere)"
                name="provider-pasted-key"
                testId="provider-setup-paste"
                value={pastedKey}
                onChange={setPastedKey}
                envHint={keyEnv.trim() || undefined}
                configured={false}
                sensitive
                disabled={lockInputs}
                emptyState={
                  <>
                    Paste the key your provider gave you, to check the paste
                    before you commit it. It stays in this browser and is never
                    sent anywhere. Put it on the host as{' '}
                    <code className="rounded bg-base-300 px-1">
                      export {keyEnv.trim() || 'YOUR_ENV_VAR'}
                    </code>
                    , then save.
                  </>
                }
              />
            ) : null}
            <Input
              label="Base URL"
              name="provider-base-url"
              value={baseUrl}
              onChange={(event) => {
                setBaseUrlOverride(event.target.value)
                clearCatalogueAndProbe()
              }}
              disabled={lockInputs}
            />
            <Input
              label="Default model"
              name="provider-model"
              value={model}
              onChange={(event) => {
                setModelOverride(event.target.value)
                clearProbe()
              }}
              list={modelCatalog.phase === 'ready' ? modelCatalogId : undefined}
              placeholder="Choose or enter exact model ID"
              disabled={lockInputs}
            />

            {modelCatalog.phase === 'ready' ? (
              <datalist id={modelCatalogId}>
                {modelCatalog.models.map((id) => <option key={id} value={id} />)}
              </datalist>
            ) : null}
            {modelCatalog.phase === 'ready' || modelCatalog.phase === 'error' ? (
              <p data-testid="provider-setup-models-status" role={modelCatalog.phase === 'error' ? 'alert' : 'status'}>
                {modelCatalog.phase === 'error'
                  ? modelCatalog.message
                  : modelCatalog.models.length
                    ? `${modelCatalog.models.length} models from this endpoint. Choose one or enter a custom model ID.`
                    : 'No models returned. Enter a known exact model ID.'}
              </p>
            ) : null}
            <div className="os-provider-setup-actions">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={lockInputs || modelCatalog.phase === 'loading' || !providerId || !baseUrl.trim()}
                data-testid="provider-setup-list-models"
                onClick={() => void refreshModels()}
              >
                {modelCatalog.phase === 'loading' ? 'Listing models…' : 'List models'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={lockInputs || probe.phase === 'testing' || !baseUrl.trim()}
                data-testid="provider-setup-test"
                onClick={() => probeMutation.mutate({
                  generation: ++probeGeneration.current,
                  context: probeContext,
                  baseUrl: baseUrl.trim(),
                  keyEnv: keyEnv.trim() || preset?.apiKeyEnv || undefined,
                  model: model.trim() || undefined,
                })}
              >
                {probe.phase === 'testing' ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Testing…
                  </>
                ) : (
                  'Test connection'
                )}
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={lockInputs || saveMutation.isPending || !providerId || !model.trim()}
                data-testid="provider-setup-save"
              >
                {saveMutation.isPending ? 'Saving…' : 'Save & upgrade Admin bot'}
              </Button>
            </div>
          </form>

          {probe.phase === 'ok' ? (
            <p className="os-provider-setup-probe-ok" data-testid="provider-setup-probe-ok" role="status">
              ✓ {probe.detail}
            </p>
          ) : null}
          {probe.phase === 'error' ? (
            <p className="os-provider-setup-probe-error" data-testid="provider-setup-probe-error" role="alert">
              {probe.message}
            </p>
          ) : null}
        </>
      )}
    </div>
  )
}
