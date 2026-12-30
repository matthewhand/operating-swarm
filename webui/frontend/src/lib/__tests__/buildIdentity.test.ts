import { describe, expect, it } from 'vitest'
import { classifyBuildIdentity, collectDocumentAssets, mergeBuildIdentityPoll, type BuildIdentityDecision } from '../buildIdentity'

describe('classifyBuildIdentity', () => {
  it('blocks a stale production bundle and keeps the draft', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-NEW.js'],
      serverRevision: 'a'.repeat(40),
      clientAssets: ['assets/index-OLD.js'],
      clientRevision: 'a'.repeat(40),
    })
    expect(decision.status).toBe('mismatch')
    expect(decision.reason).toBe('bundle-mismatch')
    expect(decision.blockDispatch).toBe(true)
    expect(decision.preserveDraft).toBe(true)
  })

  it('treats a rolled-back asset list as a mismatch', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-OLD.js'],
      clientAssets: ['assets/index-NEW.js', 'assets/index-OLD.css'],
    })
    expect(decision.reason).toBe('bundle-mismatch')
    expect(decision.blockDispatch).toBe(true)
  })

  it('treats a lazy chunk the index does not list as the same bundle', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-SAME.js'],
      serverRevision: 'a'.repeat(40),
      clientAssets: ['assets/ChatPage-LAZY.js', 'assets/index-SAME.js'],
      clientRevision: 'a'.repeat(40),
    })
    expect(decision.status).toBe('compatible')
    expect(decision.reason).toBe('assets-match')
    expect(decision.blockDispatch).toBe(false)
    expect(decision.preserveDraft).toBe(true)
  })

  it('still blocks when an index entry is missing from the document', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-SAME.js', 'assets/index-SAME.css'],
      clientAssets: ['assets/index-SAME.js', 'assets/ChatPage-LAZY.js'],
    })
    expect(decision.reason).toBe('bundle-mismatch')
    expect(decision.blockDispatch).toBe(true)
  })

  it('allows a matching bundle when one revision is only the short form', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-SAME.js'],
      serverRevision: 'abcdef1234567890',
      clientAssets: ['assets/index-SAME.js'],
      clientRevision: 'abcdef123456',
    })
    expect(decision.status).toBe('compatible')
    expect(decision.blockDispatch).toBe(false)
  })

  it('blocks mixed revisions that serve the same asset names', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-SAME.js'],
      serverRevision: 'a'.repeat(40),
      clientAssets: ['assets/index-SAME.js'],
      clientRevision: 'b'.repeat(40),
    })
    expect(decision.reason).toBe('mixed-revision')
    expect(decision.blockDispatch).toBe(true)
    expect(decision.preserveDraft).toBe(true)
  })

  it('does not call an unknown revision a match or a mismatch', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: true,
      serverAssets: ['assets/index-SAME.js'],
      serverRevision: null,
      clientAssets: ['assets/index-SAME.js'],
      clientRevision: null,
    })
    expect(decision.status).toBe('unknown')
    expect(decision.reason).toBe('revision-unknown')
    expect(decision.blockDispatch).toBe(false)
  })

  it('does not block when the build profile cannot be read', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: false,
      clientAssets: ['assets/index-OLD.js'],
    })
    expect(decision.status).toBe('unavailable')
    expect(decision.blockDispatch).toBe(false)
    expect(decision.preserveDraft).toBe(true)
  })

  it('holds a production send until the first profile arrives', () => {
    const decision = classifyBuildIdentity({
      runtime: 'production',
      profileAvailable: false,
      pending: true,
    })
    expect(decision.status).toBe('pending')
    expect(decision.blockDispatch).toBe(true)
  })

  it('keeps a dev server compatible even when the backend has a dist fingerprint', () => {
    const decision = classifyBuildIdentity({
      runtime: 'dev',
      profileAvailable: true,
      serverAssets: ['assets/index-BUILT.js'],
      clientAssets: [],
    })
    expect(decision.reason).toBe('source-run')
    expect(decision.blockDispatch).toBe(false)
  })
})

describe('mergeBuildIdentityPoll', () => {
  const row = (over: Partial<BuildIdentityDecision>): BuildIdentityDecision => ({
    status: 'compatible',
    blockDispatch: false,
    preserveDraft: true,
    reason: 'assets-match',
    remediation: '',
    ...over,
  })

  it('keeps a proven mismatch when a later poll fails', () => {
    const mismatch = row({ status: 'mismatch', blockDispatch: true, reason: 'bundle-mismatch', remediation: 'Reload' })
    const unavailable = row({ status: 'unavailable', blockDispatch: false, reason: 'build-profile-unavailable' })
    expect(mergeBuildIdentityPoll(mismatch, unavailable)).toBe(mismatch)
  })

  it('keeps a proven mismatch when a later profile has no asset list', () => {
    const mismatch = row({ status: 'mismatch', blockDispatch: true, reason: 'bundle-mismatch', remediation: 'Reload' })
    const unknown = row({ status: 'unknown', blockDispatch: false, reason: 'server-bundle-unknown' })
    expect(mergeBuildIdentityPoll(mismatch, unknown)).toBe(mismatch)
  })

  it('replaces a proven mismatch only when the next poll is compatible', () => {
    const mismatch = row({ status: 'mismatch', blockDispatch: true, reason: 'bundle-mismatch', remediation: 'Reload' })
    const compatible = row({ status: 'compatible', blockDispatch: false, reason: 'assets-match' })
    expect(mergeBuildIdentityPoll(mismatch, compatible)).toBe(compatible)
  })

  it('lets the first pending lookup time out without bricking chat', () => {
    const pending = row({ status: 'pending', blockDispatch: true, reason: 'identity-pending' })
    const unavailable = row({ status: 'unavailable', blockDispatch: false, reason: 'build-profile-unavailable' })
    expect(mergeBuildIdentityPoll(pending, unavailable).reason).toBe('build-profile-unavailable')
  })
})

describe('collectDocumentAssets', () => {
  it('reads hashed script and stylesheet names and ignores the dev entry', () => {
    document.body.innerHTML = [
      '<script type="module" src="/assets/index-AbC123.js"></script>',
      '<link rel="stylesheet" href="/assets/index-AbC123.css">',
      '<link rel="modulepreload" href="/assets/chunk-Def456.js">',
      '<script type="module" src="/src/main.tsx"></script>',
    ].join('')
    expect(collectDocumentAssets(document)).toEqual([
      'assets/chunk-Def456.js',
      'assets/index-AbC123.css',
      'assets/index-AbC123.js',
    ])
    document.body.innerHTML = ''
  })
})

it('blocks known revision disagreement even without an asset list', () => {
  expect(classifyBuildIdentity({
    runtime: 'production', profileAvailable: true,
    serverRevision: 'abcdef1', clientRevision: '1234567',
  })).toMatchObject({ reason: 'mixed-revision', blockDispatch: true, preserveDraft: true })
})
