import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import UpdateChrome, { updateChromeVisibleLabel } from '../UpdateChrome'
import { publishExpectedSpaVersion, resetExpectedSpaVersion } from '../../lib/spaHello'
import { setBakedSpaVersionForTests } from '../../lib/spaVersion'
import { resetGithubReleaseCache } from '../../lib/githubRelease'

function stubGithub(tag: string | null) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('api.github.com') && tag) {
        return {
          ok: true,
          json: async () => ({
            tag_name: tag,
            html_url: `https://github.com/matthewhand/open-swarm/releases/tag/${tag}`,
          }),
        } as Response
      }
      return { ok: false, status: 503, json: async () => ({}) } as Response
    }),
  )
}

describe('UpdateChrome (REQ-78)', () => {
  beforeEach(() => {
    resetExpectedSpaVersion()
    resetGithubReleaseCache()
    setBakedSpaVersionForTests('0.5.4')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    resetExpectedSpaVersion()
    resetGithubReleaseCache()
    setBakedSpaVersionForTests(null)
  })

  // #1911 SUPERSEDES this one. It used to read "match → ⓘ and click opens
  // Issues". That was pinning the idle GLYPH, and the glyph was the bug: a
  // permanent rail control, sized and coloured as an update alarm, existing only
  // to open the issue tracker — at a 20x20 hit target under the 24px minimum,
  // and suppressed outright in the avatar-only rail. The requirement has changed
  // from "an idle affordance that opens Issues" to "no idle affordance here at
  // all, because the issue tracker is a named footer row"
  // (`RailFeedbackItem1911.test.tsx` owns the destination and its proof). What
  // this test now holds is the stronger statement: when there is nothing to
  // report, this component renders nothing — no glyph, no cloud, no slot.
  it('match → renders nothing at all (idle is not an update)', async () => {
    stubGithub('0.5.4')
    const openUrl = vi.fn()
    const { container } = render(<UpdateChrome openUrl={openUrl} />)
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled()
    })
    expect(screen.queryByTestId('rail-update-chrome')).not.toBeInTheDocument()
    expect(container).toBeEmptyDOMElement()
    // Nothing to click, so nothing can open the tracker from here any more.
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('SPA mismatch only → amber cloud and reload', async () => {
    stubGithub(null)
    const reload = vi.fn()
    const openUrl = vi.fn()
    render(<UpdateChrome reload={reload} openUrl={openUrl} />)
    act(() => {
      publishExpectedSpaVersion('0.5.5')
    })
    const btn = await screen.findByLabelText('Reload to update this tab')
    expect(btn).toHaveAttribute('data-kind', 'local')
    expect(btn).toHaveClass('os-rail-update-chrome--local')
    fireEvent.click(btn)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(openUrl).not.toHaveBeenCalled()
  })

  it('GitHub newer only → sky cloud and release link', async () => {
    stubGithub('v0.5.6')
    const reload = vi.fn()
    const openUrl = vi.fn()
    render(<UpdateChrome reload={reload} openUrl={openUrl} />)
    act(() => {
      publishExpectedSpaVersion('0.5.4')
    })
    const btn = await screen.findByLabelText('Newer Operating Swarm release available')
    expect(btn).toHaveAttribute('data-kind', 'upstream')
    expect(btn).toHaveClass('os-rail-update-chrome--upstream')
    fireEvent.click(btn)
    expect(reload).not.toHaveBeenCalled()
    expect(openUrl).toHaveBeenCalledWith(
      'https://github.com/matthewhand/open-swarm/releases/tag/v0.5.6',
    )
  })

  it('API fail → nothing renders (no upstream, no idle glyph either)', async () => {
    stubGithub(null)
    const { container } = render(<UpdateChrome />)
    act(() => {
      publishExpectedSpaVersion('0.5.4')
    })
    // An unreachable GitHub must not fall back to rendering SOMETHING. Before
    // #1911 the fallback was the idle circled-i, so "no upstream signal" was
    // indistinguishable from "there is a link here"; now an unreachable API and
    // a current tab are the same answer, which is the point.
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled()
    })
    await waitFor(() => {
      expect(container).toBeEmptyDOMElement()
    })
    expect(screen.queryByTestId('rail-update-chrome')).not.toBeInTheDocument()
  })

  it('#547: the on-screen label is words for reload/update and nothing for idle', () => {
    expect(updateChromeVisibleLabel('idle')).toBeNull()
    expect(updateChromeVisibleLabel('local')).toBe('Reload')
    expect(updateChromeVisibleLabel('upstream')).toBe('Update available')
  })

  it('#547: renders the text label alongside the icon when the state has one', async () => {
    stubGithub('v0.5.6')
    render(<UpdateChrome />)
    act(() => {
      publishExpectedSpaVersion('0.5.4')
    })
    const btn = await screen.findByLabelText('Newer Operating Swarm release available')
    const label = btn.querySelector('.os-rail-update-chrome__label')
    expect(label).not.toBeNull()
    expect(label).toHaveTextContent('Update available')
    // The words are decorative — the aria-label carries the meaning.
    expect(label).toHaveAttribute('aria-hidden', 'true')
  })

  // #1911 SUPERSEDES this one. It read "idle stays icon-only so the ⓘ never
  // shouts" — a guard against an idle glyph growing a text label. The idle glyph
  // is gone, so there is nothing to keep quiet; the "no label when idle"
  // contract survives one level up in `updateChromeVisibleLabel` (still `null`
  // for idle, asserted above), which is where a caller would look for it.
  it('#1911: idle paints no glyph and no label', async () => {
    stubGithub('0.5.4')
    const { container } = render(<UpdateChrome />)
    await waitFor(() => {
      expect(fetch).toHaveBeenCalled()
    })
    expect(container.querySelector('.os-rail-update-chrome__label')).toBeNull()
    expect(container.querySelector('svg')).toBeNull()
  })

  it('both → local priority, tooltip mentions upstream, one icon only', async () => {
    stubGithub('v0.5.6')
    const reload = vi.fn()
    render(<UpdateChrome reload={reload} />)
    act(() => {
      publishExpectedSpaVersion('0.5.5')
    })
    const btn = await screen.findByLabelText('Reload to update this tab')
    expect(btn).toHaveAttribute('data-kind', 'local')
    expect(btn).toHaveAttribute('data-also-upstream', 'true')
    expect(btn.getAttribute('title') || '').toMatch(/GitHub release/i)
    expect(btn.querySelectorAll('svg')).toHaveLength(1)
    fireEvent.click(btn)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
