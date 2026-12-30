import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Expand, Monitor, RefreshCw, X } from 'lucide-react'
import {
  desktopPoolDenied,
  desktopMatchesAssignment,
  desktopSupportsPreview,
  retryDesktopPool,
  fetchAgentDesktopPool,
  fetchAgentDesktopPoolLastScreenshot,
  fetchDesktopPoolDesktops,
  fetchDesktopPoolScreenshot,
  formatFrameTime,
  type DesktopPoolScreenshotResponse,
} from '../lib/desktopPool'

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
const AGENT_FRAME_POLL_MS = 3000

function safeMimeOf(frame: DesktopPoolScreenshotResponse | null | undefined): string | null {
  const raw = (frame?.mime_type || 'image/png').toLowerCase().trim()
  return ALLOWED_IMAGE_MIMES.has(raw) ? raw : null
}

export interface DesktopPoolScreenPaneProps {
  agentId: string
  agentName: string
  open: boolean
  supported?: boolean
  onManageAssignment?: () => void
}

export default function DesktopPoolScreenPane({ agentId, agentName, open, supported = true, onManageAssignment }: DesktopPoolScreenPaneProps) {
  const [selectedDesktop, setSelectedDesktop] = useState<string>('')
  const [livePoll, setLivePoll] = useState(false)
  // Set when the user presses Refresh: show a fresh live capture until the agent consumes a newer frame.
  const [liveOverride, setLiveOverride] = useState<{ desktop: string; agentCapturedAt: string | null } | null>(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    setSelectedDesktop('')
    setLivePoll(false)
    setLiveOverride(null)
    setExpanded(false)
  }, [agentId])

  const [deniedAgent, setDeniedAgent] = useState<string | null>(null)
  const canPoll = open && supported && Boolean(agentId) && deniedAgent !== agentId
  const poolCfgQuery = useQuery({
    queryKey: ['agent-desktop-pool', agentId],
    queryFn: () => fetchAgentDesktopPool(agentId),
    enabled: canPoll && Boolean(agentId),
    refetchInterval: canPoll && livePoll ? 5000 : false,
    retry: retryDesktopPool,
  })

  const desktopsQuery = useQuery({
    queryKey: ['desktop-pool-desktops', agentId],
    queryFn: () => fetchDesktopPoolDesktops(agentId),
    enabled: canPoll && Boolean(agentId),
    refetchInterval: canPoll && livePoll ? 5000 : false,
    retry: retryDesktopPool,
  })

  const desktops = desktopsQuery.data?.desktops ?? []
  const config = poolCfgQuery.data?.desktop_pool
  const activeLease = poolCfgQuery.data?.active_lease ?? null
  const metadataReady = poolCfgQuery.isSuccess && desktopsQuery.isSuccess && Boolean(config)
  const assigned = config ? desktops.filter((desktop) => desktopMatchesAssignment(desktop, config)) : []
  const screenCapable = assigned.filter(desktopSupportsPreview)
  const eligible = screenCapable.filter((desktop) => desktop.status === 'available' ||
    (desktop.status === 'leased' && activeLease?.desktop === desktop.id &&
      (!desktop.leased_by || desktop.leased_by === activeLease.holder)))
  const preferredDesktop = !metadataReady ? ''
    : eligible.find((desktop) => desktop.id === selectedDesktop)?.id
      ?? eligible.find((desktop) => desktop.id === activeLease?.desktop)?.id
      ?? eligible[0]?.id ?? ''
  const activeDesktopEntry = eligible.find((desktop) => desktop.id === preferredDesktop)

  // Live capture (never prefers the agent frame). Used when no agent frame exists,
  // after a manual Refresh, and while the "Live" checkbox polls.
  const shotQuery = useQuery({
    queryKey: ['desktop-pool-screenshot', agentId, preferredDesktop],
    queryFn: () =>
      fetchDesktopPoolScreenshot(preferredDesktop, {
        agentId: agentId || 'system',
        maxWidth: 1280,
        preferAgentFrame: false,
      }),
    enabled: canPoll && Boolean(preferredDesktop),
    refetchInterval: canPoll && livePoll ? 3000 : false,
    retry: 0,
  })

  // Exact frame the agent last consumed on this desktop (server-side cache, never hits the hub).
  const agentFrameQuery = useQuery({
    queryKey: ['desktop-pool-agent-frame', agentId, preferredDesktop],
    queryFn: async () => {
      try {
        return await fetchAgentDesktopPoolLastScreenshot(agentId, { desktopId: preferredDesktop })
      } catch (error) {
        if (desktopPoolDenied(error)) throw error
        // 404 = the agent has not consumed a screenshot on this desktop yet.
        return null
      }
    },
    enabled: canPoll && Boolean(agentId) && Boolean(preferredDesktop),
    refetchInterval: canPoll ? AGENT_FRAME_POLL_MS : false,
    retry: 0,
  })

  const denied = [poolCfgQuery.error, desktopsQuery.error, shotQuery.error, agentFrameQuery.error]
    .some(desktopPoolDenied)

  const agentFrame =
    agentFrameQuery.data?.source === 'agent_tool' && agentFrameQuery.data?.image_base64
      ? agentFrameQuery.data
      : null

  const overrideActive =
    liveOverride !== null &&
    liveOverride.desktop === preferredDesktop &&
    (!agentFrame || (agentFrame.captured_at ?? null) === liveOverride.agentCapturedAt)

  const showAgentFrame = Boolean(agentFrame) && !overrideActive
  const displayed: DesktopPoolScreenshotResponse | undefined = showAgentFrame
    ? (agentFrame ?? undefined)
    : shotQuery.data
  const displayedIsAgent = showAgentFrame
  const displayedSource: 'agent_tool' | 'live_capture' = displayedIsAgent ? 'agent_tool' : 'live_capture'
  const isLoading = showAgentFrame ? false : shotQuery.isLoading
  const isError = !showAgentFrame && shotQuery.isError

  const matchingActiveLeaseHolder =
    activeLease && activeLease.desktop === preferredDesktop ? activeLease.holder : null
  const leaseHolder =
    displayed?.lease?.holder ||
    activeDesktopEntry?.leased_by ||
    matchingActiveLeaseHolder ||
    null

  const safeMime = safeMimeOf(displayed)
  const hasImage = Boolean(displayed?.image_base64 && safeMime)
  const imageSrc = hasImage ? `data:${safeMime};base64,${displayed?.image_base64}` : ''
  const frameTime = formatFrameTime(displayed?.captured_at)
  const sourceLabel = displayedSource === 'agent_tool' ? 'Agent frame' : 'Live capture'
  const consumedBy =
    displayedIsAgent && displayed?.agent_id
      ? displayed.agent_id === agentId
        ? agentName
        : displayed.agent_id
      : agentName
  const dims = displayed?.width && displayed?.height ? `${displayed.width}×${displayed.height}` : ''

  const refreshAll = () => {
    setLiveOverride({ desktop: preferredDesktop, agentCapturedAt: agentFrame?.captured_at ?? null })
    void poolCfgQuery.refetch()
    void desktopsQuery.refetch()
    if (canPoll && preferredDesktop) {
      void shotQuery.refetch()
    }
  }

  const expandButtonRef = useRef<HTMLButtonElement | null>(null)
  const closeButtonRef = useRef<HTMLButtonElement | null>(null)
  const lightboxRef = useRef<HTMLDialogElement | null>(null)
  const openExpanded = useCallback(() => {
    if (hasImage) setExpanded(true)
  }, [hasImage])
  const closeExpanded = useCallback(() => {
    setExpanded(false)
    expandButtonRef.current?.focus()
  }, [])

  const lightboxMounted = expanded && hasImage
  // The Computer Control sheet is a native <dialog>.showModal(), which lives in
  // the browser top layer and paints above ANY z-index. Open the lightbox as a
  // modal <dialog> too, so it joins the top layer after the sheet and sits above it.
  useEffect(() => {
    const dialog = lightboxRef.current
    if (!lightboxMounted || !dialog) return
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal()
      else dialog.setAttribute('open', '')
    }
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close()
    }
  }, [lightboxMounted])

  useEffect(() => {
    if (!expanded) return
    closeButtonRef.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closeExpanded()
      }
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [expanded, closeExpanded])

  useEffect(() => {
    if (!open || denied) setExpanded(false)
    setDeniedAgent(open && denied ? agentId : null)
  }, [agentId, open, denied])

  // A failed refetch leaves the previous successful frame in the query cache.
  if (!supported || !agentId) return <p role="status">Desktop Pool is unsupported for this agent.</p>
  if (denied) return <p role="status">Desktop Pool requires operator access.</p>

  const count = (status: string) => desktops.filter((desktop) => desktop.status === status).length
  const poolSummary = [
    [count('available'), 'available'], [count('offline'), 'offline'],
    [count('leased'), 'leased'], [count('auth_required'), 'require authentication'],
  ].filter(([number]) => number !== 0).map(([number, label]) => number + ' ' + label).join(' · ')
  const emptyReason = desktopsQuery.isError ? 'Could not load desktops from the Desktop Pool hub.'
    : poolCfgQuery.isError ? 'Could not load this agent’s desktop assignment.'
    : !metadataReady ? 'Checking Desktop Pool…'
    : !desktops.length ? 'The Desktop Pool hub reports no registered desktops.'
    : config?.mode === 'off' ? 'No Desktop Pool assignment for this agent.'
    : !assigned.length ? 'No desktops match this agent’s assignment.'
    : !screenCapable.length ? 'Assigned desktops do not support screen preview.'
    : screenCapable.every((desktop) => desktop.status === 'offline') ? 'Assigned desktops are offline.'
    : 'No assigned desktop is eligible for screen preview.'
  const assignmentButton = onManageAssignment ? (
    <button type="button" className="btn btn-ghost btn-sm" onClick={onManageAssignment}>
      Manage Desktop Pool assignment
    </button>
  ) : null

  const lightbox =
    lightboxMounted && typeof document !== 'undefined'
      ? createPortal(
          <dialog
            ref={lightboxRef}
            aria-label={`Expanded desktop pool frame for ${preferredDesktop}`}
            className="fixed inset-0 z-[2147483647] m-0 flex max-h-none max-w-none items-center justify-center border-0 bg-black/80 p-4 text-base-content backdrop:bg-black/80"
            data-testid="desktop-pool-lightbox-backdrop"
            onCancel={(e) => {
              e.preventDefault()
              closeExpanded()
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) closeExpanded()
            }}
          >
            <div
              className="flex max-h-[95vh] w-full max-w-[95vw] flex-col gap-3 rounded-box border border-base-300 bg-base-100 p-4 shadow-2xl"
              data-testid="desktop-pool-lightbox"
              data-source={displayedSource}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span
                    className={`badge badge-sm ${displayedIsAgent ? 'badge-info' : 'badge-ghost'}`}
                    data-testid="desktop-pool-lightbox-source"
                  >
                    {sourceLabel}
                    {frameTime ? ` · ${frameTime}` : ''}
                  </span>
                  <span className="font-medium" data-testid="desktop-pool-lightbox-desktop">
                    Desktop: {preferredDesktop}
                  </span>
                  <span className="text-base-content/70" data-testid="desktop-pool-lightbox-lease">
                    {leaseHolder ? `Leased by ${leaseHolder}` : 'Idle'}
                  </span>
                </div>
                <button
                  ref={closeButtonRef}
                  type="button"
                  className="btn btn-ghost btn-sm gap-1"
                  aria-label="Close expanded frame"
                  data-testid="desktop-pool-lightbox-close"
                  onClick={closeExpanded}
                >
                  <X className="h-4 w-4" />
                  Close
                </button>
              </div>
              <div
                className="flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-box bg-base-200"
                onClick={(e) => {
                  if (e.target === e.currentTarget) closeExpanded()
                }}
              >
                <img
                  src={imageSrc}
                  alt={`${agentName} desktop pool frame (${preferredDesktop}), expanded`}
                  className="max-h-[80vh] max-w-full object-contain"
                  data-testid="desktop-pool-lightbox-image"
                />
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-base-content/70">
                {displayedIsAgent ? (
                  <span className="font-medium text-info" data-testid="desktop-pool-lightbox-consumed-by">
                    Same frame consumed by {consumedBy}
                  </span>
                ) : (
                  <span data-testid="desktop-pool-lightbox-consumed-by">Live capture from the desktop-pool hub</span>
                )}
                {dims ? <span data-testid="desktop-pool-lightbox-dims">{dims}</span> : null}
                {displayed?.captured_at ? (
                  <span data-testid="desktop-pool-lightbox-timestamp">
                    Captured {new Date(displayed.captured_at).toLocaleString()}
                  </span>
                ) : null}
              </div>
            </div>
          </dialog>,
          document.body,
        )
      : null

  if (!preferredDesktop) return (
    <section className="mb-2 space-y-2 rounded-box border border-base-300 p-3" aria-label="Desktop Pool"
      data-testid="desktop-pool-screen-pane">
      <h3 className="text-sm font-semibold">Desktop Pool</h3>
      {metadataReady && desktops.length > 0 ? (
        <p className="text-xs text-base-content/70">{desktops.length} registered{poolSummary ? ' · ' + poolSummary : ''}</p>
      ) : null}
      <p className="text-sm" role="status">{emptyReason}</p>
      <div className="flex flex-wrap gap-2">
        {(desktopsQuery.isError || poolCfgQuery.isError) ? (
          <button type="button" className="btn btn-outline btn-sm" data-testid="desktop-pool-viewer-retry"
            onClick={refreshAll}>Retry</button>
        ) : null}
        {poolCfgQuery.isSuccess ? assignmentButton : null}
      </div>
    </section>
  )

  return (
    <figure className="mb-2 min-w-0 space-y-2" data-testid="desktop-pool-screen-pane">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold">Desktop Pool</h3>
          <p className="text-xs text-base-content/70">{desktops.length} registered{poolSummary ? ' · ' + poolSummary : ''}</p>
        </div>
        {assignmentButton}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <Monitor className="h-3.5 w-3.5 text-base-content/70" />
          <select
            className="select select-bordered select-xs max-w-full"
            aria-label="Desktop pool target"
            data-testid="desktop-pool-viewer-select"
            value={preferredDesktop}
            onChange={(e) => setSelectedDesktop(e.target.value)}
          >
            {eligible.map((d) => (
              <option key={d.id} value={d.id}>
                {d.id} ({d.driver.toUpperCase()} · {d.status})
              </option>
            ))}
          </select>
          <span
            className={`badge badge-xs ${leaseHolder ? 'badge-warning' : 'badge-ghost'}`}
            data-testid="desktop-pool-lease-holder"
          >
            {leaseHolder ? `Leased by ${leaseHolder}` : 'Idle'}
          </span>
        </div>

        <div className="flex items-center gap-2">
          <label className="flex cursor-pointer items-center gap-1 text-xs text-base-content/70">
            <input
              type="checkbox"
              className="checkbox checkbox-xs"
              checked={livePoll}
              onChange={(e) => setLivePoll(e.target.checked)}
              data-testid="desktop-pool-live-poll"
            />
            Live
          </label>
          <button
            ref={expandButtonRef}
            type="button"
            className="btn btn-ghost btn-xs gap-1"
            data-testid="desktop-pool-viewer-expand"
            aria-label="Expand desktop pool frame"
            onClick={openExpanded}
            disabled={!hasImage}
          >
            <Expand className="h-3 w-3" />
            Expand
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-xs gap-1"
            data-testid="desktop-pool-viewer-refresh"
            onClick={refreshAll}
            disabled={shotQuery.isFetching || desktopsQuery.isFetching}
          >
            <RefreshCw className={`h-3 w-3 ${shotQuery.isFetching || desktopsQuery.isFetching ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      <div className="relative flex aspect-video w-full items-center justify-center overflow-hidden rounded-box border border-base-300 bg-base-200 text-sm text-base-content/60">
        {isLoading ? (
          <span>Capturing frame from {preferredDesktop}…</span>
        ) : isError ? (
          <span className="px-4 text-center text-xs text-warning" data-testid="desktop-pool-viewer-error">
            Could not capture frame for {preferredDesktop}.
          </span>
        ) : displayed?.image_base64 && !safeMime ? (
          <span className="px-4 text-center text-xs text-warning" data-testid="desktop-pool-viewer-invalid-mime">
            Unsupported screenshot image format.
          </span>
        ) : hasImage ? (
          <button
            type="button"
            className="group h-full w-full cursor-zoom-in focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            aria-label={`Expand ${sourceLabel.toLowerCase()} for ${preferredDesktop}`}
            title="Click to expand"
            data-testid="desktop-pool-viewer-thumb-button"
            onClick={openExpanded}
          >
            <img
              src={imageSrc}
              alt={`${agentName} desktop pool frame (${preferredDesktop})`}
              className="h-full w-full object-contain"
              data-testid="desktop-pool-viewer-image"
            />
          </button>
        ) : (
          <span>No frame captured yet</span>
        )}
        {hasImage && displayed?.captured_at ? (
          <span
            className={`badge badge-sm pointer-events-none absolute left-2 top-2 shadow ${
              displayedIsAgent ? 'badge-info' : 'badge-neutral'
            }`}
            data-testid="desktop-pool-frame-source"
            data-source={displayedSource}
          >
            {sourceLabel} · {frameTime}
          </span>
        ) : hasImage ? (
          <span
            className="badge badge-sm badge-neutral pointer-events-none absolute left-2 top-2 shadow"
            data-testid="desktop-pool-frame-source"
            data-source={displayedSource}
          >
            {sourceLabel}
          </span>
        ) : null}
      </div>

      <figcaption className="text-xs text-base-content/70">
        {preferredDesktop
          ? `Desktop pool: ${preferredDesktop}${activeDesktopEntry?.driver ? ` (${activeDesktopEntry.driver.toUpperCase()})` : ''}`
          : `${agentName}'s desktop pool`}
        {displayedIsAgent ? ` — same frame consumed by ${consumedBy}` : ''}
      </figcaption>
      {lightbox}
    </figure>
  )
}
