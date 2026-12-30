import { afterEach, describe, expect, it } from 'vitest'
import { AGENT_EDITS_KEY, loadAgentEdit, saveAgentEdit } from '../agentEdits'
import {
  BADGE_BRANCH_MAX,
  BADGE_DISPLAY_MAX,
  BADGE_IDENTITY_MAX,
  FOLDER_FORMAT_ERROR,
  GITHUB_REPO_FORMAT_ERROR,
  checkoutRepoLabel,
  emptyWorkspaceFields,
  formatNavbarWorkspaceAccessibleName,
  formatNavbarWorkspaceSubtitle,
  formatNavbarWorkspaceSubtitleDisplay,
  formatWorkspaceIdentity,
  isValidFolderPath,
  isValidGithubRepo,
  loadAgentWorkspace,
  navbarWorkspaceSubtitle,
  navbarWorkspaceSubtitleParts,
  persistSessionWorkspace,
  saveAgentWorkspace,
  truncatePathLeading,
} from '../agentWorkspace'

describe('agentWorkspace (REQ-166 Phase 0)', () => {
  afterEach(() => {
    localStorage.removeItem(AGENT_EDITS_KEY)
  })

  it('starts empty and persists folder + repo without enabling workspaces', () => {
    expect(loadAgentWorkspace('cli_agent')).toEqual(emptyWorkspaceFields())
    const saved = saveAgentWorkspace('cli_agent', {
      folder: '  /home/dev/tool  ',
      githubRepo: '  acme/app  ',
      workspacesEnabled: true,
    })
    expect(saved).toEqual({
      folder: '/home/dev/tool',
      githubRepo: 'acme/app',
      workspacesEnabled: true,
    })
    expect(loadAgentWorkspace('cli_agent')).toEqual(saved)
  })

  it('clears workspaces when repo is blank or invalid', () => {
    saveAgentEdit('cli_agent', { githubRepo: 'acme/app', workspacesEnabled: true })
    expect(saveAgentWorkspace('cli_agent', { githubRepo: '' }).workspacesEnabled).toBe(false)
    saveAgentEdit('cli_agent', { githubRepo: 'acme/app', workspacesEnabled: true })
    expect(saveAgentWorkspace('cli_agent', { githubRepo: 'not a repo' }).workspacesEnabled).toBe(false)
  })

  it('validates folder path format chrome', () => {
    expect(isValidFolderPath('')).toBe(true)
    expect(isValidFolderPath('/home/dev/tool')).toBe(true)
    expect(isValidFolderPath('./project')).toBe(true)
    expect(isValidFolderPath('/invalid/*/path')).toBe(false)
    expect(FOLDER_FORMAT_ERROR).toMatch(/valid directory path/i)
  })

  it('validates GitHub repo format chrome', () => {
    expect(isValidGithubRepo('')).toBe(true)
    expect(isValidGithubRepo('acme/app')).toBe(true)
    expect(isValidGithubRepo('https://github.com/acme/app')).toBe(true)
    expect(isValidGithubRepo('https://github.com/acme/app.git')).toBe(true)
    expect(isValidGithubRepo('not a repo')).toBe(false)
    expect(isValidGithubRepo('https://example.com/acme/app')).toBe(false)
    expect(GITHUB_REPO_FORMAT_ERROR).toMatch(/owner\/repo/i)
  })
})

describe('navbar workspace subtitle (#65)', () => {
  afterEach(() => {
    localStorage.removeItem(AGENT_EDITS_KEY)
  })

  it('formats folder, workspace, and branch without an empty line', () => {
    expect(formatNavbarWorkspaceSubtitle({})).toBe('')
    expect(formatNavbarWorkspaceSubtitle({ folder: '  ', branch: '  ' })).toBe('')
    // With no folder the bound repo is the identity, so #65's behaviour holds.
    expect(formatNavbarWorkspaceSubtitle({ workspace: 'acme/app' })).toBe('acme/app')
    expect(formatNavbarWorkspaceSubtitle({ branch: 'main' })).toBe('branch: main')
    expect(formatNavbarWorkspaceSubtitle({ workspace: 'acme/app', branch: 'feat/x' })).toBe(
      'acme/app — branch: feat/x',
    )
  })

  it('reads the live agent edit and prefers the folder over a bound repo', () => {
    expect(navbarWorkspaceSubtitle('')).toBe('')
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('')
    saveAgentEdit('cli_agent', { githubRepo: 'acme/app', gitBranch: 'main' })
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('acme/app — branch: main')
    // A bound Folder outranks a bound repo — that ordering predates #1900 and
    // #1900 does not change it.
    saveAgentEdit('cli_agent', { folder: '/home/dev/tool', gitBranch: 'main' })
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('.../tool — branch: main')
  })

  it('persists session cwd and branch onto the agent edit', () => {
    persistSessionWorkspace('cli_agent', {
      folder: ' /home/dev/tool ',
      gitBranch: ' feat/x ',
    })
    expect(loadAgentWorkspace('cli_agent').folder).toBe('/home/dev/tool')
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('.../tool — branch: feat/x')
  })

  it('retires the previous checkout facts when the folder is re-pointed', () => {
    // Branch and remote both describe ONE checkout. Carrying either across a
    // folder change would name a repository the folder no longer points at,
    // which is a worse lie than naming none.
    saveAgentEdit('cli_agent', {
      folder: '/home/dev/one',
      gitBranch: 'feat/one',
      gitRepo: 'acme/one',
      gitRemote: 'github.com/acme/one',
    })
    saveAgentEdit('cli_agent', { folder: '/home/dev/two' })
    const edit = loadAgentEdit('cli_agent')
    expect(edit.folder).toBe('/home/dev/two')
    expect(edit.gitBranch).toBeUndefined()
    expect(edit.gitRepo).toBeUndefined()
    expect(edit.gitRemote).toBeUndefined()
  })

  it('keeps the checkout facts when a select re-reports the same folder', () => {
    saveAgentEdit('cli_agent', {
      folder: '/home/dev/one',
      gitBranch: 'feat/one',
      gitRepo: 'acme/one',
    })
    // Same folder, new branch: that is a `git checkout`, not a re-point.
    saveAgentEdit('cli_agent', { folder: '/home/dev/one', gitBranch: 'feat/two' })
    expect(loadAgentEdit('cli_agent').gitRepo).toBe('acme/one')
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('acme/one — branch: feat/two')
  })
})

describe('leading-path truncation (#1257)', () => {
  const longPath = '/home/dev/very/long/path/to/open-swarm-private'

  it('returns short paths untouched and leads with an ellipsis past the cap', () => {
    // Still exported and still correct on its own terms. #1900 stopped the badge
    // from calling it (a basename is more informative than the path's tail) but
    // nothing else in the system did.
    expect(truncatePathLeading('')).toBe('')
    expect(truncatePathLeading('/tmp/proj')).toBe('/tmp/proj')
    expect(truncatePathLeading('a'.repeat(32))).toBe('a'.repeat(32))
    expect(truncatePathLeading('a'.repeat(33))).toBe('...' + 'a'.repeat(32))
    expect(truncatePathLeading(longPath)).toBe('...' + longPath.slice(-32))
    expect(truncatePathLeading(longPath, 10)).toBe('...' + longPath.slice(-10))
  })
})

describe('#1900 the badge names the repo, not the local path', () => {
  const PATH = '/home/demo-user/open-swarm-private'
  const CREDENTIALED =
    'https://ci-bot:ghp_AAAABBBBCCCCDDDD@github.com/matthewhand/open-swarm-private'

  afterEach(() => {
    localStorage.removeItem(AGENT_EDITS_KEY)
  })

  it('renders .../<basename> for a plain directory with no repo at all', () => {
    expect(formatWorkspaceIdentity({ folder: '/srv/work' })).toBe('.../work')
    expect(formatWorkspaceIdentity({ folder: '/home/dev/very/long/path/to/app' })).toBe('.../app')
    // A trailing slash is the same directory, not a different one.
    expect(formatWorkspaceIdentity({ folder: '/srv/work/' })).toBe('.../work')
    // The filesystem root has no basename, and `.../` is the honest label for it.
    expect(formatWorkspaceIdentity({ folder: '/' })).toBe('.../')
    // A windows path is still a path with a basename.
    expect(formatWorkspaceIdentity({ folder: 'C:\\src\\app' })).toBe('.../app')
    expect(formatWorkspaceIdentity({})).toBe('')
  })

  it('names the repository from the folder own checkout', () => {
    expect(formatWorkspaceIdentity({ folder: PATH, gitRemote: CREDENTIALED })).toBe(
      'matthewhand/open-swarm-private',
    )
    // A stored slug is used as-is: it was derived from the raw URL at the write,
    // where the credential-bearing string was still parseable.
    expect(checkoutRepoLabel({ gitRepo: 'matthewhand/open-swarm-private' })).toBe(
      'matthewhand/open-swarm-private',
    )
    expect(formatWorkspaceIdentity({ gitRepo: 'acme/app' })).toBe('acme/app')
  })

  it('ranks the checkout remote first, then the folder, then a typed repo', () => {
    // The checkout's own remote says what the folder actually points at, so it
    // wins over everything else — including a repo the operator typed.
    expect(
      formatWorkspaceIdentity({
        folder: PATH,
        gitRemote: CREDENTIALED,
        githubRepo: 'typed/loses',
      }),
    ).toBe('matthewhand/open-swarm-private')
    // With no remote, the folder beats a typed repo. That ordering is #65's, not
    // #1900's: a bound Folder has always outranked a bound repo.
    expect(formatWorkspaceIdentity({ folder: PATH, githubRepo: 'acme/app' })).toBe(
      '.../open-swarm-private',
    )
    // With neither, the typed repo is all there is, and it beats nothing.
    expect(formatWorkspaceIdentity({ githubRepo: 'https://github.com/acme/app.git' })).toBe(
      'acme/app',
    )
  })

  it('shows the branch beside the identity', () => {
    expect(
      formatNavbarWorkspaceSubtitleDisplay({
        folder: PATH,
        gitRemote: CREDENTIALED,
        branch: 'fix/1900',
      }),
    ).toBe('matthewhand/open-swarm-private — branch: fix/1900')
    expect(formatNavbarWorkspaceSubtitleDisplay({ folder: '/srv/work', branch: 'main' })).toBe(
      '.../work — branch: main',
    )
    // A branch with no identity is not competing with anything for width, so it
    // is left whole.
    expect(formatNavbarWorkspaceSubtitleDisplay({ branch: 'main' })).toBe('branch: main')
  })

  it('defines detached HEAD as a short sha, never a branch called HEAD', () => {
    // `branch: HEAD` would claim a named ref that a detached checkout does not
    // have. The short sha is the one thing that identifies the commit.
    expect(
      formatNavbarWorkspaceSubtitleDisplay({
        folder: PATH,
        gitRemote: CREDENTIALED,
        detachedSha: 'a1b2c3d',
      }),
    ).toBe('matthewhand/open-swarm-private — detached @ a1b2c3d')
    // A branch beats any sha: a checkout on a branch is not detached, so a sha
    // beside it would be stale data presented as current.
    expect(
      formatNavbarWorkspaceSubtitleDisplay({
        folder: '/srv/work',
        branch: 'main',
        detachedSha: 'a1b2c3d',
      }),
    ).toBe('.../work — branch: main')
  })

  it('bounds BOTH segments, so truncation cannot fight the rest of the badge', () => {
    const display = formatNavbarWorkspaceSubtitleDisplay({
      folder: PATH,
      gitRemote: CREDENTIALED,
      branch: `feat/${'n'.repeat(200)}`,
    })
    expect(display.length).toBeLessThanOrEqual(BADGE_DISPLAY_MAX)
    // The identity survives whole and the overflow is marked on the branch half.
    // Cutting the other end would cost the operator the one fact that says which
    // repo and which line of work they are looking at.
    expect(display.startsWith('matthewhand/open-swarm-private — branch: feat/')).toBe(true)
    expect(display.endsWith('…')).toBe(true)

    // A single absurd segment still cannot exceed its own ceiling.
    const oneSegment = formatNavbarWorkspaceSubtitleDisplay({ folder: `/${'d'.repeat(400)}` })
    expect(oneSegment.length).toBeLessThanOrEqual(BADGE_IDENTITY_MAX)
    expect(oneSegment.startsWith('.../')).toBe(true)

    // A 100-char repo name is a real thing on a forge.
    const longRepo = formatNavbarWorkspaceSubtitleDisplay({
      gitRemote: `https://github.com/${'o'.repeat(60)}/${'r'.repeat(60)}`,
    })
    expect(longRepo.length).toBeLessThanOrEqual(BADGE_IDENTITY_MAX)

    // And a long branch with no identity is bounded too.
    const branchOnly = formatNavbarWorkspaceSubtitleDisplay({ branch: 'b'.repeat(200) })
    expect(branchOnly.length).toBeLessThanOrEqual(BADGE_BRANCH_MAX)
  })

  it('the two segment ceilings and the separator are what BADGE_DISPLAY_MAX is', () => {
    // Derived, not chosen. If the join ever changes, the arithmetic moves with it
    // rather than the guarantee silently ceasing to hold.
    expect(BADGE_DISPLAY_MAX).toBe(
      BADGE_IDENTITY_MAX + BADGE_BRANCH_MAX + ' — '.length,
    )
  })

  it('keeps the accessible name unambiguous: repo, branch, AND the full path', () => {
    saveAgentEdit('cli_agent', {
      folder: PATH,
      gitRemote: CREDENTIALED,
      gitBranch: 'fix/1900-badge-repo-branch',
    })
    const parts = navbarWorkspaceSubtitleParts('cli_agent')
    // The painted form is bounded, so this branch name (35 chars, past the
    // 30-char branch ceiling) is marked. Everything below is unbounded.
    expect(parts.display).toBe(
      'matthewhand/open-swarm-private — branch: fix/1900-badge-repo-b…',
    )
    // Two checkouts of the same repo sit at different paths on different
    // machines. `owner/repo` does not tell them apart and neither does a
    // truncated branch, so the one string with no width ceiling carries all
    // three facts.
    expect(parts.full).toBe(
      'matthewhand/open-swarm-private — branch: fix/1900-badge-repo-branch',
    )
    expect(parts.accessible).toBe(
      `matthewhand/open-swarm-private — branch: fix/1900-badge-repo-branch (${PATH})`,
    )
    expect(parts.accessible).toContain(PATH)
    expect(parts.accessible.length).toBeGreaterThan(parts.display.length)
    expect(parts.accessible).not.toContain('ghp_AAAA')
    expect(parts.accessible).not.toContain('ci-bot')
  })

  it('restores the full path in the accessible name even with no repo', () => {
    saveAgentEdit('cli_agent', { folder: PATH, gitBranch: 'main' })
    // `.../open-swarm-private` threw away everything above the last segment, and
    // the accessible name is the only place that fact survives — which is the
    // whole reason #1257 put the complete path in the name.
    const parts = navbarWorkspaceSubtitleParts('cli_agent')
    expect(parts.display).toBe('.../open-swarm-private — branch: main')
    expect(parts.accessible).toBe(`.../open-swarm-private — branch: main (${PATH})`)
  })

  it('an accessible name with no folder is just the identity and branch', () => {
    expect(
      formatNavbarWorkspaceAccessibleName({ gitRepo: 'acme/app', branch: 'main' }),
    ).toBe('acme/app — branch: main')
    expect(formatNavbarWorkspaceAccessibleName({})).toBe('')
  })

  it('persists the remote and the detached sha from a session select', () => {
    persistSessionWorkspace('cli_agent', {
      folder: PATH,
      gitRemote: CREDENTIALED,
      gitBranch: 'feat/x',
      detachedSha: '',
    })
    // What gets STORED is the sanitized remote plus the derived slug, so a
    // credential cannot be sitting in localStorage waiting for a future render
    // to leak it — and the slug does not have to be re-derived from a string
    // that is ambiguous once the scheme is gone.
    const edit = loadAgentEdit('cli_agent')
    expect(edit.gitRemote).toBe('github.com/matthewhand/open-swarm-private')
    expect(edit.gitRepo).toBe('matthewhand/open-swarm-private')
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe(
      'matthewhand/open-swarm-private — branch: feat/x',
    )
  })

  it('sanitizes at the storage boundary even for a direct saveAgentEdit caller', () => {
    // `persistSessionWorkspace` sanitizes, and so does the storage layer. The
    // second is the one that matters: it holds for a caller that never went near
    // the first.
    saveAgentEdit('cli_agent', {
      gitRemote: `https://ci-bot:${'x'.repeat(30)}@github.com/org/repo`,
    })
    expect(loadAgentEdit('cli_agent').gitRemote).toBe('github.com/org/repo')
  })

  it('never lets a credential reach the stored value or the label', () => {
    persistSessionWorkspace('cli_agent', { folder: PATH, gitRemote: CREDENTIALED })
    const stored = JSON.stringify(loadAgentEdit('cli_agent'))
    const label = navbarWorkspaceSubtitle('cli_agent')
    for (const value of [stored, label]) {
      expect(value).not.toContain('ghp_AAAA')
      expect(value).not.toContain('ci-bot')
    }
    // And the badge still says the useful thing.
    expect(label).toBe('matthewhand/open-swarm-private')
  })

  it('ignores a blank remote rather than blanking the identity', () => {
    persistSessionWorkspace('cli_agent', { folder: PATH, gitRemote: '   ' })
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('.../open-swarm-private')
    // A later select that reports no remote keeps the last known one, the same
    // way a blank folder does. A select has not disproved the previous select.
    persistSessionWorkspace('cli_agent', { gitRemote: '', gitBranch: 'main' })
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('.../open-swarm-private — branch: main')
  })

  it('a remote that resolves to nothing falls through rather than blanking', () => {
    // A broken remote is no reason to render LESS than the folder alone would.
    persistSessionWorkspace('cli_agent', { folder: PATH, gitRemote: 'not a repo' })
    expect(navbarWorkspaceSubtitle('cli_agent')).toBe('.../open-swarm-private')
  })

  it('an unbound agent yields three empty strings, never undefined', () => {
    // `title` and `aria-label` take these directly, and `undefined` renders as
    // the literal string "undefined".
    expect(navbarWorkspaceSubtitleParts('')).toEqual({ full: '', display: '', accessible: '' })
    expect(navbarWorkspaceSubtitleParts('never-bound')).toEqual({
      full: '',
      display: '',
      accessible: '',
    })
  })
})
