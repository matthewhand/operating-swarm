import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as usageApi from '../../../../lib/usageApi'
import { UsageQuotasPane } from '../UsageQuotasPane'

vi.mock('../../../../lib/usageApi', async () => {
  const actual = await vi.importActual<typeof import('../../../../lib/usageApi')>('../../../../lib/usageApi')
  return {
    ...actual,
    fetchUsageSummary: vi.fn(),
    fetchUsageLimits: vi.fn(),
    updateUsageLimits: vi.fn(),
  }
})

describe('UsageQuotasPane (#2769)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(usageApi.fetchUsageSummary).mockResolvedValue({
      object: 'usage_summary',
      storage: 'process',
      window_seconds: 604800,
      providers: [
        {
          provider_id: 'litellm',
          tokens: 12500,
          spend_usd: 0.42,
          window_seconds: 604800,
          limit: {
            provider_id: 'litellm',
            unit: 'tokens',
            soft_warning: 10000,
            hard_stop: 20000,
            fanout_hard_stop: 15000,
            window_seconds: 604800,
          },
        },
      ],
      session: null,
      session_limit: { max_tokens: 50000, max_usd: 2.5, max_context_percent: 85, soft_warning_ratio: 0.75 },
    })
    vi.mocked(usageApi.fetchUsageLimits).mockResolvedValue({
      object: 'usage_limits',
      providers: [
        {
          provider_id: 'litellm',
          unit: 'tokens',
          soft_warning: 10000,
          hard_stop: 20000,
          fanout_hard_stop: 15000,
          window_seconds: 604800,
        },
      ],
      session_limit: { max_tokens: 50000, max_usd: 2.5, max_context_percent: 85, soft_warning_ratio: 0.75 },
    })
    vi.mocked(usageApi.updateUsageLimits).mockImplementation(async (payload) => ({
      object: 'usage_limits',
      providers: payload.providers ?? [],
      session_limit: payload.session_limit ?? null,
    }))
  })

  it('renders provider usage totals and exposes no api_key or secret fields', async () => {
    const { container } = render(<UsageQuotasPane />)
    expect(await screen.findByTestId('usage-provider-row-litellm')).toBeTruthy()
    expect(screen.getByTestId('usage-provider-totals-litellm').textContent).toContain('12,500 tok')
    expect(screen.getByTestId('usage-provider-totals-litellm').textContent).toContain('$0.4200')
    expect(container.innerHTML.toLowerCase()).not.toContain('api_key')
    expect(container.querySelector('input[type="password"]')).toBeNull()
  })

  it('distinguishes process limits from shared estimates', async () => {
    const { unmount } = render(<UsageQuotasPane />)
    expect((await screen.findByTestId('usage-storage')).textContent).toContain('reset')
    unmount()
    vi.mocked(usageApi.fetchUsageSummary).mockResolvedValueOnce({
      object: 'usage_summary', storage: 'shared_local', providers: [],
      window_seconds: 604800, session: null, session_limit: null,
    })
    render(<UsageQuotasPane />)
    expect((await screen.findByTestId('usage-storage')).textContent).toContain('estimates')
  })

  it('updates provider and session limits via PUT without secret keys', async () => {
    render(<UsageQuotasPane />)
    const hardInput = await screen.findByTestId('usage-hard-litellm')
    fireEvent.change(hardInput, { target: { value: '30000' } })
    fireEvent.change(screen.getByTestId('usage-session-max-usd'), { target: { value: '5' } })
    fireEvent.click(screen.getByTestId('usage-quotas-save'))

    await waitFor(() => expect(usageApi.updateUsageLimits).toHaveBeenCalledTimes(1))
    const payload = vi.mocked(usageApi.updateUsageLimits).mock.calls[0][0]
    expect(payload.providers?.[0]).toMatchObject({ provider_id: 'litellm', hard_stop: 30000, fanout_hard_stop: 15000 })
    expect(payload.session_limit).toMatchObject({ max_usd: 5, max_tokens: 50000 })
    expect('api_key' in (payload as Record<string, unknown>)).toBe(false)
    expect(await screen.findByTestId('usage-quotas-saved')).toBeTruthy()
  })
})
