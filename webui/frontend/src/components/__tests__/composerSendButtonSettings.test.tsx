/**
 * Settings → Aesthetics exposes the composer's send-button tiers, in the SAME
 * table as the provider dropdown.
 *
 * A second `<tr>` in the existing `ViewportComposerAffordancesControl` table is
 * the entire settings UI, which is why these assert three things beyond
 * "the toggles exist": that they share the table (so the column headers cannot
 * drift), that each cell is named, and that a flip persists and reaches the
 * pref the dock reads.
 *
 * The defaults are asserted too, because they are the shipped product decision:
 * the row ships CHECKED on the touch tiers and UNCHECKED on desktop, where
 * Enter sends instead. Persistence is pinned in both directions — a desktop
 * flip ON and a mobile flip OFF — so neither "it stored the value" nor "the
 * store round-trips what was already there" can regress unnoticed.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../DaisyUI'
import SettingsSheet from '../SettingsSheet'
import { VIEWPORT_TIERS } from '../../lib/responsivePrefs'
import {
  COMPOSER_SEND_BUTTON_TIERS_KEY,
  DEFAULT_SEND_BUTTON_TIERS,
  loadSendButtonTiers,
} from '../../lib/composerAffordances'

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

describe('the send-button tier row in the composer affordances table', () => {
  it('renders one cell per viewport tier', () => {
    renderAesthetics()
    for (const tier of VIEWPORT_TIERS) {
      expect(screen.getByTestId(`composer-send-button-${tier}`)).toBeInTheDocument()
    }
  })

  it('sits in the SAME table as the provider row, not a table of its own', () => {
    renderAesthetics()
    // The whole point of a second `<tr>` rather than a second control: one
    // header row, so the tiers cannot drift between the two affordances.
    const sendCell = screen.getByTestId('composer-send-button-desktop')
    const providerCell = screen.getByTestId('composer-provider-desktop')
    expect(sendCell.closest('table')).toBe(providerCell.closest('table'))
    expect(sendCell.closest('tr')).not.toBe(providerCell.closest('tr'))
  })

  it('names each cell by tier, so the control is usable without the header', () => {
    renderAesthetics()
    for (const tier of VIEWPORT_TIERS) {
      expect(
        screen.getByRole('checkbox', { name: `Show the composer send button on ${tier}` }),
      ).toBeInTheDocument()
    }
  })

  it('ships unchecked on desktop and checked on the touch tiers', () => {
    // The product default the issue asked for: Enter sends on desktop, so the
    // button is chrome there; a phone keeps it because there is no hover and no
    // keyboard to fall back on. The row copy has to keep saying "Enter always
    // sends" next to this, or a reader hides the button and thinks they have
    // disabled sending.
    renderAesthetics()
    expect(screen.getByTestId('composer-send-button-mobile')).toBeChecked()
    expect(screen.getByTestId('composer-send-button-tablet')).toBeChecked()
    expect(screen.getByTestId('composer-send-button-desktop')).not.toBeChecked()
    expect(loadSendButtonTiers()).toEqual(DEFAULT_SEND_BUTTON_TIERS)
  })

  it('a flip persists per tier and leaves the others alone', () => {
    renderAesthetics()
    fireEvent.click(screen.getByTestId('composer-send-button-desktop'))
    const stored = JSON.parse(localStorage.getItem(COMPOSER_SEND_BUTTON_TIERS_KEY) ?? '{}')
    expect(stored.desktop).toBe(true)
    expect(stored.mobile).toBe(true)
    expect(stored.tablet).toBe(true)
    expect(loadSendButtonTiers().desktop).toBe(true)
  })

  it('a flip on mobile persists without disturbing the hidden desktop default', () => {
    renderAesthetics()
    fireEvent.click(screen.getByTestId('composer-send-button-mobile'))
    const stored = JSON.parse(localStorage.getItem(COMPOSER_SEND_BUTTON_TIERS_KEY) ?? '{}')
    expect(stored.mobile).toBe(false)
    expect(stored.desktop).toBe(false) // untouched default, not a rewritten true
    expect(loadSendButtonTiers()).toEqual({ mobile: false, tablet: true, desktop: false })
  })

  it('survives a remount', () => {
    const first = renderAesthetics()
    fireEvent.click(screen.getByTestId('composer-send-button-mobile'))
    first.unmount()
    renderAesthetics()
    expect(screen.getByTestId('composer-send-button-mobile')).not.toBeChecked()
    expect(screen.getByTestId('composer-send-button-tablet')).toBeChecked()
    expect(screen.getByTestId('composer-send-button-desktop')).not.toBeChecked()
  })

  it('the row label states that Enter still sends', () => {
    // The label is the only place the operator learns that hiding the button
    // does not disable sending.
    renderAesthetics()
    const row = screen.getByTestId('composer-send-button-desktop').closest('tr')!
    expect(row.textContent ?? '').toMatch(/Enter always sends/i)
  })
})
