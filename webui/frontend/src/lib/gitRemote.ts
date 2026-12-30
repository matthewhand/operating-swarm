/**
 * Turning a git remote into the string a human recognises.
 *
 * `/home/demo-user/open-swarm-private` is noise; `matthewhand/open-swarm-private`
 * is the answer to "which repo is this". Getting from one to the other means
 * parsing the remote, and a remote URL is the most credential-bearing string in
 * this system — `https://user:ghp_xxx@github.com/org/repo` is a normal working
 * configuration, not a mistake.
 *
 * So the two functions here are the choke point, and both are pure: nothing is
 * rendered, stored or logged except what comes out of them.
 *   `safeRemoteUrl`     — `host/path`, userinfo and query gone. The only form
 *                         of a remote that gets persisted.
 *   `repoSlugFromRemote` — `owner/repo`, host dropped on github only.
 *
 * Both parse rather than pattern-match the original string, because the
 * credential can hide in three different places (userinfo, scp user, query) and
 * a single regex over "everything but the path" misses one of them.
 */

/** The three-dot ellipsis that marks a continued path. `.../app`, per the issue. */
export const BOUND_FOLDER_ELLIPSIS = '...'

/** The single-character ellipsis that marks a cut string. `…`. */
export const TAIL_ELLIPSIS = '\u2026'

/**
 * Ceiling on a repo slug.
 *
 * GitHub allows a 100-char repo name, so a slug can legitimately exceed what a
 * badge row can hold. Trimming the TAIL rather than the head keeps `owner/`,
 * which is the half that tells two similarly-named repos apart. The untruncated
 * value still reaches the tooltip and the accessible name.
 */
export const MAX_REPO_SLUG = 48

/**
 * Hosts whose name adds nothing to `owner/repo`.
 *
 * Only github is in this set, and the reason is that `owner/repo` is already
 * unambiguous there while github is overwhelmingly the dominant forge. Every
 * other host is KEPT: `gitlab.com/org/repo` and `github.com/org/repo` are
 * different repositories and must not render identically in a badge.
 */
const BARE_HOSTS = new Set(['github.com', 'www.github.com'])

/** A first segment shaped like a hostname. A github owner or user name can
 *  never contain a dot, so this separates a sanitized `host/owner/repo` from an
 *  operator-typed `owner/repo`. */
const HOSTLIKE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/

/** A `.git` suffix names the same repository; nobody types it. */
const GIT_SUFFIX = /\.git$/i

interface RemoteParts {
  /** Lowercased host, `''` when the input has none. */
  host: string
  /** Path with no leading or trailing slash. */
  path: string
}

/**
 * Split a remote into `(host, path)` with the credential discarded.
 *
 * `new URL(...).hostname` is what strips userinfo and port, so it is the field
 * read here and never `netloc`. The scheme-less branches exist because
 * `git@host:path` has no scheme at all — `URL` reads the entire string as a
 * path, credential and all, so the userinfo has to be cut by hand.
 */
export function parseRemote(remote: string | null | undefined): RemoteParts {
  const raw = String(remote ?? '').trim()
  if (!raw) return { host: '', path: '' }

  if (raw.includes('://')) {
    // An empty scheme (`://…`) is not a remote; parsing it would return a bare
    // colon as though it named something.
    if (raw.startsWith(':')) return { host: '', path: '' }
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      return { host: '', path: '' }
    }
    return {
      host: url.hostname.toLowerCase(),
      path: url.pathname.replace(/^\/+|\/+$/g, ''),
    }
  }

  // No scheme. A query or fragment is still a query or fragment — scp remotes
  // are allowed to carry one, and `?private_token=…` there is a real leak.
  const body = raw.split(/[?#]/, 1)[0]
  if (!body || /\s/.test(body)) return { host: '', path: '' }

  if (body.includes('@')) {
    // Everything before the LAST `@` is userinfo, whatever shape it takes —
    // `git@host:path` and `user:pass@host:path` both end up here. Cutting at
    // the last `@` rather than the first is what makes the token-bearing form
    // collapse: the credential is discarded, never merely hidden behind a path.
    const afterUser = body.slice(body.lastIndexOf('@') + 1)
    const colon = afterUser.indexOf(':')
    if (colon < 0) return { host: '', path: '' }
    return {
      host: afterUser.slice(0, colon).toLowerCase(),
      path: afterUser.slice(colon + 1).replace(/^\/+|\/+$/g, ''),
    }
  }

  const colon = body.indexOf(':')
  if (colon > 0) {
    const host = body.slice(0, colon).toLowerCase()
    const path = body.slice(colon + 1).replace(/^\/+|\/+$/g, '')
    if (!host || !path) return { host: '', path: '' }
    return { host, path }
  }

  // No scheme and no scp colon: either an operator-typed `owner/repo`, or a
  // SANITIZED remote from `safeRemoteUrl` (`host/owner/repo`) that lost its
  // scheme. The first segment tells them apart: a github org or user name is
  // `[A-Za-z0-9-]` only and can never contain a dot, so a dot there is a host.
  // Without this rule the sanitized form re-parses as owner=`github.com` and the
  // badge would name `github.com/org` for the repo it had just correctly
  // reduced to `org/repo`.
  if (body.startsWith(':')) return { host: '', path: '' }
  const bare = body.replace(/^\/+|\/+$/g, '')
  const slash = bare.indexOf('/')
  if (slash > 0 && HOSTLIKE.test(bare.slice(0, slash))) {
    return { host: bare.slice(0, slash).toLowerCase(), path: bare.slice(slash + 1) }
  }
  return { host: '', path: bare }
}

/**
 * `host/path` for a remote, with userinfo, port, query and fragment gone.
 *
 * This is the only form of a remote the app persists. A credential-bearing URL
 * reaching this function comes back as `github.com/org/repo` — never as
 * `ci-bot:ghp_xxx@…` — so nothing downstream can leak it by forgetting to strip.
 */
export function safeRemoteUrl(remote: string | null | undefined): string {
  const { host, path } = parseRemote(remote)
  if (host && path) return `${host}/${path}`
  return host || path
}

/**
 * `owner/repo` for a github remote, `host/owner/repo` everywhere else.
 *
 * Takes the first two path segments and drops a trailing `.git`, so pasting a
 * browser URL (`.../org/repo/tree/main`) still yields the repository. An
 * operator-typed `owner/repo` has no host and passes straight through.
 */
export function repoSlugFromRemote(remote: string | null | undefined): string {
  const { host, path } = parseRemote(remote)
  if (!path) return ''
  const segments = path.split('/').filter(Boolean)
  if (!segments.length) return ''

  const keepHost = Boolean(host) && !BARE_HOSTS.has(host as string)
  const tail = MAX_REPO_SLUG

  if (segments.length === 1) {
    // `https://github.com/repo.git` — a bare name still names a repository.
    const name = segments[0].replace(GIT_SUFFIX, '')
    if (!name) return ''
    return keepHost ? `${host}/${name}` : name
  }

  const owner = segments[0]
  const name = segments[1].replace(GIT_SUFFIX, '')
  if (!owner || !name) return ''
  const slug = `${owner}/${name}`
  const bounded = slug.length > tail ? `${slug.slice(0, tail - 1)}…` : slug
  return keepHost ? `${host}/${bounded}` : bounded
}
