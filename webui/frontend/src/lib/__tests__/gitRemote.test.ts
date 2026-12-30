/**
 * Turning a git remote into the string a human recognises.
 *
 * `/home/demo-user/open-swarm-private` is noise; `matthewhand/open-swarm-private`
 * is the answer to "which repo is this". Getting there means parsing the remote,
 * and a remote URL is the most credential-bearing string in this system —
 * `https://user:ghp_xxx@github.com/org/repo` is a normal working configuration,
 * not a mistake.
 *
 * So the first test in this file is the one that matters: a credential-bearing
 * remote in, and neither the username nor the token out. Every other assertion
 * exists because someone reached for the raw URL instead of the parsed one and
 * got it into a badge that people screenshot.
 */

import { describe, expect, it } from 'vitest'
import {
  BOUND_FOLDER_ELLIPSIS,
  MAX_REPO_SLUG,
  TAIL_ELLIPSIS,
  repoSlugFromRemote,
  safeRemoteUrl,
} from '../gitRemote'

describe('the credential case: a remote URL that embeds a token', () => {
  const TOKEN = 'ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH'

  it('renders owner/repo and nothing else for an https remote with a token', () => {
    const remote = `https://ci-bot:${TOKEN}@github.com/org/repo.git`
    const out = [repoSlugFromRemote(remote), safeRemoteUrl(remote)].join(' ')
    expect(out).toContain('org/repo')
    expect(out).not.toContain(TOKEN)
    expect(out).not.toContain('ci-bot')
  })

  it('drops a token that appears with no username at all', () => {
    const remote = `https://${TOKEN}@github.com/org/repo`
    expect(safeRemoteUrl(remote)).toBe('github.com/org/repo')
    expect(repoSlugFromRemote(remote)).toBe('org/repo')
  })

  it('drops a token carried in the query string or fragment', () => {
    const remote = `https://github.com/org/repo.git?access_token=${TOKEN}#x-${TOKEN}`
    expect(safeRemoteUrl(remote)).toBe('github.com/org/repo.git')
    expect(repoSlugFromRemote(remote)).toBe('org/repo')
  })

  it('drops the user from an scp-style ssh remote', () => {
    expect(safeRemoteUrl('git@github.com:org/repo.git')).toBe('github.com/org/repo.git')
    expect(safeRemoteUrl('ssh://git@github.com:2222/org/repo.git')).toBe('github.com/org/repo.git')
    expect(safeRemoteUrl('gh-user:password@github.com:org/repo.git')).toBe('github.com/org/repo.git')
  })

  it('never lets a credential-looking string reach the slug', () => {
    const remotes = [
      `https://x-access-token:${TOKEN}@github.com/org/repo.git`,
      `https://oauth2:${TOKEN}@gitlab.com/org/repo`,
      `https://${TOKEN}@github.com/org/repo`,
      `git@github.com:org/repo.git?private_token=${TOKEN}`,
    ]
    for (const remote of remotes) {
      const shown = `${repoSlugFromRemote(remote)}|${safeRemoteUrl(remote)}`
      expect(shown, remote).not.toContain(TOKEN)
      expect(shown, remote).not.toContain('oauth2')
      expect(shown, remote).not.toContain('x-access-token')
      // And something identifying survives, so the test is not passing on an
      // empty string.
      expect(shown, remote).toMatch(/repo/)
    }
  })

  it('round-trips its own output, so a sanitized remote re-parses identically', () => {
    // `safeRemoteUrl` drops the scheme, which leaves `github.com/org/repo`
    // ambiguous: a host-qualified remote, or an owner literally named
    // `github.com`? A github owner cannot contain a dot, which is the fact that
    // resolves it — and this is the test that says so.
    const remotes = [
      'https://github.com/org/repo.git',
      'https://ci-bot:tok@github.com/org/repo',
      'git@github.com:org/repo.git',
      'https://gitlab.com/org/repo.git',
    ]
    for (const remote of remotes) {
      const safe = safeRemoteUrl(remote)
      expect(repoSlugFromRemote(safe), safe).toBe(repoSlugFromRemote(remote))
    }
  })
})

describe('repoSlugFromRemote: the shape a human recognises', () => {
  it('drops the host for github, because owner/repo already says it', () => {
    expect(repoSlugFromRemote('https://github.com/matthewhand/open-swarm-private')).toBe(
      'matthewhand/open-swarm-private',
    )
    expect(repoSlugFromRemote('git@github.com:org/repo.git')).toBe('org/repo')
    expect(repoSlugFromRemote('https://www.github.com/org/repo.git')).toBe('org/repo')
  })

  it('keeps a non-github host, so two `org/repo` on different hosts differ', () => {
    expect(repoSlugFromRemote('https://gitlab.com/org/repo.git')).toBe('gitlab.com/org/repo')
    expect(repoSlugFromRemote('git@fixture-domain-1.test:team/svc.git')).toBe(
      'fixture-domain-1.test/team/svc',
    )
  })

  it('accepts the bare owner/repo an operator typed into the repo field', () => {
    expect(repoSlugFromRemote('org/repo')).toBe('org/repo')
    expect(repoSlugFromRemote('  org/repo  ')).toBe('org/repo')
  })

  it('names the repository, not the page or the tree you were looking at', () => {
    // Someone pastes a browser URL into the repo field. The badge must still say
    // which repository it is.
    expect(repoSlugFromRemote('https://github.com/org/repo/tree/main')).toBe('org/repo')
    expect(repoSlugFromRemote('https://github.com/org/repo/')).toBe('org/repo')
  })

  it('returns empty for anything that does not name a repository', () => {
    expect(repoSlugFromRemote('')).toBe('')
    expect(repoSlugFromRemote('   ')).toBe('')
    expect(repoSlugFromRemote(null)).toBe('')
    expect(repoSlugFromRemote('not a repo')).toBe('')
    expect(repoSlugFromRemote('https://github.com/')).toBe('')
  })

  it('bounds the slug so an absurd owner or repo name cannot eat the badge', () => {
    const long = `https://github.com/${'a'.repeat(120)}/${'b'.repeat(200)}.git`
    const slug = repoSlugFromRemote(long)
    expect(slug.length).toBeLessThanOrEqual(MAX_REPO_SLUG)
    expect(slug.endsWith(TAIL_ELLIPSIS)).toBe(true)
    // The head survives: `owner/` is the half that tells two similarly-named
    // repositories apart, and cutting it would make the truncation ambiguous.
    expect(slug.startsWith('a')).toBe(true)
  })
})

describe('safeRemoteUrl: the value we are willing to store', () => {
  it('is host + path and nothing else', () => {
    expect(safeRemoteUrl('https://github.com/org/repo.git')).toBe('github.com/org/repo.git')
    expect(safeRemoteUrl('ssh://git@github.com/org/repo.git')).toBe('github.com/org/repo.git')
  })

  it('is empty rather than the input when the input is unusable', () => {
    expect(safeRemoteUrl('')).toBe('')
    expect(safeRemoteUrl('://')).toBe('')
  })
})

describe('the ellipsis markers are two different characters on purpose', () => {
  it('a continued path gets the three dots the issue asks for', () => {
    // `.../app` is a path that got shorter, and the marker reads as more path to
    // the left — which is exactly the information the truncation removed.
    expect(BOUND_FOLDER_ELLIPSIS).toBe('...')
  })

  it('a cut string gets one character, because nothing was removed before it', () => {
    // Spelled as an escape so the test does not simply re-state the literal it
    // is checking — a copy-paste of the implementation would pass either way,
    // but the escape makes the character being asserted unambiguous.
    expect(TAIL_ELLIPSIS).toBe('\u2026')
    expect(TAIL_ELLIPSIS).toHaveLength(1)
  })
})
