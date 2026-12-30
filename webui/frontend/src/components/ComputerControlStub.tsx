import { BrowserComputerPane } from '../features/computer/BrowserComputerPane'
import { useBrowserComputer } from '../features/computer/browserComputer'
import { readApiJson } from '../lib/api/client'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Monitor, Sparkles } from 'lucide-react'
import { Modal } from './DaisyUI'
import DesktopPoolScreenPane from './DesktopPoolScreenPane'
import { notifyOverlayClosed, OPEN_COMPUTER_CONTROL_EVENT } from '../lib/chromeOverlay'
import { openSettingsSheet } from './settings/kernel'

export interface ComputerControlStubProps {
  browserComputerAgentId?: string
  browserComputerCanStart?: boolean
  agentId?: string
  agentName?: string
  hasScreenSession?: boolean
  desktopPoolSupported?: boolean
  onManageDesktopPool?: () => void
  /** Optional seat id fallback when `agentId` is empty. */
  agentDetails?: {
    id?: string
  } | null
}

/** Honest display payload from the sandbox-display endpoint. */
interface SandboxDisplayPayload {
  provider?: string
  display?: { kind: string; url: string } | null
  reason?: string
  /** Backend is usable now (SDK installed + key resolves). */
  available?: boolean
  /** Live microVM identity when one exists. */
  sandbox?: { id?: string | null; status?: string | null } | null
  /** Env-var NAME backing the key — never the value. */
  credential?: { env_var?: string; set?: boolean } | null
  /** Offline preflight diagnosis (classification + operator hint). */
  probe?: { ok?: boolean; classification?: string | null; detail?: string; operator_hint?: string | null } | null
}

export async function fetchSandboxDisplay(agentId: string, signal?: AbortSignal): Promise<SandboxDisplayPayload> {
  const path = `/v1/agents/${encodeURIComponent(agentId)}/sandbox-display/`
  const res = signal ? await fetch(path, { signal }) : await fetch(path)
  return readApiJson<SandboxDisplayPayload>(path, res)
}

/** Friendly copy per internal reason code — the raw code is kept
 * only in a tooltip/data-attr so it never reads as user-facing text. */
const SANDBOX_REASON_LABELS: Record<string, string> = {
  no_sandbox_configured: 'No sandbox provider configured',
  sandbox_provider_unavailable: 'Configured sandbox provider unavailable',
  no_preview_available: 'No sandbox preview available',
  no_active_sandbox: 'Sandbox not active',
  no_preview_url: 'Sandbox active — no preview URL',
}

function sandboxReasonLabel(reason: string): string {
  return SANDBOX_REASON_LABELS[reason] ?? 'Sandbox display unavailable'
}

/** D1: availability is its own signal, distinct from the reason/status. */
function SandboxAvailabilityBadge({ available }: { available?: boolean }) {
  return (
    <span
      className={`badge badge-sm ${available ? 'badge-success' : 'badge-ghost'}`}
      data-testid="sandbox-display-available"
      data-available={available ? 'true' : 'false'}
    >
      {available ? 'Available' : 'Not available'}
    </span>
  )
}

/** D2: the credential row shows the env-var NAME (never a value) and is
 * rendered in BOTH the inactive and live branches. */
function SandboxCredentialRow({
  credential,
}: {
  credential?: SandboxDisplayPayload['credential']
}) {
  if (!credential?.env_var) return null
  return (
    <p className="mt-1 text-xs text-base-content/60" data-testid="sandbox-display-credential">
      Key env var <code>{credential.env_var}</code>:{' '}
      {credential.set ? 'set' : 'not set'}
    </p>
  )
}

export function ComputerControlStub({
  agentId = '',
  agentName = 'Agent',
  hasScreenSession = false,
  desktopPoolSupported = true,
  onManageDesktopPool,
  agentDetails = null,
  browserComputerAgentId = '',
  browserComputerCanStart = true,
}: ComputerControlStubProps) {
  const [openForSeat, setOpenForSeat] = useState<string | null>(null)
  const [sandboxOpen, setSandboxOpen] = useState(false)
  const seatId = agentDetails?.id || agentId
  const open = openForSeat === seatId
  const browserComputer = useBrowserComputer(browserComputerAgentId)

  useEffect(() => {
    const onOpen = (event: Event) => {
      const target = (event as CustomEvent<{ agentId?: string }>).detail?.agentId
      if (!target || target === seatId) setOpenForSeat(seatId)
    }
    window.addEventListener(OPEN_COMPUTER_CONTROL_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_COMPUTER_CONTROL_EVENT, onOpen)
  }, [seatId])

  useEffect(() => {
    setOpenForSeat(null)
    setSandboxOpen(false)
  }, [seatId])

  const close = () => {
    setOpenForSeat(null)
    setSandboxOpen(false)
    notifyOverlayClosed()
  }

  return (
    <>
      <div className="tooltip tooltip-bottom" data-tip="Computer control">
        <button
          type="button"
          className="btn btn-ghost btn-sm btn-square relative"
          aria-label="Computer control"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpenForSeat(seatId)}
        >
          <Monitor className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      {createPortal(<Modal
        isOpen={open}
        onClose={close}
        placement="end"
        size="sheet"
        className="flex min-h-0 w-full max-w-sm flex-col"
        aria-label="Computer control"
      >
        {!browserComputer && (
          <>
            <div
              className="mb-2 flex items-center justify-between gap-2 rounded-box border border-base-300 bg-base-200/50 px-3 py-2"
              data-testid="computer-session-row"
            >
              <span className="flex items-center gap-2 text-sm text-base-content/80">
                <Monitor className="h-4 w-4 shrink-0" aria-hidden="true" />
                {hasScreenSession ? `${agentName}'s screen — live` : `${agentName}'s screen`}
              </span>
              <span className="badge badge-sm badge-ghost">
                {hasScreenSession ? 'session active' : 'no session'}
              </span>
            </div>

          </>
        )}

        {browserComputerAgentId && (browserComputerCanStart || browserComputer) && (
          <BrowserComputerPane key={browserComputerAgentId} agentId={browserComputerAgentId}
            agentName={agentName} canStart={browserComputerCanStart} />
        )}
        {!browserComputer && (
          <DesktopPoolScreenPane agentId={seatId} agentName={agentName} open={open}
            supported={desktopPoolSupported} onManageAssignment={onManageDesktopPool ? () => {
              close()
              onManageDesktopPool()
            } : undefined} />
        )}

        {!browserComputer && seatId ? (
          <details className="mt-2 rounded-box border border-base-300 p-3"
            open={sandboxOpen} onToggle={(event) => setSandboxOpen(event.currentTarget.open)}>
            <summary className="cursor-pointer text-sm font-medium">Cloud sandbox</summary>
            {open && sandboxOpen ? <div className="mt-2">
              <SandboxDisplayPane agentId={seatId} agentName={agentName} />
            </div> : null}
          </details>
        ) : null}
      </Modal>, document.body)}
    </>
  )
}

/**
 * Live sandbox display for the computer pane. Renders the honest
 * payload from GET /v1/agents/<id>/sandbox-display/: an empty state with the
 * reason when nothing is live, or the sandboxed preview iframe with a
 * manual refresh. Fetches only while the pane is mounted (it renders inside
 * the open modal), so closing the pane drops the poll.
 */
export function SandboxDisplayPane({ agentId, agentName }: { agentId: string; agentName: string }) {
  const [refreshKey, setRefreshKey] = useState(0)
  const displayQuery = useQuery({
    queryKey: ['sandbox-display', agentId, refreshKey],
    queryFn: () => fetchSandboxDisplay(agentId),
    staleTime: 15_000,
  })
  const payload = displayQuery.data ?? null
  const display = payload?.display ?? null

  if (displayQuery.isLoading) {
    return (
      <div className="mb-2 rounded-box border border-base-300 px-3 py-2 text-sm text-base-content/60" data-testid="sandbox-display">
        Checking sandbox…
      </div>
    )
  }
  if (!display) {
    const reason = String(payload?.reason ?? displayQuery.error ?? 'unavailable')
    // Internal reason codes never reach the user. Every code maps
    // to friendly copy; the raw code stays in data-reason + title only.
    const available = Boolean(payload?.available)
    const unconfigured = reason === 'no_sandbox_configured' ||
      payload?.provider === 'none'
    const headline = sandboxReasonLabel(reason)
    const credential = payload?.credential ?? null
    const probe = payload?.probe ?? null
    return (
      <div
        className="mb-2 rounded-box border border-base-300 px-3 py-2 text-sm"
        data-testid="sandbox-display"
      >
        <div className="flex items-center justify-between gap-2">
          <span
            className="text-base-content/70"
            data-testid="sandbox-display-reason"
            data-reason={reason}
            title={reason}
          >
            {headline}
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {/* D1: availability is rendered even in the empty state. */}
            <SandboxAvailabilityBadge available={available} />
            {unconfigured ? (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                data-testid="sandbox-display-configure"
                onClick={() => openSettingsSheet({ section: 'sandboxes' })}
              >
                Configure
              </button>
            ) : null}
          </span>
        </div>
        {/* The credential path is the env-var NAME, never a value;
            a failed preflight carries the copyable operator hint. */}
        <SandboxCredentialRow credential={credential} />
        {probe?.operator_hint ? (
          <p
            className="mt-1 rounded-lg bg-base-200 p-2 font-mono text-xs break-words"
            data-testid="sandbox-display-hint"
          >
            {probe.operator_hint}
          </p>
        ) : null}
        {!unconfigured ? (
          <button
            type="button"
            className="btn btn-ghost btn-xs mt-1 px-0"
            data-testid="sandbox-display-configure"
            onClick={() => openSettingsSheet({ section: 'sandboxes' })}
          >
            Configure sandbox
          </button>
        ) : null}
      </div>
    )
  }
  const sandbox = payload?.sandbox ?? null
  const credential = payload?.credential ?? null
  return (
    <div className="mb-2" data-testid="sandbox-display">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-sm text-base-content/70">{`${agentName}'s sandbox`}</span>
        <span className="flex shrink-0 items-center gap-2">
          {/* D1: availability sits next to the live preview too. */}
          <SandboxAvailabilityBadge available={payload?.available} />
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            data-testid="sandbox-display-refresh"
            aria-label="Refresh sandbox preview"
            onClick={() => setRefreshKey((key) => key + 1)}
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            Refresh
          </button>
        </span>
      </div>
      {sandbox?.id || sandbox?.status ? (
        <p className="mb-1 text-xs text-base-content/60" data-testid="sandbox-display-status">
          {sandbox?.id ? `Sandbox ${sandbox.id}` : 'Sandbox'}
          {sandbox?.status ? ` — ${sandbox.status}` : ''}
        </p>
      ) : null}
      {/* D2: the live branch honours the credential row too (name only). */}
      <SandboxCredentialRow credential={credential} />
      <iframe
        data-testid="sandbox-display-frame"
        title={`${agentName}'s sandbox`}
        src={display.url}
        className="h-48 w-full rounded-box border border-base-300"
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
      />
    </div>
  )
}

export default ComputerControlStub
