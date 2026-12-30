/**
 * #1742 — the chip count is one saved setting, on every interface.
 *
 * Four behaviours, and each is a place the number could have leaked:
 *
 * 1. **The editor writes one key.** `saveAgentSettings(id, { suggestions_count })`
 *    and nothing else — the per-field merge on the server is what stops a count
 *    from clearing the toggle or the folder, so a PATCH that carried the whole
 *    row would be a real regression rather than a style choice.
 * 2. **A value the server never sent is not shown as a choice.** The read path
 *    clamps with the same mirror the validator uses, so a payload with no count
 *    (an older backend, a hand-built row) reads as the contract default instead
 *    of `NaN` in a `<select>`.
 * 3. **The picker offers exactly the two counts the contract allows**, because a
 *    wider picker is an interface that lies about what the server will keep.
 * 4. **A late settings fetch does not overwrite a choice already made** — the
 *    same #592 window the neighbouring controls are pinned against.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AgentEditor from '../AgentEditor'
import { ToastProvider } from '../DaisyUI'
import { MAX_SUGGESTIONS, MIN_SUGGESTIONS, SUGGESTIONS_COUNT_CHOICES } from '../../lib/suggestions'

const AGENT = 'bee'

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <AgentEditor isOpen onClose={() => {}} agentId={AGENT} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return client
}

function stubFetch(
  settings: Record<string, unknown>,
  patches: Array<Record<string, unknown>>,
  gate?: Promise<void>,
) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.includes('/settings/') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        patches.push(body)
        return {
          ok: true,
          status: 200,
          json: async () => ({ agent_id: AGENT, ...settings, ...body }),
        } as Response
      }
      if (url.includes('/settings/')) {
        await gate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            agent_id: AGENT,
            new_chat_per_task: false,
            ...settings,
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ object: 'list', data: [] }),
      } as Response
    }),
  )
}

describe('the chip-count picker (#1742)', () => {
  it('offers exactly the two counts the contract allows', async () => {
    const patches: Array<Record<string, unknown>> = []
    stubFetch({ suggestions_count: MIN_SUGGESTIONS }, patches)
    mount()
    const select = await screen.findByTestId('suggestions-count-select')
    const values = Array.from(select.querySelectorAll('option')).map((option) => option.value)
    expect(values).toEqual([...SUGGESTIONS_COUNT_CHOICES].map(String))
    expect(values).toEqual([String(MIN_SUGGESTIONS), String(MAX_SUGGESTIONS)])
  })

  it('shows the count the server stored', async () => {
    const patches: Array<Record<string, unknown>> = []
    stubFetch({ suggestions_count: MAX_SUGGESTIONS }, patches)
    mount()
    const select = await screen.findByTestId('suggestions-count-select')
    await waitFor(() => expect(select).toHaveValue(String(MAX_SUGGESTIONS)))
  })

  it('falls back to the contract default when the server sent no count', async () => {
    const patches: Array<Record<string, unknown>> = []
    stubFetch({}, patches)
    mount()
    const select = await screen.findByTestId('suggestions-count-select')
    await waitFor(() => expect(select).toHaveValue(String(MIN_SUGGESTIONS)))
  })

  it('clamps an out-of-contract stored value instead of rendering it', async () => {
    const patches: Array<Record<string, unknown>> = []
    stubFetch({ suggestions_count: 9 }, patches)
    mount()
    const select = await screen.findByTestId('suggestions-count-select')
    await waitFor(() => expect(select).toHaveValue(String(MAX_SUGGESTIONS)))
  })

  it('sends one key, and only the key that was changed', async () => {
    const patches: Array<Record<string, unknown>> = []
    stubFetch({ use_suggestions: true, suggestions_count: MIN_SUGGESTIONS }, patches)
    mount()
    const select = await screen.findByTestId('suggestions-count-select')
    await waitFor(() => expect(select).toHaveValue(String(MIN_SUGGESTIONS)))
    fireEvent.change(select, { target: { value: String(MAX_SUGGESTIONS) } })
    await waitFor(() => expect(patches.length).toBeGreaterThan(0))
    expect(patches[0]).toEqual({ suggestions_count: MAX_SUGGESTIONS })
    expect(patches[0]).not.toHaveProperty('use_suggestions')
    expect(patches[0]).not.toHaveProperty('folder')
  })

  it('keeps a choice made before the settings fetch resolves', async () => {
    const patches: Array<Record<string, unknown>> = []
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    stubFetch({ suggestions_count: MIN_SUGGESTIONS }, patches, gate)
    mount()
    const select = await screen.findByTestId('suggestions-count-select')
    fireEvent.change(select, { target: { value: String(MAX_SUGGESTIONS) } })
    await waitFor(() => expect(patches.length).toBeGreaterThan(0))
    release?.()
    await waitFor(() => expect(select).toHaveValue(String(MAX_SUGGESTIONS)))
  })
})