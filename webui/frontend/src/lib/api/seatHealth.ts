/** Seat health endpoints — one batch call per poll tick. */
import type { SeatKind } from './types'
import { apiPost } from './client'

export interface SeatHealthRefPayload {
  /**
   * The canonical seat vocabulary, not a local list. This field is what goes
   * on the wire, so it must be able to *name* every seat kind — including one
   * the probe endpoint has no answer for. Which of those it is sensible to send
   * is the store's decision (`isProbeableSeatKind`), not a narrowing of the
   * type here: a narrow union here made a team seat unrepresentable and
   * silently un-healthable, and read like a deliberate choice rather than a gap.
   */
  kind: SeatKind
  seat_id: string
  cli?: string
  base_url?: string
  api_key_env?: string
  model?: string
}

export interface SeatHealthInventory {
  total: number | null
  active: number | null
  idle: number | null
  attention: number | null
  complete: boolean
  scope?: string
  reason?: string
}

export interface SeatHealthRow {
  seat_id: string
  kind: string
  state: 'unknown' | 'ok' | 'broken'
  reason: string
  latency_ms: number
  checked_at: number
  broken: boolean
  /** #1783: the remote probe's machine-readable "nothing was probed" code. */
  gap?: string
  /**
   * #1876: the harness KIND the server resolved for this remote instance.
   *
   * Absent for every non-remote row, and for a remote whose verdict is missing.
   * A remote id routinely does not name its kind — `nemohermes` is a `hermes`,
   * `trueforge-2` is a `trueforge` — so a surface holding only a kind (an agent
   * row, a pinned agent tile) cannot work the mapping out for itself, and
   * guessing it is what let a dead instance hide behind a healthy sibling.
   */
  remote_kind?: string
  /** Normalized live agent counts when reported by a probe (e.g. Orca). */
  inventory?: SeatHealthInventory | null
}

export interface SeatHealthBatchResponse {
  object: string
  results: SeatHealthRow[]
  checked: number
  broken: number
}

export function probeSeatHealthBatch(
  seats: SeatHealthRefPayload[],
): Promise<SeatHealthRow[]> {
  return apiPost<SeatHealthBatchResponse>('/v1/seats/health', { seats, force: false }).then(
    (res) => res?.results ?? [],
  )
}

/**
 * #1783 — remote health rides the seat batch, so N remotes cost ONE write.
 *
 * There is no batch form of `POST /v1/remotes/<id>/health/`; the per-id route
 * stays for the one-shot "test this remote" button in Settings, which is a
 * deliberate single user action. The 60s poll cannot afford it: one POST per
 * remote per tick is what put ~290k requests on that endpoint in a day, against
 * a 1-per-minute DRF write throttle.
 *
 * `POST /v1/seats/health` already probes `kind: "remote"` through the same
 * `remotes.check_health`, cached server-side for `CACHE_TTL_S`, so this is one
 * real probe per remote per minute however many clients ask. `gap` rides along
 * in the row so "never configured" stays distinguishable from "no verdict"
 * without parsing `reason` prose.
 */
export function probeRemoteHealthBatch(
  remoteIds: string[],
): Promise<SeatHealthRow[]> {
  return apiPost<SeatHealthBatchResponse>('/v1/seats/health', {
    seats: remoteIds.map((id) => ({ kind: 'remote' as const, seat_id: id })),
    force: false,
  }).then((res) => res?.results ?? [])
}
