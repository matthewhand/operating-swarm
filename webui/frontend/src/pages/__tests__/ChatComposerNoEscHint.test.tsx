/**
 * The composer does not advertise its keyboard shortcuts.
 *
 * The `Esc` chip was a bare `<kbd>` inside a permanently-reserved 2.1rem slot
 * (`min-width: 2.1rem; flex-shrink: 0`) that mounted whenever a draft existed.
 * So the operator paid 33.6px of composer width on every keystroke to see a
 * glyph that only appeared on hover, and screen readers read it as stray text —
 * a bare `kbd` is not `aria-hidden`, and the chip was not one.
 *
 * This asserts the ABSENCE of the affordance in the rendered tree, at both the
 * empty and typed states, and that the row's DOM shape is identical across
 * those two states so nothing re-flows.
 *
 * The `Esc` BINDING is untouched and still load-bearing: one keypress closes
 * the slash menu, dismisses the reply target, cancels a voice note and clears
 * the draft. Deleting a hint is not deleting a shortcut, and
 * `ChatComposerEscapeScope.test.tsx` covers the binding.
 *
 * Geometry note: jsdom has no layout engine, so `getBoundingClientRect()`
 * returns zeros for every element and an x-comparison there is vacuous. The
 * measurable form of "no layout shift while typing" is the row's child COUNT
 * and its child ORDER, which is what this pins.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ChatPage from '../../pages/ChatPage'
import { ToastProvider } from '../../components/DaisyUI/Toast'
import { declarations, readCssSource, ruleBodies, ruleBlocks } from '../../lib/__tests__/helpers/cssRules'

class MockWebSocket {
  static CONNECTING = 0
  static instances: MockWebSocket[] = []
  readyState = 0
  onopen: ((e: Event) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onclose: ((e: CloseEvent) => void) | null = null
  send = vi.fn()
  close = vi.fn()
  constructor() {
    MockWebSocket.instances.push(this)
  }
}

vi.stubGlobal('WebSocket', MockWebSocket as unknown as typeof WebSocket)

function renderChat(initialEntry = '/chat?blueprint=api_agent') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <ChatPage />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

function composerRow(): HTMLElement {
  return document.querySelector('.os-composer-row') as HTMLElement
}

/**
 * The row that actually holds the composer's controls.
 *
 * This used to be `.os-composer-row`, which has exactly one child — the
 * `.os-composer` box itself. A hint chip mounts *inside* that box, so the outer
 * row's shape was byte-identical whether the chip was present or not: the
 * assertion could not fail. Pointing at the control row is what makes "no chip
 * re-flows the row" a claim about the chip's actual container.
 *
 * Anchored on a test id rather than a utility-class chain, because a class chain
 * is exactly the sort of thing a refactor renames — and a selector that silently
 * stops matching is how the previous version ended up vacuous.
 */
function controlRow(): HTMLElement {
  const row = document.querySelector('[data-testid="composer-input-row"]')
  if (!row) throw new Error('composer input row not found; the selector has drifted')
  return row as HTMLElement
}

/**
 * The control row's direct children, as a stable shape signature.
 *
 * The send button normalises to one token: it swaps a *variant* class
 * (`.os-composer__send--idle` → `.os-composer__send`) on the first keystroke.
 * That swap is intended behaviour, and whether it changes the box is a
 * separate, geometry question — answered by the parsed-CSS read below, not by
 * a class list. Folding the variant into this signature would have made the
 * test fail on a deliberate variant change while proving nothing about layout.
 */
function rowShape(): string[] {
  return [...controlRow().children].map((child) => {
    const el = child as HTMLElement
    if (el.classList.contains('os-composer__send')) return 'button.os-composer__send'
    return `${el.tagName.toLowerCase()}.${[...el.classList].sort().join('.')}`
  })
}

/** The standalone rule owns the shared box; a scoped margin rule does not. */
function sendBaseRules(sheet: string) {
  return ruleBlocks(sheet, '.os-composer__send').filter(({ prelude }) =>
    prelude.replace(/\/\*[\s\S]*?\*\//g, ' ').trim() === '.os-composer__send',
  )
}

describe('the composer paints no keyboard-shortcut chip', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ data: [] }),
      } as Response),
    )
    localStorage.clear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('no hint slot and no Esc chip before a draft exists', async () => {
    renderChat()
    await screen.findByLabelText('Chat message')
    expect(screen.queryByTestId('composer-hint-slot')).toBeNull()
    expect(screen.queryByTestId('composer-clear-hint')).toBeNull()
    expect([...composerRow().querySelectorAll('kbd,span,button')].some(node => /\besc\b/i.test(node.textContent ?? ''))).toBe(false)
  })

  it('no hint slot and no Esc chip once a draft exists', async () => {
    renderChat()
    const textarea = await screen.findByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'hello' } })
    expect(screen.queryByTestId('composer-hint-slot')).toBeNull()
    expect(screen.queryByTestId('composer-clear-hint')).toBeNull()
    expect([...composerRow().querySelectorAll('kbd,span,button')].some(node => /\besc\b/i.test(node.textContent ?? ''))).toBe(false)
  })

  it('the row keeps one shape across 0 → 1 → 200 → cleared characters', async () => {
    renderChat()
    const textarea = await screen.findByLabelText('Chat message')
    const empty = rowShape()

    fireEvent.change(textarea, { target: { value: 'h' } })
    expect(rowShape()).toEqual(empty)

    fireEvent.change(textarea, { target: { value: 'h'.repeat(200) } })
    expect(rowShape()).toEqual(empty)

    fireEvent.change(textarea, { target: { value: '' } })
    expect(rowShape()).toEqual(empty)
  })

  it('no kbd element survives anywhere in the composer', async () => {
    renderChat()
    const textarea = await screen.findByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'draft' } })
    expect(composerRow().querySelectorAll('kbd')).toHaveLength(0)
  })

  it('a chip re-added to the control row would change its shape', async () => {
    /**
     * The falsifier for the test above this one.
     *
     * Asserting a shape is stable is only worth anything if the shape *can*
     * change. This mounts a chip into the row the shape is read from and
     * asserts the signature moves — so if the row being measured is ever the
     * wrong element again, this fails rather than passing quietly. It is the
     * check that would have caught the original version of this file, which
     * measured `.os-composer-row` (one child: the box the chip lives inside) and
     * so reported an identical shape with the chip present.
     */
    renderChat()
    await screen.findByLabelText('Chat message')
    const before = rowShape()

    const chip = document.createElement('kbd')
    chip.className = 'os-composer-hint'
    chip.textContent = 'Esc'
    controlRow().appendChild(chip)

    expect(rowShape()).not.toEqual(before)
    expect(controlRow().querySelectorAll('kbd')).toHaveLength(1)
  })

  it('the size probe cannot substitute a scoped rule for the standalone send box', () => {
    const scoped = '.os-composer-row--api > .os-composer__send { width: 2.25rem; height: 2.25rem; }'
    expect(sendBaseRules(scoped)).toHaveLength(0)
    const wrongBase = sendBaseRules(scoped + '.os-composer__send { width: 3rem; height: 2.25rem; }')
    expect(wrongBase).toHaveLength(1)
    // A real base-size regression must remain visible even when a preceding
    // scoped rule happens to contain the expected geometry.
    expect(declarations(wrongBase[0].body).width).toBe('3rem')
  })

  it('the idle→armed send swap declares no geometry, so the first keystroke cannot re-flow', () => {
    // Found while writing the row-shape assertion above: the send button is
    // the one row member that changes class on the first keystroke. That is
    // safe only because the idle variant changes its PAINT and not its BOX.
    // Nothing asserted that, so a future padding or width on the idle variant
    // would shove the routing pill and the mic sideways on every first
    // character with every test still green.
    const sheet = readCssSource()
    const base = sendBaseRules(sheet)
    expect(base).toHaveLength(1)
    const size = declarations(base[0].body)
    expect(size.width).toBe('2.25rem')
    expect(size.height).toBe('2.25rem')
    const idleBodies = ruleBodies(sheet, '.os-composer__send--idle').map(declarations)
    expect(idleBodies.length).toBeGreaterThan(0)
    for (const body of idleBodies) {
      for (const prop of ['width', 'height', 'padding', 'margin', 'min-width', 'min-height']) {
        expect(Object.keys(body), `idle variant must not set ${prop}`).not.toContain(prop)
      }
      // It must still be inert, or the greyed button takes clicks.
      expect(Object.keys(body)).toContain('pointer-events')
    }
  })
})
