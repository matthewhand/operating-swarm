import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ProfileRoutines, ScopedJobReceipts } from './ProfileRoutines'
import { fetchAsOwner } from '../../../lib/api/client'

vi.mock('../../../lib/api/client', () => ({
  fetchAsOwner: vi.fn(),
  readApiJson: async (_url: string, response: Response) => response.json(),
}))

function mount(node: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>)
}

afterEach(() => vi.clearAllMocks())

describe('agent profile routines and durable receipts', () => {
  it('creates a disabled routine and explicitly turns on that exact schedule', async () => {
    const item = { id: 'review', name: 'Review', instruction: 'Check the fixture.', interval_minutes: 60, enabled: false }
    const fetch = vi.mocked(fetchAsOwner)
    let saved: typeof item | undefined
    fetch.mockImplementation(async (_url, options) => {
      if (options?.method === 'POST') saved = item
      if (options?.method === 'PATCH') saved = { ...item, enabled: true }
      return Response.json(options?.method === 'GET'
        ? { supported: true, scheduler_running: true, routines: saved ? [saved] : [] } : saved)
    })

    mount(<ProfileRoutines agent="api_agent" conversation="fixture-chat" />)
    fireEvent.click(await screen.findByRole('button', { name: 'Add routine' }))
    fireEvent.change(screen.getByLabelText('Routine name'), { target: { value: 'Review' } })
    fireEvent.change(screen.getByLabelText('Guided instruction'), { target: { value: 'Check the fixture.' } })
    fireEvent.change(screen.getByLabelText('Repeat every (minutes)'), { target: { value: '60' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save routine' }))

    const toggle = await screen.findByRole('switch', { name: 'Enable Review' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'))
    const [path, options] = fetch.mock.calls.find(([, options]) => options?.method === 'PATCH')!
    expect(path).toBe('/v1/agents/api_agent/profile-routines/review/?conversation_id=fixture-chat')
    expect(JSON.parse(String(options?.body))).toEqual({ enabled: true })
  })

  it('keeps a disabled routine off when the scheduler cannot be verified', async () => {
    const fetch = vi.mocked(fetchAsOwner)
    fetch.mockImplementation(async () => Response.json({
      supported: true,
      routines: [{ id: 'review', name: 'Review', instruction: 'Check the fixture.',
        interval_minutes: 60, enabled: false }],
    }))
    mount(<ProfileRoutines agent="api_agent" conversation="fixture-chat" />)
    expect(await screen.findByText('Schedule engine status is unavailable.')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Enable Review' })).toBeDisabled()
    expect(fetch.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true)
  })

  it('omits unobserved phases and work belonging to other seats', async () => {
    vi.mocked(fetchAsOwner).mockImplementation(async () => Response.json({
      jobs: [
        { id: 'queued', agent_id: 'api_agent', status: 'queued', accepted_at: '2026-12-28T00:00:00Z',
          event: { type: 'routine.scheduled', scheduled_for: '2026-12-27T23:59:00Z' } },
        { id: 'foreign', agent_id: 'other', status: 'completed', output_text: 'Unrelated' },
      ],
    }))
    mount(<ScopedJobReceipts agent="api_agent" conversation="fixture-chat" />)
    expect(await screen.findByText('Scheduled routine')).toBeVisible()
    expect(screen.getByText(/Accepted/)).toBeVisible()
    expect(screen.queryByText(/Provider acknowledged|Inference started|Unrelated/)).toBeNull()
  })
})
