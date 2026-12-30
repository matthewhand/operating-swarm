import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chooseProviderHandoff } from '../providerHandoffDialog'

const preview = {
  proof: 'preview', tokens: 25, token_budget: 256, source_tokens: 40,
  summarizer: { profile: 'auxiliary', model: 'fixture-compactor' },
}

describe('provider handoff choices', () => {
  beforeEach(() => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value: vi.fn(function (this: HTMLDialogElement) { this.open = true }),
    })
  })
  afterEach(() => document.body.replaceChildren())

  it('offers direct and globally configured strategies while gating an unverified previous provider', async () => {
    const selection = chooseProviderHandoff(preview, 'AGY', 'Codex')
    const modal = document.querySelector('dialog')!
    expect(modal.textContent).toContain('Switch from AGY to Codex')
    expect(modal.textContent).toContain('40 tokens')
    expect(modal.textContent).toContain('fixture-compactor')
    expect(modal.querySelector<HTMLButtonElement>('button[value=previous]')?.disabled).toBe(true)
    expect(modal.querySelector<HTMLButtonElement>('button[value=configured]')?.disabled).toBe(false)
    modal.returnValue = 'configured'
    modal.dispatchEvent(new Event('close'))
    await expect(selection).resolves.toBe('configured')
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('offers an exact previous route with unknown quota and cache', async () => {
    const selection = chooseProviderHandoff({
      ...preview,
      previous: { model: 'local/model', input_estimate: 100, input_budget: 2048 },
    }, 'OpenCode', 'Codex')
    const modal = document.querySelector('dialog')!
    expect(modal.querySelector<HTMLButtonElement>('button[value=previous]')?.disabled).toBe(false)
    expect(modal.textContent).toContain('Cache reuse and remaining quota are unknown')
    expect(modal.textContent).toContain('100 input tokens')
    modal.returnValue = 'previous'
    modal.dispatchEvent(new Event('close'))
    await expect(selection).resolves.toBe('previous')
  })

  it('shows the known hard blocker for an unavailable previous provider', async () => {
    const selection = chooseProviderHandoff({
      ...preview, previous: { reason: 'OpenCode authorization failed.' },
    }, 'OpenCode', 'Codex')
    const modal = document.querySelector('dialog')!
    expect(modal.querySelector<HTMLButtonElement>('button[value=previous]')?.disabled).toBe(true)
    expect(modal.textContent).toContain('OpenCode authorization failed.')
    modal.returnValue = 'cancel'
    modal.dispatchEvent(new Event('close'))
    await expect(selection).resolves.toBeNull()
  })

  it('returns no strategy on cancel when Compaction is unconfigured', async () => {
    const selection = chooseProviderHandoff({ ...preview, summarizer: null }, 'AGY', 'Codex')
    const modal = document.querySelector('dialog')!
    expect(modal.querySelector<HTMLButtonElement>('button[value=configured]')?.disabled).toBe(true)
    modal.returnValue = 'cancel'
    modal.dispatchEvent(new Event('close'))
    await expect(selection).resolves.toBeNull()
  })
})
