/**
 * The session picker must be a VIEWPORT overlay, and the property that makes it
 * one is structural, not cosmetic.
 *
 * `.os-search-overlay` is `position: fixed; inset: 0` — but a fixed box is laid
 * out against its nearest *containing block*, which is any ancestor carrying a
 * transform, filter, backdrop-filter, perspective or `contain`. Both places
 * these palettes open are full of such ancestors: the navbar band is
 * `position: relative; z-index: 30` over a `backdrop-filter` (so a stacking
 * context AND a containing block — see the band rule in `index.css`), and the
 * rail sits in a container-query / drawer subtree. Rendered in place, `inset: 0`
 * resolved against that ancestor and the palette was centred inside the band
 * instead of the viewport — which is what an operator measured as `top=-276px`
 * on desktop and tablet.
 *
 * jsdom has no layout engine, so painted geometry cannot be asserted here. What
 * CAN be asserted, and is the necessary condition for viewport centring, is that
 * the overlay is a child of `document.body` rather than of the band: with no
 * transformed ancestor between them, `position: fixed` resolves against the
 * initial containing block. That is a real DOM relationship, not a substring.
 *
 * The viewport-bounded frame itself is CSS that already existed
 * (`.os-search-palette` capped off `--os-viewport-h`, `.os-search-palette__list`
 * the single scroll region). Those are read from the stylesheet with the repo's
 * existing CSS helper and are a stylesheet CONTRACT, not a measurement — a
 * browser re-measure is still owed.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { declaration, readCssSource } from '../lib/__tests__/helpers/cssRules'

import SessionPicker from './SessionPicker'
import CliSessionPicker from './CliSessionPicker'
import { osSessionListState } from '../lib/agentSessions'
import { cliSessionListState, type CliSessionList } from '../lib/cliSessions'

function agentSession(id: string, title: string) {
  return {
    id,
    agentId: 'codey',
    title,
    snippet: `${title} work`,
    status: 'running' as const,
    startedAt: 1000,
    updatedAt: 1000,
  }
}

function cliSession(id: string, title: string) {
  return { id, title, snippet: '', updated_at: '', source: 'provider' as const }
}

function cliList(
  sessions: ReturnType<typeof cliSession>[],
  over: Partial<CliSessionList> = {},
): CliSessionList {
  return {
    object: 'cli_session_list',
    agent_id: 'cli_agent',
    cli: 'grok',
    can_list: true,
    list_capability: 'works',
    sessions,
    recent: [],
    empty_reason: null,
    warning: null,
    activity_sot: 'provider',
    ...over,
  }
}

describe('session picker overlay — DOM semantics', () => {
  it('renders the OS-conversation palette outside the navbar band, on <body>', () => {
    const rows = [agentSession('c-1', 'First')]
    render(
      // The band is exactly the ancestor that broke it.
      <div className="os-chat-header" data-testid="the-band">
        <SessionPicker
          open
          agentName="Codey"
          sessions={rows}
          listState={osSessionListState({ rows })}
          onClose={() => undefined}
          onSelect={() => undefined}
        />
      </div>,
    )

    const overlay = screen.getByTestId('os-session-picker')
    // The claim IS the tree relationship: a `position: fixed` box resolves
    // against its nearest transformed ancestor, so `parentElement` decides
    // whether the palette can centre on the viewport at all.
    // eslint-disable-next-line testing-library/no-node-access -- the claim is the parent node
    expect(overlay.parentElement).toBe(document.body)
    expect(overlay).toHaveAttribute('data-portal', 'body')
    // Genuinely outside the band, so the band cannot be its containing block.
    // eslint-disable-next-line testing-library/no-node-access -- see above
    expect(screen.getByTestId('the-band').contains(overlay)).toBe(false)
  })

  it('renders the CLI palette outside the navbar band, on <body>', () => {
    const rows = [cliSession('sid-1', 'First')]
    render(
      <div className="os-chat-header" data-testid="the-band">
        <CliSessionPicker
          open
          agentName="cli_agent"
          cli="grok"
          sessions={rows}
          listState={cliSessionListState({ list: cliList(rows) })}
          onClose={() => undefined}
          onSelect={() => undefined}
          onStartNew={() => undefined}
        />
      </div>,
    )

    const overlay = screen.getByTestId('os-cli-session-picker')
    // eslint-disable-next-line testing-library/no-node-access -- the claim is the parent node
    expect(overlay.parentElement).toBe(document.body)
    expect(overlay).toHaveAttribute('data-portal', 'body')
    // eslint-disable-next-line testing-library/no-node-access -- see above
    expect(screen.getByTestId('the-band').contains(overlay)).toBe(false)
  })

  it('is a modal dialog that takes focus and closes on Escape', async () => {
    const onClose = vi.fn()
    const rows = [agentSession('c-1', 'First')]
    render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={rows}
        listState={osSessionListState({ rows })}
        onClose={onClose}
        onSelect={() => undefined}
      />,
    )

    const dialog = screen.getByRole('dialog', { name: 'Codey sessions' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    // Focus moves onto the filter, not left behind on the page.
    // eslint-disable-next-line testing-library/no-node-access -- focus landing is the claim
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')))

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('closes on a backdrop click and ignores a click inside the palette', () => {
    const onClose = vi.fn()
    const rows = [agentSession('c-1', 'First')]
    render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={rows}
        listState={osSessionListState({ rows })}
        onClose={onClose}
        onSelect={() => undefined}
      />,
    )
    const overlay = screen.getByTestId('os-session-picker')
    fireEvent.mouseDown(overlay)
    expect(onClose).toHaveBeenCalledTimes(1)
    onClose.mockClear()
    fireEvent.mouseDown(screen.getByRole('dialog', { name: 'Codey sessions' }))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('declares exactly one listbox, and its status row is never an option', () => {
    const rows = [agentSession('c-1', 'First'), agentSession('c-2', 'Second')]
    const { unmount } = render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={rows}
        listState={osSessionListState({ rows })}
        onClose={() => undefined}
        onSelect={() => undefined}
      />,
    )
    const listbox = screen.getByRole('listbox', { name: 'Codey sessions' })
    expect(within(listbox).queryAllByRole('option')).toHaveLength(2)
    // Nothing to report: no status row at all, so the list is unchanged.
    expect(within(listbox).queryAllByRole('status')).toHaveLength(0)
    unmount()

    // Empty: the status row REPLACES the options and is announced, never
    // offered to the arrow walk as though Enter would choose it.
    render(
      <SessionPicker
        open
        agentName="Codey"
        sessions={[]}
        listState={osSessionListState({ rows: [] })}
        onClose={() => undefined}
        onSelect={() => undefined}
      />,
    )
    const emptyList = screen.getByRole('listbox', { name: 'Codey sessions' })
    expect(within(emptyList).queryAllByRole('option')).toHaveLength(0)
    const status = screen.getByTestId('os-session-list-status')
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    // eslint-disable-next-line testing-library/no-node-access -- the status row
    // must live INSIDE the listbox, which no role query can state.
    expect(emptyList.contains(status)).toBe(true)
  })

  it('keeps a partial list pickable while naming why it is partial', () => {
    // `list_cli_sessions` fills `warning` — and still says "No sessions found" —
    // when the provider list command failed but swarm-recents still contributed
    // real rows. The rows are pickable; the reason is a `status`, not an option.
    const rows = [cliSession('sid-1', 'First'), cliSession('sid-2', 'Second')]
    render(
      <CliSessionPicker
        open
        agentName="cli_agent"
        cli="grok"
        sessions={rows}
        listState={cliSessionListState({ list: cliList(rows, { warning: 'grok: list exited 1' }) })}
        onClose={() => undefined}
        onSelect={() => undefined}
        onStartNew={() => undefined}
      />,
    )
    const listbox = screen.getByRole('listbox', { name: 'cli_agent sessions' })
    expect(within(listbox).queryAllByRole('option')).toHaveLength(2)
    const status = screen.getByTestId('os-cli-session-list-status')
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status).toHaveTextContent('grok: list exited 1')
    expect(within(listbox).queryAllByRole('status')).toHaveLength(1)
  })
})

describe('session picker overlay — viewport-bounded frame (stylesheet contract)', () => {
  const css = readCssSource()

  it('sizes the frame off the dynamic viewport height, not 100vh', () => {
    // `--os-viewport-h` is 100dvh (see the viewport-height unit test), so the
    // ceiling follows what is actually visible on a phone. A cap measured
    // against the large viewport is a cap the operator cannot scroll past, which
    // is how the palette's footer used to fall below the fold on a phone.
    // eslint-disable-next-line testing-library/no-node-access -- a stylesheet
    // contract, read with the repo's CSS helper; there is no DOM here.
    const height = declaration(css, '.os-search-palette', 'height')
    expect(height).toBeDefined()
    expect(height).toContain('var(--os-viewport-h)')
    expect(height).not.toContain('100vh')
  })

  it('makes the list the single scroll region inside a clipped frame', () => {
    expect(declaration(css, '.os-search-palette', 'overflow')).toBe('hidden')
    expect(declaration(css, '.os-search-palette', 'display')).toBe('flex')
    expect(declaration(css, '.os-search-palette__list', 'overflow-y')).toBe('auto')
    // `flex: 1 1 auto` plus `min-height: 0` is what lets a flex child shrink
    // below its content size; without the second, a long list pushes the footer
    // out of the clipped frame with no way to reach it.
    expect(declaration(css, '.os-search-palette__list', 'flex')).toBe('1 1 auto')
    expect(declaration(css, '.os-search-palette__list', 'min-height')).toBe('0')
  })

  it('keeps the overlay a viewport-sized flex box that centres its frame', () => {
    expect(declaration(css, '.os-search-overlay', 'position')).toBe('fixed')
    expect(declaration(css, '.os-search-overlay', 'inset')).toBe('0')
    expect(declaration(css, '.os-search-overlay', 'align-items')).toBe('center')
    expect(declaration(css, '.os-search-overlay', 'justify-content')).toBe('center')
  })
})