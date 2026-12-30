import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AestheticsPane } from '../AestheticsPane'
import { ChatWidthControl } from '../ChatWidthControl'
import { __resetUserPrefsCacheForTests } from '../../../../lib/userPrefs'

describe('Aesthetics chat width', () => {
  beforeEach(() => {
    localStorage.clear()
    __resetUserPrefsCacheForTests()
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const values = init?.body ? JSON.parse(String(init.body)).values : {}
      return { ok: true, status: 200, json: async () => ({
        object: 'user_preferences', empty: false, favourites: [], hidden_agents: [], values,
      }) } as Response
    }))
  })
  afterEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('provides an independent cap switch and labelled percentage with reset', async () => {
    await act(async () => { render(<AestheticsPane />) })
    expect(screen.getByRole('checkbox', { name: 'Remove reading-width cap' })).not.toBeChecked()
    expect(screen.getByRole('slider', { name: 'Chat pane width' })).toHaveValue('100')
    expect(screen.getByRole('spinbutton', { name: 'Chat pane width percentage' })).toHaveValue(100)
    expect(screen.getByRole('button', { name: 'Reset chat width' })).toBeInTheDocument()
  })

  it('applies both values immediately and writes one values-bag patch for a burst', async () => {
    render(<AestheticsPane />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remove reading-width cap' }))
    fireEvent.change(screen.getByRole('slider', { name: 'Chat pane width' }), { target: { value: '70' } })
    expect(document.documentElement.style.getPropertyValue('--os-chat-reading-cap')).toBe('100%')
    expect(document.documentElement.style.getPropertyValue('--os-chat-width-percent')).toBe('70%')
    await waitFor(() => {
      const writes = vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === 'PATCH')
      expect(writes).toHaveLength(1)
      expect(JSON.parse(String(writes[0][1]?.body))).toEqual({ values: {
        chat_width: { uncapped: true, percent: 70 },
      } })
    })
    await screen.findByText('Saved')
  })

  it('resets the switch and percentage together', async () => {
    render(<AestheticsPane />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remove reading-width cap' }))
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Chat pane width percentage' }), { target: { value: '65' } })
    fireEvent.blur(screen.getByRole('spinbutton', { name: 'Chat pane width percentage' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reset chat width' }))
    expect(screen.getByRole('checkbox', { name: 'Remove reading-width cap' })).not.toBeChecked()
    expect(screen.getByRole('slider', { name: 'Chat pane width' })).toHaveValue('100')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
  })

  it('keeps an offline choice visible and retries its server save', async () => {
    const transport = vi.mocked(fetch)
    let offline = true
    transport.mockImplementation(async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (offline) throw new Error('offline')
      return { ok: true, status: 200, json: async () => ({ object: 'user_preferences', empty: false,
        favourites: [], hidden_agents: [], values: init?.body ? JSON.parse(String(init.body)).values : {},
      }) } as Response
    })
    render(<ChatWidthControl />)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Remove reading-width cap' }))
    await screen.findByText('Applied here; could not save to the server.')
    expect(screen.getByRole('checkbox', { name: 'Remove reading-width cap' })).toBeChecked()
    const failedAttempts = transport.mock.calls.filter(([, init]) => init?.method === 'PATCH').length
    offline = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry save' }))
    await screen.findByText('Saved')
    expect(transport.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(failedAttempts + 1)
  })

  it('finishes a chosen save after closing the pane and removes its listeners', async () => {
    const remove = vi.spyOn(window, 'removeEventListener')
    let release: (response: Response) => void = () => {}
    const deferred = new Promise<Response>(resolve => { release = resolve })
    vi.mocked(fetch).mockImplementationOnce(() => deferred)
    const view = render(<ChatWidthControl />)
    fireEvent.change(screen.getByRole('slider', { name: 'Chat pane width' }), { target: { value: '82' } })
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    view.unmount()
    expect(remove).toHaveBeenCalledWith('swarm:chat-width-changed', expect.any(Function))
    expect(remove).toHaveBeenCalledWith('storage', expect.any(Function))
    await act(async () => {
      release({ ok: true, status: 200, json: async () => ({ object: 'user_preferences',
        empty: false, favourites: [], hidden_agents: [], values: { chat_width: { uncapped: false, percent: 82 } },
      }) } as Response)
      await deferred
    })
    render(<ChatWidthControl />)
    expect(screen.getByRole('slider', { name: 'Chat pane width' })).toHaveValue('82')
    expect(screen.queryByText('Saved')).not.toBeInTheDocument()
    remove.mockRestore()
  })

  it.each([['', 100], ['5', 50], ['120', 100]])('commits numeric draft %s as %s', async (draft, expected) => {
    render(<ChatWidthControl />)
    const number = screen.getByRole('spinbutton', { name: 'Chat pane width percentage' })
    fireEvent.change(number, { target: { value: draft } })
    fireEvent.blur(number)
    expect(screen.getByRole('slider', { name: 'Chat pane width' })).toHaveValue(String(expected))
    await screen.findByText('Saved')
  })
})
