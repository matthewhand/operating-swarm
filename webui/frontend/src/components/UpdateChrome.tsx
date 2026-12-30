import { useCallback, useEffect, useMemo, useState } from 'react'
import { Cloud } from 'lucide-react'
import {
  fetchLatestGithubRelease,
  releasePageUrl,
  type GithubReleaseHit,
} from '../lib/githubRelease'
import { SPA_HELLO_EVENT, getExpectedSpaVersion } from '../lib/spaHello'
import { getBakedSpaVersion } from '../lib/spaVersion'
import { resolveUpdateChrome, type UpdateChromeKind } from '../lib/spaUpdate'

// The `idle` answers below name the DESTINATION the old circled-i opened, not a
// control: since #1911 that control is `RailFeedbackItem`, and it is the one that
// holds the link. What cannot drift is the URL itself — `GITHUB_ISSUES_URL` is
// declared once in `lib/githubRelease.ts` and both sides import it, so these
// strings are a label for one URL rather than a second place it is written down.
// They are kept because `resolveUpdateChrome` still reports `idle` (it is the
// normal answer), and a lookup asked about that state should get a true one.
const ISSUES_LABEL = 'Operating Swarm issues'
const LOCAL_LABEL = 'Reload to update this tab'
const UPSTREAM_LABEL = 'Newer Operating Swarm release available'

const LOCAL_TOOLTIP =
  'This tab’s SPA is behind the connected backend. Reload to fetch the new UI.'
const LOCAL_AND_UPSTREAM_TOOLTIP =
  'This tab’s SPA is behind the connected backend. Reload to fetch the new UI. A newer GitHub release is also available.'
const UPSTREAM_TOOLTIP =
  'A newer Operating Swarm release is on GitHub. Opens that release page.'
const IDLE_TOOLTIP = 'Operating Swarm issues on GitHub'

export function updateChromeAriaLabel(kind: UpdateChromeKind): string {
  if (kind === 'local') return LOCAL_LABEL
  if (kind === 'upstream') return UPSTREAM_LABEL
  return ISSUES_LABEL
}

/** #547: the short on-screen form of the label. `idle` is not an alarm, so the
 *  glyph alone carries it; the other two say what they mean when the rail is
 *  wide enough. Revealed by a container query, hidden under the threshold. */
export function updateChromeVisibleLabel(kind: UpdateChromeKind): string | null {
  if (kind === 'local') return 'Reload'
  if (kind === 'upstream') return 'Update available'
  return null
}

export function updateChromeTooltip(
  kind: UpdateChromeKind,
  alsoUpstream: boolean,
): string {
  if (kind === 'local') {
    return alsoUpstream ? LOCAL_AND_UPSTREAM_TOOLTIP : LOCAL_TOOLTIP
  }
  if (kind === 'upstream') return UPSTREAM_TOOLTIP
  return IDLE_TOOLTIP
}

export default function UpdateChrome({
  reload = () => window.location.reload(),
  openUrl = (url: string) => {
    window.open(url, '_blank', 'noopener,noreferrer')
  },
}: {
  reload?: () => void
  openUrl?: (url: string) => void
}) {
  const bakedVersion = getBakedSpaVersion()
  const [backendVersion, setBackendVersion] = useState<string | null>(
    () => getExpectedSpaVersion(),
  )
  const [github, setGithub] = useState<GithubReleaseHit | null>(null)

  useEffect(() => {
    const onHello = (event: Event) => {
      const detail = (event as CustomEvent<string | null>).detail
      setBackendVersion(typeof detail === 'string' && detail.trim() ? detail : null)
    }
    window.addEventListener(SPA_HELLO_EVENT, onHello)
    return () => window.removeEventListener(SPA_HELLO_EVENT, onHello)
  }, [])

  useEffect(() => {
    let cancelled = false
    void fetchLatestGithubRelease().then((hit) => {
      if (!cancelled) setGithub(hit)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const resolved = useMemo(
    () =>
      resolveUpdateChrome({
        bakedVersion,
        backendVersion,
        githubLatest: github?.tag ?? null,
      }),
    [bakedVersion, backendVersion, github],
  )

  const onClick = useCallback(() => {
    if (resolved.kind === 'local') {
      reload()
      return
    }
    if (resolved.kind === 'upstream') {
      openUrl(github?.htmlUrl || releasePageUrl(github?.tag ?? ''))
    }
  }, [github, openUrl, reload, resolved.kind])

  // #1911: `idle` is not an update. It rendered here for years as a bare
  // circled-i whose only job was to open the issue tracker, which is not an
  // update affordance and had no business holding a slot sized and coloured for
  // an alarm. It was a permanent control in the rail's chrome wearing an alarm's
  // styling, at a 20x20 hit target that is under the 24px minimum and that the
  // avatar-only rail suppressed outright. The destination did not go anywhere:
  // `RailFeedbackItem` opens the same `GITHUB_ISSUES_URL`, in the same new tab
  // with the same isolation, as a named footer row present at every rail width.
  // What is left of this component is what it was always for: reporting that
  // THIS deployment's UI or release is behind.
  if (resolved.kind === 'idle') return null

  const label = updateChromeAriaLabel(resolved.kind)
  const tip = updateChromeTooltip(resolved.kind, resolved.alsoUpstream)
  const visibleLabel = updateChromeVisibleLabel(resolved.kind)
  const Icon = Cloud

  return (
    <button
      type="button"
      className={`os-rail-update-chrome os-rail-update-chrome--${resolved.kind} btn btn-ghost btn-xs btn-square h-5 w-5 min-h-0`}
      data-testid="rail-update-chrome"
      data-kind={resolved.kind}
      data-also-upstream={resolved.alsoUpstream ? 'true' : 'false'}
      aria-label={label}
      title={tip}
      onClick={onClick}
    >
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {visibleLabel ? (
        <span className="os-rail-update-chrome__label" aria-hidden="true">
          {visibleLabel}
        </span>
      ) : null}
    </button>
  )
}
