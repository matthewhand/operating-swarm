/**
 * REQ-166 / #589 — Agent workspace binding (Phase 0 chrome).
 *
 * Folder is the CLI working-directory field (persist is cheap and already
 * used by later cwd work). GitHub repo + Workspaces are designed here as
 * coming-soon chrome: persist locally if the operator types a value, but
 * do not start a session cwd, checkout, or worktree from these fields.
 */

import { loadAgentEdit, saveAgentEdit } from './agentEdits'
import { FOLDER_FORMAT_ERROR, isValidFolderPath } from './agentFolder'
import { BOUND_FOLDER_ELLIPSIS, TAIL_ELLIPSIS, repoSlugFromRemote, safeRemoteUrl } from './gitRemote'

export { FOLDER_FORMAT_ERROR, isValidFolderPath }

export type AgentWorkspaceKind = 'cli' | 'api' | 'remote' | 'blueprint'

export interface AgentWorkspaceFields {
  folder: string
  githubRepo: string
  workspacesEnabled: boolean
}

export const WORKSPACE_SECTION_TITLE = 'Where this agent works'

export const WORKSPACE_SECTION_LEAD =
  'Optional bind for this agent. Folder is the local working directory. GitHub repo checkout and worktrees are coming soon.'

export const FOLDER_LABEL = 'Folder'
export const FOLDER_OPTIONAL = '(optional)'
export const FOLDER_PLACEHOLDER = '/path/to/working/directory or ./project'
export const FOLDER_HELP =
  'Working directory for this CLI agent. Absolute path (/home/you/project) or relative (./project). No wildcards.'
export const FOLDER_EMPTY_STATE =
  'No folder set. This CLI agent starts in the default working directory.'
export const FOLDER_COMING_SOON_HELP =
  'Folder as a host working directory is for CLI agents. API and Remote will get a start instruction instead of owning the filesystem.'

export const GITHUB_REPO_LABEL = 'GitHub repo'
export const GITHUB_REPO_PLACEHOLDER = 'owner/repo or https://github.com/owner/repo'
export const GITHUB_REPO_HELP =
  'Bind a repository. Checkout will land in a per-agent scratch, or in the Folder above if set. Not applied yet.'
export const GITHUB_REPO_FORMAT_ERROR =
  'Use owner/repo or a GitHub URL (e.g. acme/app or https://github.com/acme/app)'
export const GITHUB_REPO_EMPTY_STATE = 'No repo bound. Checkout and worktrees stay off until a later phase.'

export const WORKSPACES_LABEL = 'Workspaces'
export const WORKSPACES_HELP =
  'When a GitHub repo is bound, each scale-out instance gets its own git worktree. Not applied yet.'
export const WORKSPACES_DISABLED_HINT = 'Bind a GitHub repo first. Worktrees are coming soon.'

export const COMING_SOON_LABEL = 'Coming soon'

export const API_REMOTE_WORKSPACE_LEAD =
  'Folder, GitHub repo, and worktrees are not available for this kind yet. API and Remote agents will receive a start instruction instead of owning the host filesystem.'

const OWNER_REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export function emptyWorkspaceFields(): AgentWorkspaceFields {
  return { folder: '', githubRepo: '', workspacesEnabled: false }
}

export function isValidGithubRepo(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  if (/[\0*?"<>|\s]/.test(trimmed)) return false
  if (OWNER_REPO.test(trimmed)) return true
  try {
    const url = new URL(trimmed)
    const host = url.hostname.toLowerCase()
    if (host !== 'github.com' && host !== 'www.github.com') return false
    const parts = url.pathname.replace(/\.git$/i, '').split('/').filter(Boolean)
    return parts.length >= 2 && OWNER_REPO.test(`${parts[0]}/${parts[1]}`)
  } catch {
    return false
  }
}

export function loadAgentWorkspace(agentId: string): AgentWorkspaceFields {
  if (!agentId) return emptyWorkspaceFields()
  const edit = loadAgentEdit(agentId)
  return {
    folder: (edit.folder || '').trim(),
    githubRepo: (edit.githubRepo || '').trim(),
    workspacesEnabled: edit.workspacesEnabled === true,
  }
}

export function saveAgentWorkspace(
  agentId: string,
  fields: Partial<AgentWorkspaceFields>,
): AgentWorkspaceFields {
  if (!agentId) return emptyWorkspaceFields()
  const current = loadAgentWorkspace(agentId)
  const next: AgentWorkspaceFields = {
    folder: (fields.folder !== undefined ? fields.folder : current.folder).trim(),
    githubRepo: (fields.githubRepo !== undefined ? fields.githubRepo : current.githubRepo).trim(),
    workspacesEnabled:
      fields.workspacesEnabled !== undefined ? fields.workspacesEnabled : current.workspacesEnabled,
  }
  if (next.githubRepo.trim() && !isValidGithubRepo(next.githubRepo)) {
    next.workspacesEnabled = false
  }
  if (!next.githubRepo.trim()) {
    next.workspacesEnabled = false
  }
  saveAgentEdit(agentId, {
    folder: next.folder,
    githubRepo: next.githubRepo,
    workspacesEnabled: next.workspacesEnabled,
  })
  return next
}

/** #1257: the rightmost path segment is what tells a filesystem location
 *  apart, so the navbar keeps the tail and leads with an ellipsis. */
export const NAVBAR_SUBTITLE_PATH_MAX = 32

/** #1257: leading-ellipsis truncation — `...` + the rightmost `maxLength`
 *  characters. Short paths are returned untouched. */
export function truncatePathLeading(
  path: string,
  maxLength: number = NAVBAR_SUBTITLE_PATH_MAX,
): string {
  const value = path ?? ''
  if (value.length <= maxLength) return value
  return `...${value.slice(-maxLength)}`
}

/** The ` — ` separator between the identity half and the branch half. One
 *  constant, so the arithmetic behind `BADGE_DISPLAY_MAX` cannot drift from
 *  what is actually joined. */
export const BADGE_LABEL_SEPARATOR = ' — '

/** #1900 — how many characters the identity half may occupy before it is cut.
 *  32 fits `matthewhand/open-swarm-private` — the repo this badge was filed
 *  against — in full, so the motivating case never truncates. */
export const BADGE_IDENTITY_MAX = 32

/** #1900 — the same ceiling for the branch half, so a long branch name cannot
 *  push the identity out of the row. */
export const BADGE_BRANCH_MAX = 30

/**
 * #1900 — the hard ceiling on the painted label.
 *
 * Derived from the two segment ceilings plus the separator, not chosen. That is
 * the point: the badge row cannot grow past a width the pill can hold at the
 * narrowest viewport. The CSS already clips this row, but a string that is
 * bounded in JS means truncation never has to fight the badge's other content —
 * there is nothing left for it to win. The full repo and the full path both
 * remain in `title` / `aria-label`.
 */
export const BADGE_DISPLAY_MAX =
  BADGE_IDENTITY_MAX + BADGE_BRANCH_MAX + BADGE_LABEL_SEPARATOR.length

/**
 * Cut the TAIL, not the head.
 *
 * A badge is scanned left to right, so a trailing cut reads as the row running
 * out of room — which is what happened. A head cut was worse than ugly: on
 * `owner/repo` it eats `owner/`, and on `branch: fix/a-very-long-name` it eats
 * the `branch: ` label, leaving a row the operator has to decode. What names a
 * repository is its repo half; what names a branch is its name. Both are at the
 * end.
 */
function boundSegment(value: string, max: number): string {
  if (value.length <= max) return value
  return `${value.slice(0, max - 1)}${TAIL_ELLIPSIS}`
}

/** #1900 — the branch half of the badge label.
 *
 * A detached HEAD is reported as a short sha, never as the literal `HEAD`: a
 * detached checkout has no branch, and printing `HEAD` would claim a named ref
 * that does not exist. The sha is the one thing that genuinely identifies that
 * commit.
 */
export function formatBranchSuffix(input: {
  branch?: string | null
  detachedSha?: string | null
}): string {
  const branch = String(input.branch ?? '').trim()
  if (branch) return `branch: ${branch}`
  const sha = String(input.detachedSha ?? '').trim()
  if (sha) return `detached @ ${sha}`
  return ''
}

/** #1900 — `.../<basename>` for a folder, whatever its depth.
 *
 * The basename is the only part of a path that tells one directory from another
 * (`/home/dev/api` vs `/home/dev/web`), so it is the part worth the width. A
 * trailing slash is the same directory, not a different one, and the filesystem
 * root has no basename — there the root itself is the honest label.
 */
export function folderIdentityLabel(folder: string): string {
  const path = String(folder ?? '').trim()
  if (!path) return ''
  if (path === '/') return `${BOUND_FOLDER_ELLIPSIS}/`
  const base = (path.split(/[\\/]/).filter(Boolean).pop() ?? '').trim()
  if (!base) return `${BOUND_FOLDER_ELLIPSIS}/`
  return `${BOUND_FOLDER_ELLIPSIS}/${base}`
}

export interface WorkspaceIdentityInput {
  folder?: string | null
  workspace?: string | null
  githubRepo?: string | null
  gitRemote?: string | null
  gitRepo?: string | null
  branch?: string | null
  detachedSha?: string | null
}

/** The operator-bound repo under either name it has been stored as. */
function boundRepo(input: WorkspaceIdentityInput): string {
  return String(input.workspace ?? input.githubRepo ?? '').trim()
}

/**
 * The repository this folder's OWN checkout points at, or `''`.
 *
 * Only ever the origin remote — read from git, never typed. It outranks the
 * folder because it answers the question the badge exists to answer:
 * `matthewhand/open-swarm-private` says where the work lives, and
 * `/home/demo-user/open-swarm-private` is noise.
 *
 * An operator-bound `githubRepo` is deliberately NOT consulted here. That field
 * is a declared intent for a checkout that has not happened yet; #1900 is about
 * what a folder that already exists points at. Ranking a typed repo above the
 * folder would also silently re-break the #65 contract, which established that
 * a bound Folder outranks a bound repo.
 */
export function checkoutRepoLabel(input: WorkspaceIdentityInput): string {
  return (
    repoSlugFromRemote(String(input.gitRepo ?? '').trim()) ||
    repoSlugFromRemote(input.gitRemote)
  )
}

/**
 * #1900 — the identity half of the badge label, bounded.
 *
 * A repository when one is known, else `.../<basename>`. Both branches are
 * already inside `BADGE_IDENTITY_MAX`, so the row never has to be clipped to
 * hold the label.
 */
export function formatWorkspaceIdentity(input: WorkspaceIdentityInput): string {
  const repo = checkoutRepoLabel(input)
  if (repo) return boundSegment(repo, BADGE_IDENTITY_MAX)
  const folder = String(input.folder ?? '').trim()
  if (folder) return boundSegment(folderIdentityLabel(folder), BADGE_IDENTITY_MAX)
  // No folder either — a bare bound repo is all there is, and it still beats
  // rendering nothing. #65 already ranked it above the folder when there is one.
  return boundSegment(repoSlugFromRemote(boundRepo(input)), BADGE_IDENTITY_MAX)
}

/** The UNBOUNDED identity — the full repo, or the full folder. Tooltip and the
 *  accessible name need the whole thing; the row does not. */
export function formatWorkspaceIdentityFull(input: WorkspaceIdentityInput): string {
  const folder = String(input.folder ?? '').trim()
  return (
    checkoutRepoLabel(input) ||
    (folder ? folder : repoSlugFromRemote(boundRepo(input)))
  )
}

/** Navbar subtitle: the identity plus the branch. Empty when nothing is bound. */
export function formatNavbarWorkspaceSubtitle(input: WorkspaceIdentityInput): string {
  const identity = formatWorkspaceIdentityFull(input)
  const branch = formatBranchSuffix(input)
  if (identity && branch) return `${identity}${BADGE_LABEL_SEPARATOR}${branch}`
  if (identity) return identity
  return branch
}

/**
 * #1900: the painted form — the ONLY string the badge paints.
 *
 * Both halves are bounded, including when one of them is absent, so the row can
 * never outgrow the pill at the narrowest viewport. The bare-branch case gets no
 * exemption: a 200-character ref name exists (generated migration branches, long
 * `release/…` tags), and an unbounded string there would be clipped by CSS with
 * no ellipsis — exactly the "truncation fights the badge" failure the ceiling
 * exists to prevent.
 */
export function formatNavbarWorkspaceSubtitleDisplay(
  input: WorkspaceIdentityInput,
): string {
  const identity = formatWorkspaceIdentity(input)
  const branch = formatBranchSuffix(input)
  const shownBranch = boundSegment(branch, BADGE_BRANCH_MAX)
  if (identity && shownBranch) return `${identity}${BADGE_LABEL_SEPARATOR}${shownBranch}`
  return identity || shownBranch
}

/**
 * #1900: the accessible name — the one badge string with no width ceiling, so it
 * carries all three facts: repository, branch, AND the folder.
 *
 * Two checkouts of the same repository sit at different paths on different
 * machines, and `.../basename` has thrown away everything above the last segment;
 * a name that stopped at `owner/repo` would not tell them apart. The badge's
 * whole claim is that it identifies where the work lives, so the one surface
 * where length is free is where that claim gets to be complete.
 */
export function formatNavbarWorkspaceAccessibleName(input: WorkspaceIdentityInput): string {
  const identity = formatWorkspaceIdentity(input)
  const branch = formatBranchSuffix(input)
  const head =
    identity && branch ? `${identity}${BADGE_LABEL_SEPARATOR}${branch}` : identity || branch
  if (!head) return ''
  const folder = String(input.folder ?? '').trim()
  return folder ? `${head} (${folder})` : head
}

interface WorkspaceSubtitleParts {
  /** Unbounded identity + branch. Feeds the tooltip. */
  full: string
  /** Bounded. The only thing painted. */
  display: string
  /** Repository + branch + folder: enough to place the seat unambiguously. */
  accessible: string
}

/**
 * One read of the agent edit yields all three label forms, so the painted
 * string, the tooltip and the accessible name can never disagree about which
 * repository this seat is on.
 */
export function navbarWorkspaceSubtitleParts(agentId: string): WorkspaceSubtitleParts {
  if (!agentId) return { full: '', display: '', accessible: '' }
  const ws = loadAgentWorkspace(agentId)
  const edit = loadAgentEdit(agentId)
  const input = {
    folder: ws.folder,
    workspace: ws.githubRepo,
    gitRemote: edit.gitRemote,
    gitRepo: edit.gitRepo,
    branch: edit.gitBranch,
    detachedSha: edit.gitDetachedSha,
  }
  return {
    full: formatNavbarWorkspaceSubtitle(input),
    display: formatNavbarWorkspaceSubtitleDisplay(input),
    accessible: formatNavbarWorkspaceAccessibleName(input),
  }
}

/**
 * The legacy single-string accessor.
 *
 * It returns the DISPLAY form, because every caller that used it wanted the
 * badge's own label rather than an unbounded tooltip string, and the old
 * behaviour was the bounded path. `navbarWorkspaceSubtitleParts` is the seam for
 * anything that needs the unbounded or accessible forms.
 */
export function navbarWorkspaceSubtitle(agentId: string): string {
  return navbarWorkspaceSubtitleParts(agentId).display
}

/**
 * Persist cwd / branch / remote from a CLI session select so the navbar can
 * update.
 *
 * The remote is sanitized HERE, at the write, not at the render. A credential
 * therefore cannot be sitting in localStorage waiting for a future render to
 * leak it — and a blank remote keeps the previous value rather than blanking
 * the badge, because a select that reports no remote has not disproved the last
 * one.
 */
export function persistSessionWorkspace(
  agentId: string,
  opts: {
    folder?: string | null
    gitBranch?: string | null
    gitRemote?: string | null
    detachedSha?: string | null
  },
): void {
  if (!agentId) return
  const folder = (opts.folder || '').trim()
  const gitBranch = (opts.gitBranch || '').trim()
  const gitRemote = safeRemoteUrl(opts.gitRemote)
  // The slug is derived from the RAW url, before sanitizing, because the
  // sanitized `github.com/org/repo` is ambiguous once the host is stripped
  // again — it could be a host-qualified remote or an owner literally named
  // `github.com`. Deriving here keeps one parse of the credential-bearing
  // string, at the boundary, rather than two.
  const gitRepo = repoSlugFromRemote(opts.gitRemote)
  const detachedSha = (opts.detachedSha || '').trim()
  if (!folder && !gitBranch && !gitRemote && !detachedSha) return
  saveAgentEdit(agentId, {
    ...(folder ? { folder } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    ...(gitRemote ? { gitRemote } : {}),
    ...(gitRepo ? { gitRepo } : {}),
    ...(detachedSha ? { gitDetachedSha: detachedSha } : {}),
  })
}
