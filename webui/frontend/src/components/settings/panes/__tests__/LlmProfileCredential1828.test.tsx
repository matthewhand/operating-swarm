/**
 * #1828 — credential presence on the LLM-profiles list, and the payload that
 * carries it.
 *
 * Two halves, and the second is the one that keeps the first honest: the list row
 * renders presence, and `buildLlmProfileUpsert` refuses to send a credential the
 * operator did not type.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ToastProvider } from '../../../DaisyUI'
import { LlmProfilesPane } from '../LlmProfilesPane'
import { buildLlmProfileUpsert } from '../../../../lib/llmProfiles'
import type { LlmProfile } from '../../../../lib/api'

function profile(overrides: Partial<LlmProfile> & { id: string }): LlmProfile {
  return {
    object: 'llm_profile',
    source: 'config',
    namespace: 'api',
    owned_by: 'openai',
    model_type: 'chat',
    ...overrides,
  }
}

function payload(profiles: LlmProfile[]) {
  return {
    object: 'llm_profiles',
    profiles,
    default_llm_profile: profiles[0]?.id ?? '',
    default_is_auto: false,
    override_per_task: false,
    task_llm_profiles: {},
    auto_picks: {},
    warnings: [],
    routes: {},
    task_classes: ['orchestration'],
    model_types: ['chat', 'categorizer'],
  }
}

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <LlmProfilesPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('#1828 presence on the profile list', () => {
  it('names the credential and says it is set, with no value anywhere', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () =>
          payload([
            profile({
              id: 'primary',
              api_key_env: 'OPENAI_API_KEY',
              api_key_set: true,
              api_key_set_at: '2026-09-30T08:00:00+00:00',
            }),
          ]),
      } as Response),
    )
    renderPane()
    const row = await screen.findByTestId('chat-profile-row')
    const presence = row.querySelector('[data-testid="chat-profile-credential"]')
    expect(presence).not.toBeNull()
    expect(presence).toHaveAttribute('data-configured', 'true')
    // A glyph AND a word: presence is never colour alone, never a bare icon.
    expect(presence).toHaveTextContent('Credential set')
    expect(presence?.querySelector('[aria-hidden="true"]')?.textContent).toBe('✓')
    // The variable's name — the reference, which is safe — and when it was set.
    expect(presence?.querySelector('[data-testid="chat-profile-key-env"]')).toHaveTextContent(
      'OPENAI_API_KEY',
    )
    expect(presence).toHaveTextContent('last set 2026-09-30')
  })

  it('says "no credential" for a profile that has none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => payload([profile({ id: 'plain', api_key_env: '', api_key_set: false })]),
      } as Response),
    )
    renderPane()
    const row = await screen.findByTestId('chat-profile-row')
    const presence = row.querySelector('[data-testid="chat-profile-credential"]')
    expect(presence).toHaveAttribute('data-configured', 'false')
    expect(presence).toHaveTextContent('No credential')
  })

  it('makes no credential claim for a row that has none to describe', async () => {
    // A CLI row has no credential of its own, so the backend sends no presence
    // fields and the row must not invent a "No credential" badge for it.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => payload([profile({ id: 'codex', source: 'cli', namespace: 'cli' })]),
      } as Response),
    )
    renderPane()
    const row = await screen.findByTestId('chat-profile-row')
    expect(row.querySelector('[data-testid="chat-profile-credential"]')).toBeNull()
  })
})

describe('#1828 the payload cannot clear a credential by omission', () => {
  it('an empty env-name field sends no credential key at all', () => {
    // The client half of "an empty submit must not clear a stored secret". The
    // old code defaulted a blank field to `OPENAI_API_KEY`, which silently
    // repointed every profile whose operator had cleared it.
    const entry = buildLlmProfileUpsert({
        name: 'local', provider: 'anthropic', model: 'claude-sonnet-4-6', apiKeyEnv: '' })
    expect('api_key_env' in entry).toBe(false)
    expect('api_key_env' in buildLlmProfileUpsert({
        name: 'local', provider: 'openai', model: 'gpt-4o' })).toBe(false)
    expect(
      'api_key_env' in buildLlmProfileUpsert({
        name: 'local', provider: 'openai', model: 'gpt-4o', apiKeyEnv: '   ' }),
    ).toBe(false)
  })

  it('a typed env-name field sends exactly that reference', () => {
    const entry = buildLlmProfileUpsert({
        name: 'local',
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    })
    expect(entry.api_key_env).toBe('ANTHROPIC_API_KEY')
    // Never the vendor it used to default to.
    expect(JSON.stringify(entry)).not.toContain('OPENAI_API_KEY')
  })

  it('never carries a credential *value* in the payload', () => {
    const entry = buildLlmProfileUpsert({
        name: 'local',
      provider: 'openai',
      model: 'gpt-4o',
      apiKeyEnv: 'OPENAI_API_KEY',
    })
    expect(JSON.stringify(entry)).not.toMatch(/sk-/)
  })
})

describe('#1828 the add form shows presence for the profile it would overwrite', () => {
  it('re-saving an existing name opens the write-only face, not a fresh field', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () =>
          payload([
            profile({
              id: 'primary',
              api_key_env: 'OPENAI_API_KEY',
              api_key_set: true,
              api_key_set_at: '2026-09-30T08:00:00+00:00',
            }),
          ]),
      } as Response),
    )
    renderPane()
    await screen.findByTestId('chat-profile-row')
    const add = await screen.findByRole('button', { name: /Add LLM profile/i })
    const { default: userEvent } = await import('@testing-library/user-event')
    await userEvent.setup().click(add)
    const nameField = await screen.findByLabelText('Name')
    await waitFor(() => expect(screen.getByTestId('llm-profile-add-overlay')).toBeInTheDocument())
    // Naming the existing profile is a rotation, so the field must say so.
    const setter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )!.set!
    setter.call(nameField, 'primary')
    nameField.dispatchEvent(new Event('input', { bubbles: true }))
    await waitFor(() => {
      expect(screen.getByTestId('llm-profile-credential-configured')).toBeInTheDocument()
    })
    const configured = screen.getByTestId('llm-profile-credential-configured')
    expect(configured).toHaveTextContent('Configured')
    expect(configured).toHaveTextContent('OPENAI_API_KEY')
    expect(configured).toHaveTextContent('Last set 2026-09-30')
    // No input in the stored face: there is nowhere for a value to be.
    expect(document.querySelector('input[name="llm-profile-key-env"]')).toBeNull()
  })
})