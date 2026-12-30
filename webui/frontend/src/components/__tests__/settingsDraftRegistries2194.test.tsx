/**
 * #2194 — the rest of the audit. Four more panes, one more shape.
 *
 * `settingsUnsavedDrafts2194.test.tsx` covers the panes whose draft is a *typed
 * string* and whose Save is a form submit: about-me, blueprint, llm-profiles.
 * This file covers the four the audit in `settings/unsavedEdits.tsx` still did not
 * list, and they fail for two different reasons — which is why they are worth
 * their own file rather than four more cases in the other one:
 *
 * | section | draft | why the earlier audit missed it |
 * | --- | --- | --- |
 * | `image-gen` | base URL / model / key-env | reads as "provider settings", and every provider form already in the registry is an *add* form |
 * | `speech` | STT + TTS endpoints | two endpoints in one pane; the pane reads as configuration rather than a form |
 * | `sandboxes` | provider, timeout | the pane **has** its own `dirty` flag and an explicit "Unsaved changes" hint, so it looked handled — the flag is local and dies with the pane |
 * | `roles` | a typed role identifier in the create modal | the draft lives in a `Modal` nested inside the pane, so it is two levels below the registry and reads as a dialog, not a settings form |
 *
 * The `roles` one is the interesting shape: `CreateRoleModal` is mounted by
 * `AgentEditor` too, so it cannot register unconditionally — the same reason
 * `LlmProfileAddForm` takes an optional section. It is the *sheet* that names the
 * section, and the chat-side editor passes nothing.
 *
 * Every case here drives the **real sheet**: the real nav row, the real pane, the
 * real `ConfirmDialog`. A test that asserted "the pane calls the hook" would have
 * passed before this leaf exactly as happily as after it, because the defect is a
 * route being taken, not a function being called.
 *
 * `hostname` is deliberately absent. Its value lives in `SettingsSheetBody`'s own
 * `useState`, which is sheet-scope and therefore survives a section switch — so
 * there is nothing there to lose, and registering it would produce a dialog about
 * a field that is still on screen. That distinction is the whole reason the audit
 * reads the sheet instead of listing forms.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SETTINGS_SURFACE_KEY } from '../settings/surfaceMode'

const SANDBOX_SETTINGS = {
  provider: 'none',
  enable_sandbox_tools: false,
  timeout_seconds: 30,
  work_dir: '',
  dangerous_confirmed: false,
  inherit_env: false,
  auto_stop_interval: 15,
  sync_workspace: false,
  providers: [
    {
      id: 'none',
      label: 'None',
      description: 'Execution tools are not attached to any agent.',
    },
    {
      id: 'bare_metal',
      label: 'Bare metal host',
      description: 'Agents execute directly on this host with no isolation.',
      dangerous: true,
    },
  ],
}

const IMAGE_GEN_SETTINGS = {
  base_url: '',
  model: '',
  api_key_env: '',
  api_key_set: false,
  status: 'off',
  detail: 'Image generation is off.',
  avatars: {},
}

const SPEECH_SETTINGS = {
  object: 'speech',
  stt: {
    source: 'system',
    configured: false,
    base_url: '',
    model: '',
    api_key_env: '',
    api_key_set: false,
    status: 'system',
    detail: 'Using the browser/OS implementation.',
  },
  tts: {
    source: 'system',
    configured: false,
    base_url: '',
    model: '',
    api_key_env: '',
    api_key_set: false,
    status: 'system',
    detail: 'Using the browser/OS implementation.',
  },
}

const unknownRoutes: string[] = []

function json(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
}

/**
 * Only the routes these four panes actually read. An unmodelled route is recorded
 * and asserted empty, so a pane quietly fetching something this harness does not
 * model fails with its URL instead of changing what rendered.
 */
function stubTransport() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      if (url.includes('/login/')) return json({})
      if (url.includes('/v1/preferences/')) {
        return json({
          object: 'user_preferences',
          principal: 'p',
          guest: false,
          operator_profile: { name: 'Ada', timezone: 'UTC', about: '' },
          values: { [SETTINGS_SURFACE_KEY]: 'operator' },
        })
      }
      if (url.includes('/v1/image-gen/')) return json(IMAGE_GEN_SETTINGS)
      if (url.includes('/v1/speech/')) return json(SPEECH_SETTINGS)
      if (url.includes('/v1/settings/sandbox/')) return json(SANDBOX_SETTINGS)
      if (url.includes('/v1/roles/')) {
        return json({
          object: 'list',
          data: [
            { name: 'router', label: 'Router' },
            { name: 'worker', label: 'Worker' },
          ],
        })
      }
      if (url.includes('/v1/blueprints/custom/')) return json({ object: 'list', data: [] })
      if (url.includes('/v1/blueprints/')) return json({ count: 0, results: [], object: 'list', data: [] })
      if (url.includes('/team-rosters') || url.includes('/team_rosters')) {
        return json({ object: 'list', data: [] })
      }
      if (url.includes('/v1/llm-profiles/')) {
        return json({ default_llm_profile: '', override_per_task: false, task_llm_profiles: {}, profiles: [] })
      }
      if (url.includes('/v1/chat/retention/stats/')) return json({ enabled: false })
      if (url.includes('/v1/rate-limits/')) return json({ object: 'list', data: [] })
      if (url.includes('/v1/library/')) return json({ object: 'list', data: [] })
      unknownRoutes.push(`${method} ${url}`)
      return json({ object: 'list', data: [], count: 0, results: [] })
    }),
  )
}

async function renderSheet() {
  const { default: SettingsSheet } = await import('../SettingsSheet')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ToastProvider } = await import('../DaisyUI')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <SettingsSheet isOpen onClose={() => undefined} initialSurface="operator" />
      </ToastProvider>
    </QueryClientProvider>,
  )
  await screen.findByTestId('settings-surface-toggle')
}

function paneTitle(): string {
  return screen.getByRole('heading', { level: 2 }).textContent?.trim() ?? ''
}

async function goToSection(label: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: label }))
  await waitFor(() => expect(paneTitle()).toBe(label))
}

async function expectRefusal(): Promise<HTMLElement> {
  return waitFor(() =>
    expect(screen.getByTestId('settings-unsaved-switch')).toBeInTheDocument(),
  ).then(() => screen.getByTestId('settings-unsaved-switch'))
}

describe('#2194 — the four panes the audit had not reached', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    expect(
      unknownRoutes,
      'a pane fetched a route this harness does not model',
    ).toEqual([])
  })

  it('image-gen: a typed endpoint is not discarded by a section switch', async () => {
    stubTransport()
    await renderSheet()
    await goToSection('Image generation')

    const baseUrl = await screen.findByLabelText('Base URL')
    fireEvent.change(baseUrl, { target: { value: 'https://images.internal/v1' } })

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    const refusal = await expectRefusal()
    expect(refusal).toHaveTextContent(/You have not saved that yet/)
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(paneTitle()).toBe('Image generation')
    expect(screen.getByLabelText('Base URL')).toHaveValue('https://images.internal/v1')
  })

  it('speech: a typed read-aloud endpoint is not discarded by a section switch', async () => {
    stubTransport()
    await renderSheet()
    await goToSection('Speech')

    await screen.findByTestId('speech-tts-status')
    expect(screen.queryByLabelText('TTS base URL')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('TTS source'), { target: { value: 'custom' } })
    const ttsUrl = await screen.findByLabelText('TTS base URL')
    fireEvent.change(ttsUrl, { target: { value: 'https://voice.internal/v1' } })

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    await expectRefusal()
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(paneTitle()).toBe('Speech')
    expect(screen.getByLabelText('TTS base URL')).toHaveValue('https://voice.internal/v1')
  })

  it('sandboxes: the pane already says "Unsaved changes", so leaving must warn too', async () => {
    stubTransport()
    await renderSheet()
    await goToSection('Sandboxes')

    // The pane's own hint is the precondition: this pane has been telling the
    // operator it holds unsaved work for a long time, and the sheet was throwing
    // that work away without a word.
    const timeout = await screen.findByTestId('sandbox-timeout-input')
    fireEvent.change(timeout, { target: { value: '90' } })
    await waitFor(() =>
      expect(screen.getByTestId('sandbox-dirty-hint')).toHaveTextContent('Unsaved changes'),
    )

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    await expectRefusal()
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(paneTitle()).toBe('Sandboxes')
    expect(screen.getByTestId('sandbox-timeout-input')).toHaveValue(90)
  })

  it('roles: a typed role identifier in the create modal is not discarded either', async () => {
    stubTransport()
    await renderSheet()
    await goToSection('Roles')

    await userEvent.click(screen.getByTestId('create-role-open-btn'))
    const slug = await screen.findByLabelText(/Role Identifier/i)
    fireEvent.change(slug, { target: { value: 'auditor' } })

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    await expectRefusal()
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(paneTitle()).toBe('Roles')
    // Still open, still holding the text: a refusal that also tore down the form
    // would be a warning, not a guard.
    expect(screen.getByLabelText(/Role Identifier/i)).toHaveValue('auditor')
  })

  it('an untouched one of these panes still switches with no dialog', async () => {
    // The other half of the contract. A guard that fires on "this pane was opened"
    // rather than on "this pane holds work" would pass every case above.
    stubTransport()
    await renderSheet()
    await goToSection('Image generation')
    await screen.findByLabelText('Base URL')

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
    await waitFor(() => expect(paneTitle()).toBe('Aesthetics'))
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()

    await goToSection('Sandboxes')
    await screen.findByTestId('sandbox-timeout-input')
    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
    await waitFor(() => expect(paneTitle()).toBe('Aesthetics'))
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()
  })
})
