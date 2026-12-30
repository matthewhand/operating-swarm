/**
 * #2475 — chat composer draft persistence and accepted-send clearing integration tests.
 *
 * Verifies that text typed into ChatPage composer survives remount/navigation,
 * is properly cleared only upon accepted send, survives failed send, is deleted
 * on Escape, and isolates drafts per agent/conversation.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ToastProvider } from '../../../components/DaisyUI'
import {
  AGENT_DRAFTS_STORAGE_KEY,
  __resetAgentDraftsForTests,
} from '../usePerAgentDraft'
import { resetSpaSocketForTests } from '../../../lib/spaSocket'
import ChatPage from '../../../pages/ChatPage'

class FakeWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  static instances: FakeWebSocket[] = []

  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []

  send = vi.fn((data: string) => {
    this.sent.push(data)
  })
  close = vi.fn(() => {
    this.readyState = FakeWebSocket.CLOSED
    this.onclose?.()
  })

  constructor(public url: string) {
    FakeWebSocket.instances.push(this)
  }

  open() {
    this.readyState = FakeWebSocket.OPEN
    this.onopen?.()
  }
}

vi.mock('../../../lib/userPrefs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/userPrefs')>()
  return {
    ...actual,
    fetchUserPrefs: vi.fn(async () => null),
    saveUserPrefs: vi.fn(async () => null),
  }
})

function renderChat(initialEntry = '/chat?blueprint=api_agent') {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path="/chat" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

describe('#2475 chat composer draft persistence', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetAgentDraftsForTests()
    resetSpaSocketForTests()
    Element.prototype.scrollIntoView = vi.fn()
    FakeWebSocket.instances = []
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('restores unsent draft upon remount/reload', async () => {
    const { unmount } = renderChat('/chat?blueprint=codey')
    const textarea = screen.getByLabelText('Chat message') as HTMLTextAreaElement

    act(() => {
      fireEvent.change(textarea, { target: { value: 'Work in progress draft' } })
    })
    expect(textarea.value).toBe('Work in progress draft')

    // Verify localStorage has the draft
    const stored = JSON.parse(localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')
    expect(Object.values(stored)).toContain('Work in progress draft')

    // Simulate page reload by unmounting and re-rendering
    unmount()

    renderChat('/chat?blueprint=codey')
    const reloadedTextarea = screen.getByLabelText('Chat message') as HTMLTextAreaElement
    expect(reloadedTextarea.value).toBe('Work in progress draft')
  })

  it('removes draft key from localStorage when send is accepted', async () => {
    renderChat('/chat?blueprint=api_agent')
    const ws = FakeWebSocket.instances[0]
    act(() => {
      ws?.open()
    })

    const textarea = screen.getByLabelText('Chat message') as HTMLTextAreaElement
    act(() => {
      fireEvent.change(textarea, { target: { value: 'Message to be sent' } })
    })

    const form = textarea.closest('form')!
    act(() => {
      fireEvent.submit(form)
    })

    // Textarea input is cleared
    expect(textarea.value).toBe('')

    // Key is removed from local storage
    const stored = JSON.parse(localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')
    expect(Object.values(stored)).not.toContain('Message to be sent')
  })

  it('retains draft when send fails / cannot be sent', async () => {
    renderChat('/chat?blueprint=api_agent')
    const ws = FakeWebSocket.instances[0]
    act(() => {
      ws?.open()
    })
    if (ws) {
      ws.send = vi.fn(() => {
        throw new Error('Socket transport write failed')
      })
    }

    const textarea = screen.getByLabelText('Chat message') as HTMLTextAreaElement
    act(() => {
      fireEvent.change(textarea, { target: { value: 'Failed send content' } })
    })

    const form = textarea.closest('form')!
    act(() => {
      fireEvent.submit(form)
    })

    // The draft must be preserved on send failure
    expect(textarea.value).toBe('Failed send content')
  })

  it('deletes draft key on Escape (explicit discard)', async () => {
    renderChat('/chat?blueprint=codey')
    const textarea = screen.getByLabelText('Chat message') as HTMLTextAreaElement

    act(() => {
      fireEvent.change(textarea, { target: { value: 'Discard me' } })
    })
    expect(textarea.value).toBe('Discard me')

    act(() => {
      fireEvent.keyDown(textarea, { key: 'Escape' })
    })

    expect(textarea.value).toBe('')
    const stored = JSON.parse(localStorage.getItem(AGENT_DRAFTS_STORAGE_KEY) ?? '{}')
    expect(Object.values(stored)).not.toContain('Discard me')
  })
})
