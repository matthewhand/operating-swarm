import { afterEach, expect, it, vi } from 'vitest'
import type { BuildProfile } from '../api/types'
import * as gate from '../buildIdentityGate'

const revision = 'a'.repeat(40)
const payload = 'd'.repeat(64)

afterEach(() => {
  document.querySelectorAll('[data-release-fixture]').forEach(node => node.remove())
  vi.unstubAllEnvs()
  gate.resetBuildIdentityForTests()
})

function profile(sha = revision, digest = payload, assets: unknown = ['assets/app.js']) {
  return {
    frontend: { assets },
    manifest: { source_revision_full: sha, dist: {
      sha256: 'f'.repeat(64), status: sha ? 'compatible' : 'unknown', payload: digest,
    } },
  } as BuildProfile
}

function page(sha = revision) {
  vi.stubEnv('PROD', true)
  vi.stubEnv('VITE_SOURCE_REVISION', sha)
  document.head.insertAdjacentHTML('beforeend',
    '<meta data-release-fixture name="oswarm-dist" content="' + payload + '"><script data-release-fixture src="/assets/app.js"></script>')
}

it('holds stale, malformed, partial and unavailable builds until the exact build returns', () => {
  page()
  for (const bad of [null, profile(revision.slice(0, 12)), profile(revision, 'c'.repeat(64)),
    profile(revision, payload, []), profile(revision, payload, 'invalid'), profile(revision, payload, ['assets/app.js', 'assets/a.css'])]) {
    gate.noteBuildProfile(profile(), false)
    expect(gate.buildIdentityBlocksDispatch()).toBe(false)
    gate.noteBuildProfile(bad, !bad)
    expect(gate.buildIdentityBlocksDispatch()).toBe(true)
    expect(gate.buildIdentityRemediation()).toMatch(/Reload chat/)
    expect(gate.buildIdentityRemediation()).not.toMatch(/draft|copy/i)
  }
})

it('keeps unversioned exports usable when payload bytes match', () => {
  page('')
  gate.noteBuildProfile(null, true)
  expect(gate.buildIdentityBlocksDispatch()).toBe(true)
  gate.noteBuildProfile(profile(''), false)
  expect(gate.getBuildIdentitySnapshot().status).toBe('unknown')
  expect(gate.buildIdentityBlocksDispatch()).toBe(false)
  gate.noteBuildProfile(profile('', 'c'.repeat(64)), false)
  expect(gate.buildIdentityBlocksDispatch()).toBe(true)
  gate.noteBuildProfile(profile(''), false)
  expect(gate.buildIdentityBlocksDispatch()).toBe(false)
  document.querySelector('meta[name="oswarm-dist"]')?.remove()
  gate.noteBuildProfile(profile(''), false)
  expect(gate.buildIdentityBlocksDispatch()).toBe(true)
})
