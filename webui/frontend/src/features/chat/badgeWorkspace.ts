/**
 * The render-boundary guard for the badge's workspace label.
 *
 * `lib/agentWorkspace` builds these three strings, and it sanitizes while it
 * does: `persistSessionWorkspace` strips a remote's credentials at the write and
 * nothing downstream re-reads the raw URL. So on the happy path this function
 * has nothing to do.
 *
 * It exists for the other path. `ChatHeader` takes `workspaceSubtitle*` as
 * props, which means any caller can hand it a string — a proof page, a test, a
 * future integration, or a backend that starts passing the raw remote through.
 * A git remote routinely embeds an operator token
 * (`https://user:ghp_xxx@github.com/org/repo`), and the badge is a thing people
 * screenshot. Running the same sanitizer over whatever arrived turns "a caller
 * forgot" from a credential leak into a slightly-wrong label.
 *
 * The transformation is a pure string operation. It costs one scan per render
 * and spawns no subprocess — the badge is not allowed to become slow because of
 * a security check.
 */

import { repoSlugFromRemote, safeRemoteUrl } from '../../lib/gitRemote'

export interface BadgeWorkspaceLabelInput {
  /** Unbounded identity + branch. Feeds the tooltip. */
  full?: string | null
  /** Bounded. The only thing painted. */
  display?: string | null
  /** Repository + branch + folder. Feeds `aria-label`. */
  accessible?: string | null
}

export interface BadgeWorkspaceLabels {
  full: string
  display: string
  accessible: string
}

/**
 * A scheme-prefixed URL anywhere in the text: `https://…`, `ssh://…`.
 *
 * `git@host:path` has no scheme, which is why there is a second pattern — the
 * scp form is the most common way a git remote is written, so a sanitizer that
 * only understood URLs would miss the case it most needs to catch.
 */
const URLISH = /[a-z][a-z0-9+.-]*:\/\/[^\s)>\]]+/gi
const SCPISH = /[^\s/@]+@[^\s/:;]+:[^\s)>\]]+/g

/** One remote, reduced to something displayable. Never the input.
 *
 * A remote that does not resolve returns `''` rather than the original string:
 * at that point the decision has already been made that this value is unsafe to
 * pass through, and handing it back would be a sanitizer that declines to do its
 * job in exactly the case it exists for.
 */
function reduceRemote(remote: string): string {
  return repoSlugFromRemote(remote) || safeRemoteUrl(remote)
}

/**
 * Sanitize a label: the whole string when it IS a remote, plus any remote
 * embedded in a longer label.
 *
 * The substring case is the belt-and-braces one. A caller composing the string
 * by hand produces `work — branch: main (https://u:tok@github.com/org/repo)`,
 * which is not a URL and would sail past a whole-string check.
 */
function stripCredentials(text: string): string {
  if (!text) return ''
  const trimmed = text.trim()
  if (!trimmed) return ''
  // Whole string: this IS a remote, so reduce it properly.
  const whole = reduceRemote(trimmed)
  if (whole && whole !== trimmed) return whole
  // A scheme-less remote with no slash can reduce to itself without having been
  // touched, so fall through to the substring pass rather than assuming it is
  // safe: `git@github.com:org/repo` reduces, `branch: fix/x` does not.
  const embedded = trimmed.replace(URLISH, (m) => reduceRemote(m) || '').replace(SCPISH, (m) => reduceRemote(m) || '')
  return embedded === trimmed ? trimmed : embedded.trim()
}

/**
 * Sanitize all three forms. Never `undefined`, so callers can use the result
 * directly in `title` and `aria-label`.
 */
export function badgeWorkspaceLabels(input: BadgeWorkspaceLabelInput): BadgeWorkspaceLabels {
  return {
    full: stripCredentials(String(input.full ?? '')),
    display: stripCredentials(String(input.display ?? input.full ?? '')),
    accessible: stripCredentials(String(input.accessible ?? input.full ?? '')),
  }
}
