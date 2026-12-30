import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import QuotaBanner from '../QuotaBanner'
import type { UsageSummaryResponse } from '../../lib/usageApi'

const baseSummary = (overrides: Partial<UsageSummaryResponse> = {}): UsageSummaryResponse => ({
  object: 'usage_summary',
  window_seconds: 604800,
  providers: [],
  session: null,
  session_limit: null,
  ...overrides,
})

describe('QuotaBanner (#2769)', () => {
  it('renders nothing when a partial summary omits the provider list', () => {
    const partial = { object: 'usage_summary', window_seconds: 1 } as UsageSummaryResponse
    const { container } = render(<QuotaBanner summary={partial} activeProviderId="local-fake" />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when usage is below thresholds', () => {
    const { container } = render(<QuotaBanner summary={baseSummary()} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders soft-warning badge when nearing provider cap', () => {
    const onOpen = vi.fn()
    render(
      <QuotaBanner
        onOpenSettings={onOpen}
        activeProviderId="litellm"
        summary={baseSummary({
          providers: [{
            provider_id: 'litellm',
            tokens: 8000,
            spend_usd: 0.2,
            window_seconds: 604800,
            limit: { provider_id: 'litellm', unit: 'tokens', soft_warning: 7500, hard_stop: 10000, fanout_hard_stop: 9000, window_seconds: 604800 },
          }],
        })}
      />,
    )
    expect(screen.getByTestId('quota-warning-badge')).toBeTruthy()
    fireEvent.click(screen.getByTestId('quota-banner-open-settings'))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it('renders hard-stop provider banner with reset info', () => {
    render(
      <QuotaBanner
        activeProviderId="litellm"
        summary={baseSummary({
          providers: [{
            provider_id: 'litellm',
            tokens: 10500,
            spend_usd: 0.5,
            window_seconds: 604800,
            reset_at: '2026-12-27T00:00Z',
            limit: { provider_id: 'litellm', unit: 'tokens', soft_warning: 7500, hard_stop: 10000, fanout_hard_stop: null, window_seconds: 604800 },
          }],
        })}
      />,
    )
    const banner = screen.getByTestId('quota-blocked-banner')
    expect(banner.getAttribute('data-scope')).toBe('provider')
    expect(banner.textContent).toContain('Provider cap')
    expect(banner.textContent).toContain('Resets 2026-12-27T00:00Z')
  })

  it('distinguishes session cap hard stop from provider cap', () => {
    render(
      <QuotaBanner
        summary={baseSummary({
          session: { tokens: 51000, spend_usd: 1.0 },
          session_limit: { max_tokens: 50000, max_usd: null, max_context_percent: null, soft_warning_ratio: 0.75 },
        })}
      />,
    )
    const banner = screen.getByTestId('quota-blocked-banner')
    expect(banner.getAttribute('data-scope')).toBe('session')
    expect(banner.textContent).toContain('Session cap')
  })

  it('shows unknown instead of a hard stop when the capped meter is missing', () => {
    render(
      <QuotaBanner
        activeProviderId="local-fake"
        summary={baseSummary({
          providers: [{
            provider_id: 'local-fake',
            tokens: 0,
            spend_usd: null,
            spend_known: false,
            percent: null,
            window_seconds: 604800,
            limit: {
              provider_id: 'local-fake',
              unit: 'percent',
              soft_warning: null,
              hard_stop: 80,
              fanout_hard_stop: null,
              window_seconds: 604800,
            },
          }],
        })}
      />,
    )
    expect(screen.getByTestId('quota-unknown-banner')).toBeTruthy()
    expect(screen.queryByTestId('quota-blocked-banner')).toBeNull()
    expect(screen.getByTestId('quota-unknown-banner').textContent).toContain('unknown, not zero')
  })
})

describe('quota precedence', () => {
  it('shows a zero hard cap as an immediate stop', () => {
    render(<QuotaBanner summary={baseSummary({
      session: { tokens: 0 },
      session_limit: { max_tokens: 0, max_usd: null, max_context_percent: null, soft_warning_ratio: 0.75 },
    })} />)
    expect(screen.getByTestId('quota-blocked-banner')).toBeTruthy()
  })

  it('never lets a soft session warning mask a provider block', () => {
    render(<QuotaBanner summary={baseSummary({
      session: { tokens: 8 },
      session_limit: { max_tokens: 10, max_usd: null, max_context_percent: null, soft_warning_ratio: 0.75 },
      providers: [{
        provider_id: 'sample', tokens: 10, spend_usd: null, window_seconds: 60,
        limit: { provider_id: 'sample', unit: 'tokens', hard_stop: 10, soft_warning: null,
          fanout_hard_stop: null, window_seconds: 60 },
      }],
    })} />)
    expect(screen.getByTestId('quota-blocked-banner').textContent).toContain('sample')
  })
})
