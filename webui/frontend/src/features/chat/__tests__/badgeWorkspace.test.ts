/**
 * The render-boundary guard, on its own.
 *
 * `badgeWorkspace` exists because `ChatHeader` takes the workspace label as a
 * prop, and any caller can hand it a string. The happy path never needs it —
 * `agentWorkspace` already sanitizes at the write — so without a test this
 * module looks like dead defensive code and gets deleted by the next reader who
 * cannot work out what it is for.
 *
 * What it is for: a git remote routinely embeds an operator token, and the badge
 * is a thing people screenshot. The failure mode this converts from "a
 * credential in a screenshot" to "a slightly-wrong label" is a caller that skips
 * `agentWorkspace` entirely. These cases are that caller.
 */

import { describe, expect, it } from 'vitest'
import { badgeWorkspaceLabels } from '../badgeWorkspace'

const TOKEN = 'ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHH'

describe('badgeWorkspaceLabels: the ordinary case is a no-op', () => {
  it('passes through labels that carry no remote at all', () => {
    const input = {
      full: 'matthewhand/open-swarm-private — branch: fix/1900',
      display: 'matthewhand/open-swarm-private — branch: fix/1900',
      accessible: 'matthewhand/open-swarm-private — branch: fix/1900 (/home/demo-user/x)',
    }
    expect(badgeWorkspaceLabels(input)).toEqual(input)
  })

  it('passes through a plain folder label', () => {
    const input = { full: '/srv/work — branch: main', display: '.../work — branch: main', accessible: '.../work — branch: main (/srv/work)' }
    expect(badgeWorkspaceLabels(input)).toEqual(input)
  })

  it('never invents content: blanks stay blank', () => {
    expect(badgeWorkspaceLabels({})).toEqual({ full: '', display: '', accessible: '' })
    expect(badgeWorkspaceLabels({ full: null, display: undefined })).toEqual({
      full: '',
      display: '',
      accessible: '',
    })
  })

  it('falls back to full when only the painted form is missing', () => {
    const out = badgeWorkspaceLabels({ full: 'org/repo' })
    expect(out.display).toBe('org/repo')
    expect(out.accessible).toBe('org/repo')
  })
})

describe('badgeWorkspaceLabels: a raw remote never survives', () => {
  it('reduces a token-bearing URL to its slug', () => {
    const out = badgeWorkspaceLabels({
      full: `https://ci-bot:${TOKEN}@github.com/org/repo`,
      display: `https://ci-bot:${TOKEN}@github.com/org/repo`,
      accessible: `https://ci-bot:${TOKEN}@github.com/org/repo`,
    })
    for (const value of [out.full, out.display, out.accessible]) {
      expect(value).toBe('org/repo')
      expect(value).not.toContain(TOKEN)
      expect(value).not.toContain('ci-bot')
    }
  })

  it('strips the credentials off an ssh remote too', () => {
    expect(badgeWorkspaceLabels({ full: 'git@github.com:org/repo.git' }).full).toBe('org/repo')
  })

  it('drops a query-string token', () => {
    const out = badgeWorkspaceLabels({ full: `https://github.com/org/repo?token=${TOKEN}` })
    expect(out.full).not.toContain(TOKEN)
    expect(out.full).toContain('org/repo')
  })

  it('reduces a remote embedded in a longer label', () => {
    // What a caller composing the string by hand produces.
    const out = badgeWorkspaceLabels({
      full: `work — branch: main (https://u:${TOKEN}@github.com/org/repo)`,
    })
    expect(out.full).not.toContain(TOKEN)
    expect(out.full).not.toContain('u:')
  })

  it('blanks an unresolvable remote rather than passing a string it distrusts', () => {
    // The alternative — returning the input — would keep whatever was in it.
    // Nothing identifying survives, so the honest answer is nothing.
    expect(badgeWorkspaceLabels({ full: `https://${TOKEN}@` }).full).toBe('')
  })

  it('leaves an owner/repo slug alone, because a slash is not a scheme', () => {
    expect(badgeWorkspaceLabels({ full: 'org/repo' }).full).toBe('org/repo')
    expect(badgeWorkspaceLabels({ full: 'gitlab.com/org/repo' }).full).toBe('gitlab.com/org/repo')
  })
})
