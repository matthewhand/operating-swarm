import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import SecretField from '../SecretField'
import { useSettingsUnsavedDraft } from '../unsavedEdits'
import {
  DESKTOP_POOL_SETTINGS_QUERY_KEY,
  SOURCE_LABELS,
  patchDesktopPoolHubSettings,
  testDesktopPoolHub,
  useDesktopPoolHubSettings,
  type DesktopPoolHubPatch,
  type DesktopPoolHubSettings,
  type DesktopPoolSettingSource,
} from '../../../lib/desktopPoolSettings'

const SECTION = 'desktop-pool'

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message
  return fallback
}

function SourceBadge({ source, testId }: { source: DesktopPoolSettingSource; testId: string }) {
  const tone =
    source === 'settings' ? 'badge-success' : source === 'env' ? 'badge-info' : 'badge-ghost'
  return (
    <span className={`badge badge-sm ${tone}`} data-testid={testId} data-source={source}>
      {SOURCE_LABELS[source]}
    </span>
  )
}

export default function DesktopPoolSettingsPane() {
  const queryClient = useQueryClient()
  const settingsQuery = useDesktopPoolHubSettings()

  const [urlDraft, setHubUrl] = useState<string | null>(null)
  const [token, setToken] = useState('')
  const [clearToken, setClearToken] = useState(false)
  const [savedNote, setSavedNote] = useState<string | null>(null)

  const data = settingsQuery.data
  const hubUrl = urlDraft ?? data?.saved_hub_url ?? data?.hub_url ?? ''

  const urlDirty = Boolean(data) && hubUrl.trim() !== ((data?.saved_hub_url ?? data?.hub_url) || '')
  const dirty = urlDirty || token.trim().length > 0 || clearToken
  useSettingsUnsavedDraft(SECTION, dirty ? 'The desktop pool settings have not been saved.' : null)

  const applySaved = (saved: DesktopPoolHubSettings) => {
    queryClient.setQueryData(DESKTOP_POOL_SETTINGS_QUERY_KEY, saved)
    setHubUrl(null)
    setToken('')
    setClearToken(false)
  }

  const save = useMutation({
    mutationFn: (body: DesktopPoolHubPatch) => patchDesktopPoolHubSettings(body),
    onSuccess: (saved) => {
      applySaved(saved)
      setSavedNote('Desktop pool settings saved. They apply to the next connection; no restart needed.')
    },
  })

  const probe = useMutation({
    mutationFn: () => {
      const body: { hub_url?: string; token?: string } = {}
      if (hubUrl.trim()) body.hub_url = hubUrl.trim()
      if (token.trim() && !clearToken) body.token = token.trim()
      return testDesktopPoolHub(body)
    },
  })

  if ([settingsQuery.error, save.error, probe.error].some(error =>
    error && 'status' in error && (error.status === 401 || error.status === 403)
  )) {
    return <p role="status">Desktop pool settings require operator access.</p>
  }

  if (settingsQuery.isPending) {
    return (
      <p className="text-sm text-base-content/60" data-testid="settings-desktop-pool-pane">
        Loading desktop pool settings…
      </p>
    )
  }

  if (settingsQuery.isError || !data) {
    return (
      <div className="space-y-3" data-testid="settings-desktop-pool-pane">
        <p className="text-sm text-error">{errorMessage(settingsQuery.error, 'Could not load desktop pool settings.')}</p>
      </div>
    )
  }

  const onSave = () => {
    const body: DesktopPoolHubPatch = {}
    if (urlDirty) body.hub_url = hubUrl.trim()
    if (clearToken) body.clear_token = true
    else if (token.trim()) body.token = token.trim()
    setSavedNote(null)
    probe.reset()
    save.mutate(body)
  }

  const result = probe.data
  const busy = save.isPending || probe.isPending
  const clearing = clearToken || (urlDirty && !hubUrl.trim())

  return (
    <div className="space-y-4" data-testid="settings-desktop-pool-pane">
      <p className="text-xs text-base-content/60">
        Connection from this server to the desktop pool hub used by agents and the Computer
        Control preview. Values saved here override <code>DESKTOP_POOL_URL</code> /{' '}
        <code>DESKTOP_POOL_HUB_URL</code> and <code>DESKTOP_POOL_TOKEN</code>. The bearer token is
        stored privately on the server and is never sent back to the browser.
      </p>

      <label className="block text-sm">
        <span className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-base-content/50">Hub URL</span>
          <SourceBadge source={data.url_source} testId="desktop-pool-url-source" />
        </span>
        <input
          disabled={busy}
          type="url"
          className="input input-bordered mt-1 w-full font-mono"
          value={hubUrl}
          placeholder={data.default_hub_url}
          data-testid="desktop-pool-hub-url-input"
          onChange={(e) => {
            probe.reset()
            save.reset()
            setHubUrl(e.target.value)
            setSavedNote(null)
          }}
        />
        <span className="mt-1 block text-xs text-base-content/50">
          Effective: <code data-testid="desktop-pool-effective-url">{data.hub_url}</code>. Clear the
          field and save to fall back to the environment or the default.
        </span>
      </label>

      <div className="space-y-2 rounded-xl border border-base-300 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs font-semibold uppercase tracking-wide text-base-content/50">Bearer token</span>
          <SourceBadge source={data.token_source} testId="desktop-pool-token-source" />
          {data.has_token && data.token_preview ? (
            <code className="text-xs text-base-content/60" data-testid="desktop-pool-token-preview">
              {data.token_preview}
            </code>
          ) : null}
        </div>
        <SecretField
          label="New bearer token"
          disabled={busy}
          name="desktop_pool_token"
          value={token}
          onChange={(next) => {
            probe.reset()
            save.reset()
            setToken(next)
            setClearToken(false)
            setSavedNote(null)
          }}
          configured={false}
          sensitive
          envHint="DESKTOP_POOL_TOKEN"
          emptyState="Leave blank to keep the token for this hub. Enter a new token or clear the saved one when changing hubs."
          testId="desktop-pool-token"
        />
        {data.saved_token ? (
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="checkbox checkbox-sm"
              disabled={busy}
              checked={clearToken}
              data-testid="desktop-pool-clear-token"
              onChange={(e) => {
                probe.reset()
                save.reset()
                setClearToken(e.target.checked)
                if (e.target.checked) setToken('')
              }}
            />
            <span>Clear the saved token. Environment credentials apply only to the matching hub.</span>
          </label>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!dirty || busy}
          data-testid="desktop-pool-save"
          onClick={onSave}
        >
          {save.isPending ? 'Saving…' : 'Save'}
        </button>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={busy || clearing}
          data-testid="desktop-pool-test"
          onClick={() => probe.mutate()}
        >
          {probe.isPending ? 'Testing…' : 'Test connection'}
        </button>
      </div>

      {clearing && <p className="text-sm">Save the cleared settings before testing the fallback connection.</p>}

      {save.isError ? (
        <p className="text-sm text-error" role="alert" data-testid="desktop-pool-save-error">
          {errorMessage(save.error, 'Could not save desktop pool settings.')}
        </p>
      ) : null}
      {savedNote && !dirty ? (
        <p className="text-sm text-success" role="status" data-testid="desktop-pool-saved">
          {savedNote}
        </p>
      ) : null}

      {probe.isError ? (
        <p className="text-sm text-error" role="alert" data-testid="desktop-pool-test-error">
          {errorMessage(probe.error, 'Connection test failed.')}
        </p>
      ) : null}
      {result ? (
        <div
          className={`rounded-lg border p-3 text-sm ${result.ok ? 'border-success/40 bg-success/10' : 'border-error/40 bg-error/10'}`}
          role="status"
          data-testid="desktop-pool-test-result"
          data-ok={result.ok ? 'true' : 'false'}
        >
          {result.ok ? (
            <p>
              {result.authenticated ? 'Reachable and authenticated' : 'Reachable without authentication'} at <code>{result.hub_url}</code> —{' '}
              {result.desktop_count ?? 0} desktop{(result.desktop_count ?? 0) === 1 ? '' : 's'}
              {result.desktops.length ? `: ${result.desktops.map((d) => d.id).join(', ')}` : ''}.{' '}
              <span className="text-base-content/60">({result.latency_ms} ms)</span>
            </p>
          ) : (
            <p>
              {result.authenticated === false
                ? 'Authentication failed'
                : result.reachable
                  ? 'Hub reachable, but the check failed'
                  : 'Hub unreachable'}
              {' at '}
              <code>{result.hub_url}</code>
              {result.error ? `: ${result.error}` : '.'}
            </p>
          )}
        </div>
      ) : null}
    </div>
  )
}
