/**
 * Browser half of the release-identity decision.
 *
 * The table matches ``classify_client_identity`` in
 * ``src/swarm/core/build_identity.py``. A production tab blocks when an
 * ``index.html`` entry is missing from the document, or two known revisions
 * disagree. Extra lazy-chunk names are the same bundle. Unknown and
 * unavailable stay honest and do not block. The draft is always kept.
 */

export type BuildIdentityStatus = 'compatible' | 'mismatch' | 'unknown' | 'unavailable' | 'pending'

export interface BuildIdentityDecision {
  status: BuildIdentityStatus
  blockDispatch: boolean
  preserveDraft: true
  reason: string
  remediation: string
}

export interface BuildIdentityInput {
  runtime: 'production' | 'dev'
  profileAvailable: boolean
  pending?: boolean
  serverAssets?: string[] | null
  serverRevision?: string | null
  clientAssets?: string[] | null
  clientRevision?: string | null
}

function sameRevision(left: string | null | undefined, right: string | null | undefined): boolean | null {
  if (typeof left !== 'string' || typeof right !== 'string') return null
  const a = left.trim().toLowerCase()
  const b = right.trim().toLowerCase()
  if (![a, b].every(token => /^[0-9a-f]{7,64}$/.test(token))) return null
  if (a === b) return true
  if (a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a))) return true
  return false
}

export function classifyBuildIdentity(input: BuildIdentityInput): BuildIdentityDecision {
  const keep = { preserveDraft: true as const }
  if (input.runtime !== 'production') {
    return { ...keep, status: 'compatible', blockDispatch: false, reason: 'source-run', remediation: '' }
  }
  if (!input.profileAvailable) {
    if (input.pending) {
      return {
        ...keep,
        status: 'pending',
        blockDispatch: true,
        reason: 'identity-pending',
        remediation: 'Checking which build this tab is connected to.',
      }
    }
    return {
      ...keep,
      status: 'unavailable',
      blockDispatch: false,
      reason: 'build-profile-unavailable',
      remediation: 'Build identity is unavailable. Unsent text stays in the composer.',
    }
  }
  const server = [...(input.serverAssets ?? [])].sort()
  const client = [...(input.clientAssets ?? [])].sort()
  const same = sameRevision(input.serverRevision, input.clientRevision)
  if (server.length === 0 && same !== false) {
    return {
      ...keep,
      status: 'unknown',
      blockDispatch: false,
      reason: 'server-bundle-unknown',
      remediation: 'The backend has no built bundle fingerprint.',
    }
  }
  // index.html does not name route chunks. Vite prepends those modulepreload
  // links before the first poll, so the document is a superset of the fingerprint.
  if (!server.every((name) => client.includes(name))) {
    return {
      ...keep,
      status: 'mismatch',
      blockDispatch: true,
      reason: 'bundle-mismatch',
      remediation:
        'This tab is serving a different bundle than the backend. Reload chat to fetch the current build.',
    }
  }
  if (same === false) {
    return {
      ...keep,
      status: 'mismatch',
      blockDispatch: true,
      reason: 'mixed-revision',
      remediation:
        'This tab and the backend are running different revisions. Reload chat when the current build is available.',
    }
  }
  if (same === null) {
    return {
      ...keep,
      status: 'unknown',
      blockDispatch: false,
      reason: 'revision-unknown',
      remediation: 'Bundle assets match. The source revision is unknown.',
    }
  }
  return { ...keep, status: 'compatible', blockDispatch: false, reason: 'assets-match', remediation: '' }
}

/**
 * A failed re-poll is not evidence that a proven mismatch went away.
 * The first lookup is still pending, so a timeout there may become unavailable
 * and allow. A later failure keeps the blocking decision.
 */
export function mergeBuildIdentityPoll(
  previous: BuildIdentityDecision,
  next: BuildIdentityDecision,
): BuildIdentityDecision {
  // A proven block stands until a later poll is positively compatible, or
  // replaces it with a new block. An empty asset list or a failed read is
  // not evidence that the mismatch went away. The first lookup is still
  // pending, so a timeout there may become unavailable and allow.
  if (
    previous.blockDispatch &&
    previous.reason !== 'identity-pending' &&
    !next.blockDispatch &&
    next.status !== 'compatible' &&
    next.reason !== 'payload-verified'
  ) {
    return previous
  }
  return next
}

const ASSET_RE = /(?:^|\/)(assets\/[\w.-]+\.(?:js|css))(?:\?|#|$)/

/** Asset names in the loaded document, in the same shape the backend fingerprints. */
export function collectDocumentAssets(doc: Document | null = typeof document === 'undefined' ? null : document): string[] {
  if (!doc) return []
  const found = new Set<string>()
  // Same set the backend fingerprints: every script src and link href under
  // assets/*.js|css, including modulepreload. Skipping preloads made a
  // coherent production bundle look like a mismatch.
  doc.querySelectorAll('script[src], link[href]').forEach((node) => {
    const raw = node.getAttribute('src') || node.getAttribute('href') || ''
    const match = ASSET_RE.exec(raw)
    if (match) found.add(match[1])
  })
  return [...found].sort()
}
