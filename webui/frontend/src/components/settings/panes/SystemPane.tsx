/** #856 slice B — SystemPane (moved verbatim from SettingsSheet.tsx). */
import { useEffect, useId, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Activity, AlertCircle, HardDrive } from 'lucide-react'
import { Alert } from '../.././DaisyUI'
import EnvOverrideBadge from '../.././EnvOverrideBadge'
import {
  EMPTY_LOCAL_STORE,
  fetchBuildProfile,
  fetchConfigOwnership,
  fetchLocalStore,
  type BuildProfile,
} from '../../../lib/api'
import { formatStoreSize } from '../../../lib/localStore'
import { getBakedSpaVersion } from '../../../lib/spaVersion'
import { copyTextToClipboard } from '../../../lib/clipboard'
import { openGenerationsDiagnostics } from '../generationsEntry'

/** Labels shared by the Build rows and the copy payload. A second formatter
 * drifts, and the drifted copy is the one an operator pastes into a review.
 * A missing hash must not render as the word "null". */
function backendRevisionLabel(revision: string | null | undefined): string {
  return revision || 'not a checkout (installed package)'
}

function frontendBundleLabel(frontend: BuildProfile['frontend']): string {
  if (!frontend?.assets?.length) return 'not built (source run)'
  // A partial payload can carry assets with a null hash. Stringifying that
  // prints the word "null"; the panel and the copy both say the hash is missing.
  const hash = frontend.index_sha256 || 'hash unavailable'
  return `${frontend.assets.join(', ')} · ${hash}`
}

function profileLabel(build: Pick<BuildProfile, 'version' | 'python' | 'extras'> | undefined): string {
  const extras = build?.extras?.length ? build.extras.join('+') : 'core only'
  return `${build?.version || 'source'} · python ${build?.python || 'unknown'} · ${extras}`
}

function bakedBundleLabel(): string {
  return getBakedSpaVersion() || 'unknown'
}

function revisionStateLabel(build: BuildProfile | undefined): string {
  const state = build?.manifest?.revision_state
  if (state === 'known' || state === 'unknown') return state
  return build?.source_revision ? 'known' : 'unknown'
}

function installedOriginLabel(build: BuildProfile | undefined): string {
  return build?.manifest?.installed_code?.origin || 'unknown'
}

function lockPrefixLabel(build: BuildProfile | undefined): string {
  const locks = build?.manifest?.locks
  if (!locks) return 'unavailable'
  const parts = Object.entries(locks).map(([name, record]) => {
    const hash = record?.sha256 ? record.sha256.slice(0, 12) : 'missing'
    return `${name} ${hash}`
  })
  return parts.length ? parts.join('; ') : 'unavailable'
}

export function SystemPane() {
  const headingId = useId()
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyGeneration = useRef(0)
  const fallbackRef = useRef<HTMLTextAreaElement | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (copyResetTimer.current !== null) {
        clearTimeout(copyResetTimer.current)
        copyResetTimer.current = null
      }
    }
  }, [])
  useEffect(() => {
    if (copyState !== 'failed') return
    const node = fallbackRef.current
    if (!node) return
    node.focus()
    node.select()
  }, [copyState])
  const storeQuery = useQuery({
    queryKey: ['settings-local-store'],
    queryFn: fetchLocalStore,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const buildQuery = useQuery({
    queryKey: ['settings-build-profile'],
    queryFn: fetchBuildProfile,
    retry: false,
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const ownershipQuery = useQuery({
    queryKey: ['settings-config-ownership'],
    queryFn: fetchConfigOwnership,
    retry: false,
  })
  const facts = storeQuery.data || EMPTY_LOCAL_STORE
  const sizeLabel =
    facts.created && facts.size_bytes > 0
      ? facts.size_label || formatStoreSize(facts.size_bytes)
      : formatStoreSize(facts.size_bytes)
  const location = facts.path?.trim() || 'not created yet'

  // Same labels as the rows below. No second endpoint, and no second wording.
  const build = buildQuery.data
  const copyDetails = build
    ? [
        'Backend revision: ' + backendRevisionLabel(build.source_revision),
        'Frontend bundle: ' + frontendBundleLabel(build.frontend),
        'Profile: ' + profileLabel(build),
        'Bundle version (baked): ' + bakedBundleLabel(),
        'Revision state: ' + revisionStateLabel(build),
        'Installed code: ' + installedOriginLabel(build),
        'Dependency locks: ' + lockPrefixLabel(build),
      ].join('\n')
    : ''

  async function handleCopyBuildDetails() {
    if (!copyDetails) return
    const generation = ++copyGeneration.current
    if (copyResetTimer.current !== null) {
      clearTimeout(copyResetTimer.current)
      copyResetTimer.current = null
    }
    const result = await copyTextToClipboard(copyDetails)
    // A slower earlier click must not announce success over a later failure,
    // and a pane that has already closed must not arm a reset timer.
    if (!mounted.current || generation !== copyGeneration.current) return
    if (result !== 'copied') {
      setCopyState('failed')
      return
    }
    setCopyState('copied')
    copyResetTimer.current = setTimeout(() => {
      copyResetTimer.current = null
      setCopyState('idle')
    }, 2500)
  }

  return (
    <section id="os-system-store" aria-labelledby={headingId} className="space-y-4">
      <div>
        <h4 id={headingId} className="text-lg font-semibold">
          System
        </h4>
        <p className="mt-1 text-sm text-base-content/70">
          Local database on this machine. Read-only facts refresh when you open
          this section.
        </p>
      </div>
      {storeQuery.isPending ? (
        <p className="text-sm text-base-content/60">Loading local database…</p>
      ) : storeQuery.isError ? (
        <div className="space-y-3" data-testid="system-store-error">
          <Alert type="error" icon={<AlertCircle className="h-5 w-5" />}>
            <span className="text-sm">
              Failed to load local database facts. Check local daemon connection.
            </span>
          </Alert>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => void storeQuery.refetch()}
          >
            Retry
          </button>
        </div>
      ) : (
        <dl className="space-y-3 text-sm">
          <div className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2">
            <dt className="text-xs uppercase tracking-wide text-base-content/60">Size</dt>
            <dd className="mt-0.5 font-medium">{sizeLabel}</dd>
          </div>
          <div className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2">
            <dt className="text-xs uppercase tracking-wide text-base-content/60">Location</dt>
            <dd className="mt-0.5 break-all font-mono text-xs">{location}</dd>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2">
              <dt className="text-xs uppercase tracking-wide text-base-content/60">Conversations</dt>
              <dd className="mt-0.5 font-medium">{facts.conversation_count}</dd>
            </div>
            <div className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2">
              <dt className="text-xs uppercase tracking-wide text-base-content/60">Messages</dt>
              <dd className="mt-0.5 font-medium">{facts.message_count}</dd>
            </div>
          </div>
        </dl>
      )}
      <p className="text-xs text-base-content/50">
        <HardDrive className="mr-1 inline h-3.5 w-3.5" aria-hidden="true" />
        Stored on this machine. No remote host.
      </p>

      {ownershipQuery.data?.config_root ? (
        <div
          className="rounded-lg border border-base-300 bg-base-200/60 px-3 py-2"
          data-testid="settings-config-root"
        >
          <p className="text-xs uppercase tracking-wide text-base-content/60">Config root</p>
          <p className="mt-0.5 break-all font-mono text-xs">{ownershipQuery.data.config_root}</p>
          <p className="mt-1 text-xs text-base-content/60">
            Every config file is derived from this directory. Set{' '}
            <code>{ownershipQuery.data.config_root_env || 'SWARM_CONFIG_DIR'}</code> to override it.
          </p>
        </div>
      ) : null}

      {ownershipQuery.data?.object === 'config_ownership' ? (
        <div className="space-y-3 border-t border-base-200 pt-4" data-testid="config-coverage">
          <h5 className="text-sm font-semibold">Config coverage</h5>
          <p className="text-xs text-base-content/70">
            Decision: <strong>{ownershipQuery.data.decision}</strong> — {ownershipQuery.data.note}
          </p>
          {ownershipQuery.data.force_env ? (
            <EnvOverrideBadge
              badge={{
                kind: 'forced',
                label: `Forced by env ${ownershipQuery.data.force_env_var} (read-only)`,
                env_var: ownershipQuery.data.force_env_var,
                forced: true,
                editable: false,
              }}
            />
          ) : null}
          <p className="text-xs font-medium text-base-content/70">Advanced / not a dedicated pane</p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-base-content/70">
            {(ownershipQuery.data.advanced_sections || []).map((key) => (
              <li key={key}>
                <code>{key}</code> — write via <code>/v1/config/sections/{key}/</code> or swarm-cli
              </li>
            ))}
          </ul>
          <p className="text-xs font-medium text-base-content/70">Secrets · env-only</p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-base-content/70">
            {(ownershipQuery.data.inventory || [])
              .filter((row) => row.partition === 'env_only')
              .map((row) => (
                <li key={row.key}>
                  <code>{row.key}</code> — {row.notes}
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      {/* Which code is this, exactly? A review route is only checkable if the
          process answers with its own revision and the bundle it serves. Read
          from the existing /v1/system/build/ owner rather than a second status
          source: two build endpoints drift, and the drifted one is the one an
          operator reads. */}
      <div
        className="space-y-3 border-t border-base-200 pt-4"
        data-testid="settings-build-revision"
      >
        <h5 className="text-sm font-semibold">Build</h5>
        {buildQuery.isPending ? (
          <p className="text-xs text-base-content/60">Reading the running build…</p>
        ) : buildQuery.isError ? (
          /* No retry button here on purpose: the pane already offers one Retry for
             the store, and a second button with the same accessible name makes
             "Retry" ambiguous for a screen reader and for the operator. React
             Query refetches this on the next mount, so reopening Settings is the
             retry, and the text says so. */
          <p className="text-xs text-base-content/70" data-testid="settings-build-error">
            Build information is unavailable from this server, so the revision
            below cannot be confirmed. Reopen this section to try again.
          </p>
        ) : (
          <dl className="space-y-2 text-sm">
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">
                Backend revision
              </dt>
              <dd className="mt-0.5 font-mono text-xs" data-testid="settings-build-revision-value">
                {backendRevisionLabel(buildQuery.data?.source_revision)}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">
                Frontend bundle
              </dt>
              <dd className="mt-0.5 break-all font-mono text-xs">
                {frontendBundleLabel(buildQuery.data?.frontend)}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">Profile</dt>
              <dd className="mt-0.5 font-mono text-xs">
                {profileLabel(buildQuery.data)}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">
                Bundle version (baked)
              </dt>
              {/* The same string the ws spa_hello staleness check uses, so this
                  block cannot disagree with the reload prompt. */}
              <dd className="mt-0.5 font-mono text-xs" data-testid="settings-build-baked-version">
                {bakedBundleLabel()}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">
                Revision state
              </dt>
              <dd className="mt-0.5 font-mono text-xs" data-testid="settings-build-revision-state">
                {revisionStateLabel(buildQuery.data)}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">
                Installed code
              </dt>
              <dd className="mt-0.5 font-mono text-xs" data-testid="settings-build-installed-origin">
                {installedOriginLabel(buildQuery.data)}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-base-content/60">
                Dependency locks
              </dt>
              <dd className="mt-0.5 break-all font-mono text-xs" data-testid="settings-build-locks">
                {lockPrefixLabel(buildQuery.data)}
              </dd>
            </div>
          </dl>
        )}
        {buildQuery.isSuccess && (
          <div className="space-y-2">
            <button
              type="button"
              className="btn btn-sm btn-outline min-h-11"
              onClick={() => void handleCopyBuildDetails()}
            >
              Copy build details
            </button>
            <p
              className={copyState === 'idle' ? 'sr-only' : 'text-xs'}
              role="status"
              aria-live="polite"
              data-testid="build-copy-feedback"
            >
              {copyState === 'copied'
                ? 'Build details copied'
                : copyState === 'failed'
                  ? 'Copy failed. Select the details below to copy manually.'
                  : ''}
            </p>
            {copyState === 'failed' && (
              <textarea
                ref={fallbackRef}
                aria-label="Build details for manual copying"
                className="textarea textarea-bordered w-full min-h-28 font-mono text-xs"
                readOnly
                value={copyDetails}
              />
            )}
          </div>
        )}
      </div>

      {/* #1354: the agent generations diagnostics entry moved out of the prime
          navbar into Settings → System. It opens the panel over the chat (the
          settings sheet closes itself so the panel is not hidden behind it). */}
      <div
        className="space-y-3 border-t border-base-200 pt-4"
        data-testid="about-diagnostics"
      >
        <h5 className="text-sm font-semibold">About &amp; diagnostics</h5>
        <p className="text-xs text-base-content/70">
          Inspect the active chat seat — its tool calls and the exact raw model
          context (including spliced summaries) the backend would send.
        </p>
        <button
          type="button"
          className="btn btn-sm btn-outline gap-2"
          data-testid="settings-open-generations"
          onClick={() => openGenerationsDiagnostics()}
        >
          <Activity className="h-4 w-4" aria-hidden="true" />
          Open agent generations
        </button>
      </div>

      {/* #2192 — the Django admin surface, as a labelled link *inside* a pane.

          #2192 asks for no "Operator dump" escape hatch in the nav, and #1832's
          own rule for a genuinely-needed Django view is that it belongs behind a
          labelled in-pane link rather than in the chrome. System is that pane:
          it is already the section that reports what this deployment *is* — the
          store, the config root, the build revision — so the raw admin view sits
          with its siblings instead of on every sheet's Close button, where it
          was one stray click away and read as a peer of the sections.

          The view itself is untouched: this is a move, not a deletion, and the
          target is the same `/settings/` the footer pointed at. `rel="noopener"`
          because it is a full-page navigation out of the SPA shell. */}
      <div className="space-y-2 border-t border-base-200 pt-4" data-testid="settings-operator-dump">
        <h5 className="text-sm font-semibold">Django admin surface</h5>
        <p className="text-xs text-base-content/70">
          The unstyled Django <code>/settings/</code> index, for the few things
          this sheet has no pane for. Same server; no account switch.
        </p>
        <a
          href="/settings/"
          className="btn btn-sm btn-outline"
          data-testid="settings-operator-dump-link"
          rel="noopener"
        >
          Open the Django settings index
        </a>
      </div>
    </section>
  )
}
