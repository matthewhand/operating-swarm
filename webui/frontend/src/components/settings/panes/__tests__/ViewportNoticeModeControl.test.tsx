/**
 * #1874 — the per-tier notice-mode selector in Settings → Aesthetics → Viewport.
 *
 * Choosing a mode IS the configuration that turns notifications on, so the
 * control is the whole opt-in surface. Three things are asserted beyond "the
 * selects exist", because each is a way this could be built wrong:
 *
 *  1. It is a THIRD ROW IN THE EXISTING TABLE, not a table of its own. The
 *     composer rows above already render against one `TIERS` array, and a
 *     second header row is how the columns silently drift.
 *  2. It ships OFF on every tier. The design table in the issue asked for
 *     desktop `popups`; the operator's brief was "not unless configured", so
 *     the default the operator sees before touching anything is quiet.
 *  3. The copy says what the setting is NOT. A reader who assumes Off means
 *     "this seat cannot notify me" would be wrong — it is a view switch over
 *     notices that are still recorded — and the pane is where they would form
 *     that belief.
 *
 * FAIL-BEFORE: no notice-mode row, no select, no persisted notification-mode
 * store, and nothing to round-trip.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../../DaisyUI'
import SettingsSheet from '../../../SettingsSheet'
import { VIEWPORT_TIERS } from '../../../../lib/responsivePrefs'
import {
  NOTIFICATION_MODES_STORAGE_KEY,
  loadNotificationModes,
  saveNotificationModes,
} from '../../../../lib/responsivePrefs'

function renderAesthetics() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ToastProvider>
        <SettingsSheet isOpen initialSection="aesthetics" onClose={() => {}} />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: [] }) }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('the notice-mode row in the viewport affordances table', () => {
  it('offers all three modes per tier', () => {
    renderAesthetics()
    for (const tier of VIEWPORT_TIERS) {
      const select = screen.getByTestId(`notification-mode-${tier}`) as HTMLSelectElement
      expect(Array.from(select.options).map((option) => option.value)).toEqual([
        'none',
        'inline',
        'popups',
      ])
    }
  })

  it('sits in the SAME table as the two composer rows', () => {
    renderAesthetics()
    const noticeCell = screen.getByTestId('notification-mode-desktop')
    const sendCell = screen.getByTestId('composer-send-button-desktop')
    const providerCell = screen.getByTestId('composer-provider-desktop')
    expect(noticeCell.closest('table')).toBe(sendCell.closest('table'))
    expect(noticeCell.closest('table')).toBe(providerCell.closest('table'))
    expect(noticeCell.closest('tr')).not.toBe(sendCell.closest('tr'))
    expect(noticeCell.closest('tr')).not.toBe(providerCell.closest('tr'))
  })

  it('the column headers are the tiers, in one order, for every row', () => {
    renderAesthetics()
    const headers = Array.from(
      screen.getByTestId('notification-mode-desktop').closest('table')!.querySelectorAll('th'),
    )
      .slice(1)
      .map((th) => (th.textContent ?? '').replace(/[^\w]/g, ''))
    expect(headers).toEqual([...VIEWPORT_TIERS])
  })

  it('names each select by tier, so it is usable without the header', () => {
    renderAesthetics()
    for (const tier of VIEWPORT_TIERS) {
      expect(
        screen.getByRole('combobox', { name: `Show transcript progress notices on ${tier}` }),
      ).toBeInTheDocument()
    }
  })

  it('ships Off on every tier — nothing appears until it is configured', () => {
    renderAesthetics()
    for (const tier of VIEWPORT_TIERS) {
      expect(screen.getByTestId(`notification-mode-${tier}`)).toHaveValue('none')
    }
    expect(loadNotificationModes()).toEqual({
      mobile: 'none',
      tablet: 'none',
      desktop: 'none',
    })
  })

  it('a choice persists per tier and leaves the others alone', () => {
    renderAesthetics()
    fireEvent.change(screen.getByTestId('notification-mode-desktop'), {
      target: { value: 'popups' },
    })
    const stored = JSON.parse(localStorage.getItem(NOTIFICATION_MODES_STORAGE_KEY) ?? '{}')
    expect(stored).toEqual({ mobile: 'none', tablet: 'none', desktop: 'popups' })
    expect(loadNotificationModes().desktop).toBe('popups')
    expect(screen.getByTestId('notification-mode-mobile')).toHaveValue('none')
  })

  it('survives a remount', () => {
    const first = renderAesthetics()
    fireEvent.change(screen.getByTestId('notification-mode-tablet'), {
      target: { value: 'inline' },
    })
    first.unmount()
    renderAesthetics()
    expect(screen.getByTestId('notification-mode-tablet')).toHaveValue('inline')
    expect(screen.getByTestId('notification-mode-desktop')).toHaveValue('none')
  })

  it('shows what is already stored when the pane opens', () => {
    saveNotificationModes({ mobile: 'inline', tablet: 'popups', desktop: 'none' })
    renderAesthetics()
    expect(screen.getByTestId('notification-mode-mobile')).toHaveValue('inline')
    expect(screen.getByTestId('notification-mode-tablet')).toHaveValue('popups')
    expect(screen.getByTestId('notification-mode-desktop')).toHaveValue('none')
  })

  it('the copy states that Off is a view switch, not a delivery or permission change', () => {
    // A reader who takes Off to mean "this seat cannot notify me" is wrong, and
    // the pane is exactly where they would form that belief.
    renderAesthetics()
    const copy = screen.getByTestId('notification-mode-copy').textContent ?? ''
    expect(copy).toMatch(/Off hides the notice from the transcript/i)
    expect(copy).toMatch(/still recorded/i)
    expect(copy).toMatch(/does not mean this seat cannot notify you/i)
    // …and the two branches that never follow the mode are named, so nobody
    // reads Off as "the transcript hides everything".
    expect(copy).toMatch(/carried summaries and rate-limit warnings always stay/i)
  })
})