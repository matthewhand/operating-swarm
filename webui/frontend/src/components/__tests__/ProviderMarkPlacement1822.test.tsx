/**
 * #1822 — a provider mark is a PLACEMENT decision, and this pins where the
 * composer puts it.
 *
 * #1822's doctrine splits two things that look alike: a **provider** is a vendor
 * endpoint, an **agent** is a seat. Conflating them is the bug class the ticket
 * is about, and it fails in two opposite directions:
 *
 *   - a vendor brand on an agent face (pinned by
 *     `AgentAvatar.providerGlyphGate.test.tsx`, #1813);
 *   - a vendor brand on something inside the composer that is not the provider
 *     — a model row, a session row, the "use default" decision row, the chip's
 *     label slot, or a popup that has drifted out of the composer's own
 *     subtree. Each of those reads as "this is a vendor", which is the same
 *     conflation wearing the composer's clothes.
 *
 * So this file pins placement, by rendered structure only: that every mark the
 * composer paints stays inside the composer's subtree, that it lands in a slot
 * whose job is to be a mark, that a non-provider row never wears one, and that
 * no mark outlives the popup or the component.
 *
 * The positive control is not optional. "Every mark is inside the composer" is
 * satisfied just as happily when nothing paints a mark at all, so the tests also
 * count them and resolve one to a real catalogue vendor: the gate is satisfiable
 * only by marks that are actually there.
 *
 * No CSS is involved, so nothing here needs the Chromium renderer
 * (`npm run measure:ci`) or the pytest half — this is containment in the
 * rendered tree, which jsdom answers completely.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'

import ComposerPickerDialog from '../ComposerPickerDialog'
import NavbarRoutingPicker from '../NavbarRoutingPicker'
import type { ComposerProviderOption } from '../../lib/composerPicker'
import {
  VENDOR_CATALOG_QUERY_KEY,
  VendorCatalogProvider,
} from '../../lib/providerVendors'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
  { id: 'cli:grok', label: 'grok', kind: 'cli', defaultOptionId: 'grok' },
  { id: 'remote:herdr', label: 'Herdr', kind: 'remote', defaultOptionId: 'herdr' },
]

/**
 * `cli:grok` declares the alias `grok` on the `xai` catalogue row, so both
 * composer surfaces must resolve it to the same real vendor glyph. A neutral
 * fallback would satisfy a placement assertion and prove nothing about whether
 * the registries are wired at all, so the tests below name this key.
 */
const GROK_VENDOR_KEY = 'xai'

/**
 * Stands in for `.os-composer-row`. The point is not that a div exists — it is
 * that the control mounts the popup from its own JSX, so "the composer's marks
 * stay in the composer's subtree" is a claim about where the component put
 * something, not about the wrapper. Portalling the popup to `document.body`
 * (which is exactly what the real control's `absolute` positioning exists to
 * avoid) has to turn these tests red.
 */
function composerControl(): HTMLElement {
  return screen.getByTestId('composer-control')
}

/** Every provider mark currently in the document, wherever it landed. */
function marksInDocument(): Element[] {
  return Array.from(document.querySelectorAll('[data-provider-icon]'))
}

/**
 * Where each mark sits, named by the surface that owns it — read back inside a
 * failure message, so a red run says *which* surface grew a mark rather than
 * only how many there are.
 *
 * Location is resolved first and the slot second, deliberately. Classifying by
 * slot first would call a popup that had been portalled to `document.body` an
 * ordinary `picker-row(…)`, which is exactly the escape this file exists to
 * catch.
 */
function marksByOwner(): string[] {
  const control = composerControl()
  const slot = screen.queryByTestId('routing-pill-icon')
  const popup = screen.queryByTestId('composer-picker')
  return marksInDocument().map((mark) => {
    if (!control.contains(mark)) return 'document-body-outside-the-composer'
    if (slot?.contains(mark)) return 'closed-chip-icon-slot'
    if (popup?.contains(mark)) {
      const row = mark.closest('[data-testid="composer-picker-row"]')
      return `picker-row(${row?.getAttribute('data-row-kind') ?? 'no-row'})`
    }
    return 'composer-control-off-a-mark-slot'
  })
}

/** The composer, with the real catalogue mounted so the marks are real marks. */
function renderComposer(
  props: Partial<ComponentProps<typeof NavbarRoutingPicker>> = {},
) {
  const onChange = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  // Seeded, not fetched: `useVendorCatalog` reads a context the app root fills
  // from this query key, and the point is the resolved key, not the transport.
  client.setQueryData(VENDOR_CATALOG_QUERY_KEY, VENDOR_CATALOG_FIXTURE)
  const view = render(
    <QueryClientProvider client={client}>
      <VendorCatalogProvider>
        <div data-testid="composer-control">
          <NavbarRoutingPicker
            seatKind="cli"
            aria-label="CLI"
            agents={[{ id: 'grok', label: 'grok', kind: 'cli' as const }]}
            selectedAgent="grok"
            models={['grok-4.6']}
            selectedModel="grok-4.6"
            onChange={onChange}
            twoStage={{
              providers: PROVIDERS,
              getProviderOptions: () => [
                { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' as const },
                { id: 'run_4f2a9c', label: 'run_4f2a9c', tag: 'session' as const },
              ],
              providerOnly: true,
            }}
            {...props}
          />
        </div>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
  return { onChange, ...view }
}

describe('#1822: the closed chip wears one provider mark, in its own slot', () => {
  it('paints exactly one mark and it is the chip icon slot, not the label', () => {
    renderComposer()

    // The count is what makes the containment assertions mean something:
    // "every mark is in the composer" is vacuous at zero.
    expect(marksByOwner()).toEqual(['closed-chip-icon-slot'])

    expect(screen.getByTestId('routing-pill-icon')).toHaveAttribute('aria-hidden', 'true')
    // The chip's text slots carry the words; neither may hold a mark, or the
    // icon and the label stop being two representations of one provider.
    expect(screen.getByTestId('routing-pill-provider').querySelector('svg')).toBeNull()
    expect(screen.getByTestId('routing-pill-secondary')?.querySelector('svg') ?? null).toBeNull()
  })

  it('resolves that mark to the seat provider from the catalogue', () => {
    renderComposer()
    // Not `api` (the catalogue fallback) and not a seat-kind glyph: the chip
    // names the vendor the seat is bound to.
    expect(screen.getByTestId('routing-pill-icon').firstElementChild).toHaveAttribute(
      'data-provider-icon',
      GROK_VENDOR_KEY,
    )
  })
})

describe('#1822: opening the composer control places a mark per provider, nowhere else', () => {
  it('the model stage the chip opens at adds no marks at all', async () => {
    // Opening shows this seat's own provider's models, and a model is not a
    // provider: those rows must stay mark-free, so the only mark on screen is
    // the chip's own.
    renderComposer()
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    const popup = await screen.findByTestId('composer-picker')
    expect(popup).toHaveAttribute('data-stage', 'options')
    expect(marksByOwner()).toEqual(['closed-chip-icon-slot'])
    for (const row of within(popup).getAllByTestId('composer-picker-row')) {
      expect(row).not.toHaveAttribute('data-row-kind', 'provider')
      expect(row.querySelectorAll('[data-provider-icon]')).toHaveLength(0)
    }
  })

  it('provider selection adds exactly one mark per provider row and keeps the chip mark', async () => {
    renderComposer()
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    await screen.findByTestId('composer-picker')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    const popup = screen.getByTestId('composer-picker')
    expect(marksByOwner()).toEqual([
      'closed-chip-icon-slot',
      'picker-row(provider)',
      'picker-row(provider)',
      'picker-row(provider)',
    ])
    // One mark per row, never two: a duplicated brand on the same row is the
    // same claim painted twice, and the second one is decoration by accident.
    for (const row of within(popup).getAllByTestId('composer-picker-row')) {
      expect(row.querySelectorAll('[data-provider-icon]')).toHaveLength(1)
    }
  })

  it('resolves each row mark from the catalogue, so they are brand marks', async () => {
    renderComposer()
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    await screen.findByTestId('composer-picker')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    const popup = screen.getByTestId('composer-picker')
    const byRow = new Map(
      within(popup)
        .getAllByTestId('composer-picker-row')
        .map((row) => [
          row.getAttribute('data-row-id'),
          row.querySelector('[data-provider-icon]')?.getAttribute('data-provider-icon'),
        ]),
    )
    // A vendor reached through a catalogue alias, not a slug match and not a
    // hardcoded table.
    expect(byRow.get('cli:grok')).toBe(GROK_VENDOR_KEY)
    // The two rows that name no vendor land on the catalogue's *stated* fallback
    // rather than on a blank: the popup answers only from the catalogue, so it
    // has no harness table to reach for. That is the honest difference from the
    // closed chip, which asks `providerIconKey` and so can stamp a harness; it
    // is recorded, not papered over here.
    expect(byRow.get('api')).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
    expect(byRow.get('remote:herdr')).toBe(VENDOR_CATALOG_FIXTURE.icon_fallback)
  })
})

describe('#1822: a row that is not the provider never wears a vendor mark', () => {
  /**
   * The non-composer caller, still on #681's two-stage workflow: a provider row
   * plus that provider's models and sessions. The conflation this ticket is
   * about is most tempting exactly here — a model id is a string a vendor could
   * be pattern-matched out of, and `grok-4.6` genuinely does belong to the vendor
   * painted beside it. The row is still not the provider, so it must not claim
   * to be one.
   */
  function renderTwoStageDialog() {
    return render(
      <ComposerPickerDialog
        open
        providers={PROVIDERS}
        vendorCatalog={VENDOR_CATALOG_FIXTURE}
        getProviderOptions={(provider) =>
          provider.id === 'cli:grok'
            ? [
                { id: 'grok-4.6', label: 'grok-4.6', tag: 'model' as const },
                { id: 'grok-4.6-mini', label: 'grok-4.6-mini', tag: 'model' as const },
                { id: 'run_4f2a9c', label: 'run_4f2a9c', tag: 'session' as const },
              ]
            : []
        }
        onPick={() => {}}
        onClose={() => {}}
      />,
    )
  }

  it('a provider row leads with its mark; the default, model and session rows do not', () => {
    const { container } = renderTwoStageDialog()

    // Stage 1 — the provider rows, and only they, lead with a glyph.
    const providerRows = within(container).getAllByTestId('composer-picker-row')
    expect(providerRows.map((row) => row.getAttribute('data-row-kind'))).toEqual([
      'provider',
      'provider',
      'provider',
    ])
    for (const row of providerRows) {
      expect(row.querySelectorAll('[data-provider-icon]')).toHaveLength(1)
      // The lead element is checked as well as the marker: `data-provider-icon`
      // is the contract the registries promise to stamp, and a mark that skipped
      // it would be invisible to CSS and to this file. Leading with a real
      // `<svg>` is the observable half of "this row is the provider", and it
      // holds whether or not the mark remembered to sign itself.
      expect(row.firstElementChild?.tagName).toBe('svg')
    }

    // Stage 2 — the decision row, the models and the session. None of them is
    // the provider, so none may claim to be one.
    fireEvent.click(within(container).getByText('Grok CLI'))
    const optionRows = within(container).getAllByTestId('composer-picker-row')
    expect(optionRows.map((row) => row.getAttribute('data-row-kind'))).toEqual([
      'default',
      'option',
      'option',
      'option',
    ])
    for (const row of optionRows) {
      expect(row.querySelectorAll('[data-provider-icon]')).toHaveLength(0)
      expect(row.firstElementChild?.tagName).toBe('SPAN')
    }
  })

  it('never marks a session row — a resume is a different axis from a vendor', () => {
    const { container } = renderTwoStageDialog()
    fireEvent.click(within(container).getByText('Grok CLI'))

    const sessionRow = within(container)
      .getAllByTestId('composer-picker-row')
      .find((row) => row.textContent?.includes('run_4f2a9c'))
    expect(sessionRow).toBeTruthy()
    expect(sessionRow!.querySelector('[data-provider-icon]')).toBeNull()
    expect(sessionRow!.querySelector('svg')).toBeNull()
  })
})

describe('#1822: a mark does not outlive the control that painted it', () => {
  it('Escape takes the popup marks with it and leaves the chip face intact', async () => {
    renderComposer()
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    await screen.findByTestId('composer-picker')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    const popup = screen.getByTestId('composer-picker')
    expect(marksByOwner()).toHaveLength(1 + PROVIDERS.length)

    // From provider selection Escape backs out one stage; the next closes.
    fireEvent.keyDown(popup, { key: 'Escape' })
    fireEvent.keyDown(popup, { key: 'Escape' })
    await waitFor(() => {
      expect(screen.queryByTestId('composer-picker')).toBeNull()
    })
    expect(marksByOwner()).toEqual(['closed-chip-icon-slot'])
  })

  it('unmounting the control mid-pick takes every mark with it', async () => {
    const { unmount } = renderComposer()
    fireEvent.click(screen.getByTestId('routing-pill-agent'))
    await screen.findByTestId('composer-picker')
    fireEvent.keyDown(screen.getByTestId('composer-picker'), { key: 'Escape' })
    expect(marksByOwner()).toHaveLength(1 + PROVIDERS.length)

    unmount()
    // Nothing may be left on the document — an orphaned brand mark would outlive
    // the composer and read as page chrome.
    expect(marksInDocument()).toEqual([])
  })
})