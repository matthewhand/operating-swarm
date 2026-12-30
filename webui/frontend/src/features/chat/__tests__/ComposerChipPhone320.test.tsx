/**
 * Narrow-phone contract for the composer chip row.
 *
 * On a 320px phone the orchestration chip used to squash into a grey sliver
 * (a leftover bar and a dot under the Message placeholder). jsdom cannot
 * measure that sliver, so this file pins the contract that prevents it: the
 * chip never shrinks thinner than its icon face, the empty textarea does not
 * paint a scrollbar, and the chip's accessible name still carries the model.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ComponentProps } from 'react'
import NavbarRoutingPicker from '../../../components/NavbarRoutingPicker'
import type { ComposerProviderOption } from '../../../lib/composerPicker'
import { declaration, readCssSource } from '../../../lib/__tests__/helpers/cssRules'
import { viewportTierFromWidth } from '../../../lib/responsivePrefs'

const PHONE_WIDTHS = [320, 360] as const
const originalWidth = window.innerWidth

function setViewportWidth(width: number) {
  act(() => {
    Object.defineProperty(window, 'innerWidth', {
      value: width,
      configurable: true,
      writable: true,
    })
    document.documentElement.setAttribute('data-viewport', viewportTierFromWidth(width))
    window.dispatchEvent(new Event('resize'))
  })
}

afterEach(() => {
  setViewportWidth(originalWidth)
  document.documentElement.removeAttribute('data-viewport')
})

const PROVIDERS: ComposerProviderOption[] = [
  { id: 'api', label: 'API gateway', kind: 'api', defaultOptionId: 'orchestration' },
]

function renderApiChip(props: Partial<ComponentProps<typeof NavbarRoutingPicker>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <div className="os-composer">
        <NavbarRoutingPicker
          seatKind="api"
          aria-label="API"
          agents={[{ id: 'support', label: 'support', kind: 'api' as const }]}
          selectedAgent="support"
          models={['orchestration']}
          selectedModel="orchestration"
          onChange={vi.fn()}
          twoStage={{
            providers: PROVIDERS,
            getProviderOptions: () => [
              { id: 'orchestration', label: 'orchestration', tag: 'model' as const },
            ],
          }}
          {...props}
        />
      </div>
    </QueryClientProvider>,
  )
}

describe('composer orchestration chip at 320 and 360', () => {
  it.each(PHONE_WIDTHS)('keeps orchestration on the accessible name at %ipx', (width) => {
    setViewportWidth(width)
    renderApiChip()
    const pill = screen.getByTestId('routing-pill-agent')
    const density = pill.getAttribute('data-chip-density')
    expect(density === 'model' || density === 'icon').toBe(true)
    expect(pill.getAttribute('aria-label') ?? '').toMatch(/orchestration/i)
    expect(pill.getAttribute('title') ?? '').toMatch(/orchestration/i)
  })
})

describe('composer chip stylesheet', () => {
  const css = readCssSource()

  it('never lets the composer chip shrink thinner than its icon face', () => {
    expect(declaration(css, '.os-composer .os-routing-pill', 'min-width')).toBe('1.85rem')
  })

  it('does not size-contain the composer to hide the bound model', () => {
    expect(declaration(css, '.os-composer', 'container-type')).toBeUndefined()
  })

  it('hides the empty-textarea scrollbar that painted as a bar and a dot', () => {
    expect(declaration(css, '.os-composer__input', 'overflow-y')).toBe('hidden')
    expect(declaration(css, '.os-composer__input', 'scrollbar-width')).toBe('none')
  })

  it('keeps the empty-field placeholder on one ellipsized line', () => {
    // At 320, "Message OS Bot" wraps and overflow-y:hidden clips the second
    // line. The placeholder-shown state must stay one truncated line.
    expect(declaration(css, '.os-composer__input:placeholder-shown', 'white-space')).toBe(
      'nowrap',
    )
    expect(declaration(css, '.os-composer__input:placeholder-shown', 'overflow')).toBe('hidden')
    expect(declaration(css, '.os-composer__input:placeholder-shown', 'text-overflow')).toBe(
      'ellipsis',
    )
  })

  it('does not clip unportaled overlays at the app shell', () => {
    // `.os-app-viewport` is the shell for every route. Overflow hidden there
    // clips flyouts and rail content that are not portaled. The 1px chrome
    // overflow is sized at the document root against `--os-viewport-h`.
    expect(declaration(css, '.os-app-viewport', 'overflow')).toBeUndefined()
    expect(declaration(css, 'html', 'height')).toBe('var(--os-viewport-h)')
  })
})
