/**
 * The composer row does not change shape while typing.
 *
 * This file used to exist to pin that the hint SLOT stayed mounted and sized
 * across the empty/typed boundary, so the conditional kbd hints (Esc-to-clear
 * ↔ ↵-send-now) could not re-flow the pill on the first or last keystroke.
 * Both hints are gone now — the slot, its permanent 2.1rem reservation and the
 * dead `composer-send-hint` glyph with it — so "the slot never unmounts" is
 * vacuous and the reason for the file has to be restated rather than deleted.
 *
 * The requirement it was protecting is unchanged and is now stronger: the row's
 * DOM shape is IDENTICAL at 0, 1, 200 and cleared characters, because there is
 * no longer a node whose mount/unmount is keyed on the draft at all. Every
 * other conditional in the row (the send button's idle/armed variant) is pinned
 * to the same box by a parsed-CSS read in `ChatComposerNoEscHint.test.tsx`.
 *
 * Geometry note: jsdom has no layout engine, so `getBoundingClientRect()`
 * returns zeros everywhere and comparing `.left` is a comparison of 0 to 0. A
 * child-count and child-order comparison is the measurable form of the same
 * claim, and it is what this asserts.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ChatPage from '../../pages/ChatPage'
import { ToastProvider } from '../../components/DaisyUI/Toast'

class MockWebSocket {
  static CONNECTING = 0
  readyState = 0
  onopen: ((e: Event) => void) | null = null
  onmessage: ((e: MessageEvent) => void) | null = null
  onclose: ((e: CloseEvent) => void) | null = null
  send = vi.fn()
  close = vi.fn()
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

function rowShape(): string[] {
  return [...composerRow().children].map((child) => {
    const el = child as HTMLElement
    // The send button's idle/armed variant is a deliberate swap on the first
    // keystroke; the box is pinned identical by a parsed-CSS read elsewhere, so
    // it contributes one token here.
    if (el.classList.contains('os-composer__send')) return 'button.os-composer__send'
    return `${el.tagName.toLowerCase()}.${[...el.classList].sort().join('.')}`
  })
}

describe('the composer row keeps one DOM shape across the draft boundary', () => {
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

  it('mounts nothing at the first keystroke and unmounts nothing at the last', async () => {
    renderChat()
    const textarea = await screen.findByLabelText('Chat message')
    const empty = rowShape()
    expect(empty.length).toBeGreaterThan(0)

    fireEvent.change(textarea, { target: { value: 'h' } })
    expect(rowShape()).toEqual(empty)

    fireEvent.change(textarea, { target: { value: 'hello' } })
    expect(rowShape()).toEqual(empty)

    fireEvent.change(textarea, { target: { value: '' } })
    expect(rowShape()).toEqual(empty)
  })

  it('holds that shape at 200 characters too, not just one keystroke', async () => {
    renderChat()
    const textarea = await screen.findByLabelText('Chat message')
    const empty = rowShape()

    fireEvent.change(textarea, { target: { value: 'x'.repeat(200) } })
    expect(rowShape()).toEqual(empty)
  })

  it('no conditional hint node is left in the row to be keyed on the draft', async () => {
    // The old failure mode was a node that MOUNTED on the draft boundary. With
    // no `kbd` and no hint slot left, there is nothing left that could.
    renderChat()
    const textarea = await screen.findByLabelText('Chat message')
    fireEvent.change(textarea, { target: { value: 'hello' } })
    expect(composerRow().querySelectorAll('kbd')).toHaveLength(0)
    expect(screen.queryByTestId('composer-hint-slot')).toBeNull()
    expect(screen.queryByTestId('composer-clear-hint')).toBeNull()
  })
})
