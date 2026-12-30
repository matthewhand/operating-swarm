import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { IdleCompactionSettingsControl } from '../IdleCompactionSettingsControl'
import { DEFAULT_IDLE_SETTINGS } from '../../../../lib/idleCompaction'

const writes: unknown[] = []
vi.mock('../../../../lib/userPrefs', () => ({
  fetchUserPrefs: vi.fn(async () => ({ context_idle_compaction: DEFAULT_IDLE_SETTINGS })),
  saveUserPrefs: vi.fn(async (patch) => {
    writes.push(patch)
    return { context_idle_compaction: (patch as { context_idle_compaction: unknown }).context_idle_compaction }
  }),
}))

beforeEach(() => { writes.length = 0 })
afterEach(() => { document.body.replaceChildren() })

describe('idle compaction Settings — touch and keyboard', () => {
  it.each([320, 390, 768, 1280])('exposes all controls on %ipx layout', async (width) => {
    Object.defineProperty(window, 'innerWidth', { value: width, configurable: true })
    render(<IdleCompactionSettingsControl />)
    await waitFor(() => expect(
      screen.getByRole('checkbox', { name: /enable idle auto-compaction/i }).hasAttribute('disabled')
    ).toBe(false))
    const group = screen.getByRole('group', { name: 'Per-provider idle compaction timing' })
    expect(within(group).getAllByRole('checkbox')).toHaveLength(5)
    expect(within(group).getAllByRole('spinbutton')).toHaveLength(5)
    expect(screen.getByRole('button', { name: /save idle policy/i })).toBeTruthy()
    expect(screen.getByText(/input caches aren't shared between providers/i)).toBeTruthy()
    // Controls are natively keyboard focusable. Full tap geometry was checked
    // with Chromium at these same viewports, not inferred from jsdom layout.
    for (const control of screen.getAllByRole('checkbox')) {
      expect((control as HTMLInputElement).tabIndex).toBe(0)
    }
    expect(screen.getByRole('button', { name: /save idle policy/i }).className).toContain('min-h-11')
  })

  it('enables provider override, edits minutes and persists through preferences', async () => {
    render(<IdleCompactionSettingsControl />)
    const vendor = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Enable idle compaction for anthropic_1h' })
    await waitFor(() => expect(vendor.disabled).toBe(false))
    fireEvent.click(vendor)
    fireEvent.change(screen.getByRole('spinbutton', { name: 'anthropic_1h idle minutes' }), {
      target: { value: '45' },
    })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Allow idle compaction without verified cache reuse' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save idle policy' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved'))
    expect(writes).toHaveLength(1)
    const policy = (writes[0] as { context_idle_compaction: typeof DEFAULT_IDLE_SETTINGS }).context_idle_compaction
    expect(policy.providers.anthropic_1h).toEqual({ enabled: true, idle_minutes: 45 })
    expect(policy.allow_without_cache).toBe(true)
    expect(policy.providers.openai.idle_minutes).toBe(25)
  })
})
