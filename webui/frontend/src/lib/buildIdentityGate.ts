/**
 * Process-wide build identity for the composer gate.
 *
 * Production waits for ``/v1/system/build/`` before the first send so a stale
 * tab cannot dispatch during the lookup. Development does not block: the dev
 * server is a source run even when a dist directory exists.
 */

import { fetchBuildProfile } from './api/settings'
import { onSpaStatus, spaStatus } from './spaSocket'
import type { BuildProfile } from './api/types'
import {
  classifyBuildIdentity,
  collectDocumentAssets,
  mergeBuildIdentityPoll,
  type BuildIdentityDecision,
} from './buildIdentity'

type Listener = () => void

const listeners = new Set<Listener>()

function runtime(): 'production' | 'dev' {
  return import.meta.env.PROD ? 'production' : 'dev'
}

function clientRevision(): string | null {
  const value = import.meta.env.VITE_SOURCE_REVISION
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function decide(profile: BuildProfile | null, pending: boolean, unavailable: boolean): BuildIdentityDecision {
  // New builds require the full revision and verified bytes of the complete
  // distribution. Keep legacy source-run behavior for unstamped clients.
  const manifest = profile?.manifest
  const tag = typeof document === 'undefined' ? null : document.querySelector('meta[name="oswarm-dist"]')
  const payload = tag?.getAttribute('content') ?? ''
  const assets = profile?.frontend?.assets
  const validAssets = Array.isArray(assets) && assets.every(name => typeof name === 'string')
  const exact = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(clientRevision() ?? '')
  const incomplete = (tag || manifest?.dist?.payload) && (
    !/^[a-f0-9]{64}$/.test(payload) || manifest?.dist?.payload !== payload ||
    !/^[a-f0-9]{64}$/.test(manifest?.dist?.sha256 ?? '') ||
    !validAssets || !assets.some(name => name.endsWith('.js')) ||
    (exact && (manifest?.dist?.status !== 'compatible' || manifest.source_revision_full !== clientRevision()))
  )
  if (runtime() === 'production' && !pending &&
      (incomplete || manifest?.coherence?.status === 'mismatch' || manifest?.dist?.status === 'mismatch')) {
    return {
      status: 'mismatch', reason: 'release-unverified', blockDispatch: true, preserveDraft: true,
      remediation: 'Sending is paused. Reload chat to connect to the current build.',
    }
  }
  const result = classifyBuildIdentity({
    runtime: runtime(),
    profileAvailable: !pending && !unavailable && profile != null,
    pending,
    serverAssets: validAssets ? assets : null,
    serverRevision: profile?.manifest?.source_revision_full ?? profile?.source_revision ?? null,
    clientAssets: collectDocumentAssets(),
    clientRevision: clientRevision(),
  })
  // A verified byte match can recover an unversioned export after an outage.
  // Its source SHA remains unknown, so do not label it an exact revision match.
  if (tag && !incomplete && result.reason === 'revision-unknown') {
    return { ...result, reason: 'payload-verified' }
  }
  return result
}

let decision: BuildIdentityDecision = decide(null, runtime() === 'production', false)

function emit(): void {
  listeners.forEach((listener) => listener())
}

export function subscribeBuildIdentity(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getBuildIdentitySnapshot(): BuildIdentityDecision {
  return decision
}

const SERVER_SNAPSHOT: BuildIdentityDecision = {
  status: 'pending',
  blockDispatch: false,
  preserveDraft: true,
  reason: 'identity-pending',
  remediation: '',
}

export function getBuildIdentityServerSnapshot(): BuildIdentityDecision {
  return SERVER_SNAPSHOT
}

export function buildIdentityBlocksDispatch(): boolean {
  return decision.blockDispatch
}

export function buildIdentityRemediation(): string {
  return decision.remediation
}

export function noteBuildProfile(profile: BuildProfile | null, unavailable: boolean): void {
  decision = mergeBuildIdentityPoll(decision, decide(profile, false, unavailable))
  emit()
}

/** Production-only poll. Tests and the dev server do not start it. */
export function startBuildIdentityWatch(): () => void {
  if (runtime() !== 'production') return () => {}
  let cancelled = false
  let settled = false
  let started = 0
  const finish = (profile: BuildProfile | null, unavailable: boolean) => {
    if (cancelled) return
    settled = true
    noteBuildProfile(profile, unavailable)
  }
  const tick = () => {
    const id = ++started
    const apply = (profile: BuildProfile | null, unavailable: boolean) => {
      if (id !== started) return
      finish(profile, unavailable)
    }
    void fetchBuildProfile().then(
      (profile) => apply(profile, false),
      () => apply(null, true),
    )
  }
  tick()
  let opened = spaStatus() === 'open'
  const connection = onSpaStatus(status => {
    if (status !== 'open') return
    if (opened) {
      if (!decision.blockDispatch) {
        decision = decide(null, true, false)
        emit()
      }
      tick()
    }
    opened = true
  })
  window.addEventListener('focus', tick)
  const interval = setInterval(tick, 60_000)
  const timeout = setTimeout(() => {
    if (!settled) finish(null, true)
  }, 5_000)
  return () => {
    cancelled = true
    clearInterval(interval)
    clearTimeout(timeout)
    window.removeEventListener('focus', tick)
    connection.release()
  }
}

export function resetBuildIdentityForTests(): void {
  decision = decide(null, false, false)
  emit()
}
