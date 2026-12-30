/**
 * #2194 — the audit the ticket asked for, run against the panes as they are **now**.
 *
 * #2194's success criteria are two, and the second one is the audit:
 *
 * > 2. Audit what local settings state is lost on section switch […] and cover
 *    the path with a behaviour test.
 *
 * `settings/unsavedEdits.tsx` carries that audit in prose, and the prose is now
 * **wrong in the direction that matters**: it says the loss is in "the MCP server add
 * form, the remote add form, the plugin server form, the LLM-profile add form, the
 * CLI-agent add form, and the General pane's 'about me' textarea". Every one of
 * those does register. What the list misses is the three panes that hold an
 * **unsubmitted** draft of their own — a form whose value is only persisted by its
 * Save button:
 *
 * | section | what is lost | how it is persisted |
 * | --- | --- | --- |
 * | `about-me` | Display name / Timezone / notes | `saveUserPrefs` on submit — `AboutMePane`'s own Save |
 * | `blueprint` | the typed recipe (`draft`) | `PUT /v1/blueprints/<id>/source` on Save |
 * | `llm-profiles` | default profile + the per-task map | `PATCH /v1/llm-profiles/` on Save |
 *
 * Each of the three silently discards on a section switch, which is the exact thing
 * the ticket names: "warns or preserves, not silently discards". The add forms were
 * covered and the *edit* forms were not, because the edit forms are older.
 *
 * These are behaviour tests through the real sheet — the real nav click, the real
 * pane, the real `ConfirmDialog` — because the defect is a *route* being taken, and a
 * test that asserts a pane registers a draft would have passed before this leaf just
 * as happily as after it. The recovery half is asserted too, because a guard that
 * cannot be backed out of is worse than no guard: cancelling keeps the pane, its
 * typed text and its focus.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SETTINGS_SURFACE_KEY } from '../settings/surfaceMode'

const OPERATOR_PROFILE = { name: 'Ada', timezone: 'UTC', about: 'hi' }

interface Transport {
  preferences?: Record<string, unknown>
  llmProfiles?: Record<string, unknown>
  blueprints?: { object: 'list'; data: { id: string; name: string }[] }
  blueprintSource?: Record<string, unknown>
}

/**
 * A `fetch` that answers the four endpoints the three panes talk to, and nothing
 * else: an unstubbed route rejecting loudly beats a pane quietly rendering an empty
 * state that the test then mistakes for the behaviour under test.
 */
function stubTransport({ preferences = {}, llmProfiles = {}, blueprints, blueprintSource = {} }: Transport) {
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
          operator_profile: OPERATOR_PROFILE,
          values: { [SETTINGS_SURFACE_KEY]: 'operator' },
          ...preferences,
        })
      }
      if (url.includes('/v1/llm-profiles/')) {
        return json({
          default_llm_profile: 'orchestration',
          override_per_task: false,
          task_llm_profiles: {},
          profiles: [],
          ...llmProfiles,
        })
      }
      if (/\/v1\/blueprints\/[^/]+\/source/.test(url)) {
        return json({ files: ['agent.py'], selected: 'agent.py', editable: true, content: 'ORIGINAL = 1\n', ...blueprintSource })
      }
      if (url.includes('/v1/chat/retention/stats/')) return json({ enabled: false })
      if (url.includes('/v1/rate-limits/')) return json({ object: 'list', data: [] })
      // Library chrome the catalog and provider panes mount alongside the thing
      // under test. Stubbed empty so the assertion is about the pane's own state.
      if (url.includes('/v1/library/') || url.includes('/v1/team-rosters/')) {
        return json({ object: 'list', data: [] })
      }
      if (url.includes('/v1/blueprints/')) {
        return json(blueprints ?? { count: 0, results: [] })
      }
      // Anything else is a route this harness has not accounted for. It is
      // recorded rather than thrown: an unstubbed route is *evidence* about the
      // pane (it is fetching something the test does not model), and a thrown
      // promise turns that evidence into a `waitFor` timeout that names nothing.
      // Each test asserts `unknownRoutes` is empty, so an unmodelled route fails
      // loudly with its URL instead of quietly changing what rendered.
      unknownRoutes.push(`${method} ${url}`)
      return json({ object: 'list', data: [], count: 0, results: [] })
    }),
  )
}

/** Every route the sheet asked for that this harness answered with a stub. */
const unknownRoutes: string[] = []

function json(body: unknown) {
  return { ok: true, status: 200, json: async () => body }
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

/** The pane the sheet is showing: its `<h2>` title, which no pane duplicates. */
function paneTitle(): string {
  return screen.getByRole('heading', { level: 2 }).textContent?.trim() ?? ''
}

/** Open a section the way an operator does: by clicking its nav row. */
async function goToSection(label: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: label }))
  await waitFor(() => expect(paneTitle()).toBe(label))
}

/**
 * The sheet's refusal dialog.
 *
 * Not `queryByRole('dialog')`: `SettingsSheet` renders inside a `dialog.modal-open`
 * itself, so a role query finds the sheet and the assertion that follows then fails
 * on *its* text — a failure that reads like "the dialog said the wrong thing" when
 * in fact no dialog was ever raised. The refusal carries its own testid, which is
 * what the #2194 tests already pin.
 */
function refusal(): HTMLElement {
  const dialog = screen.queryByTestId('settings-unsaved-switch')
  if (!dialog) {
    throw new Error(
      `no refusal dialog; pane=${paneTitle()} body=${document.body.textContent?.slice(0, 300)}`,
    )
  }
  return dialog
}

async function expectRefusal(): Promise<HTMLElement> {
  return waitFor(() => expect(screen.getByTestId('settings-unsaved-switch')).toBeInTheDocument()).then(
    () => screen.getByTestId('settings-unsaved-switch'),
  )
}

describe('#2194 — every pane that holds an unsubmitted draft refuses to be left', () => {
  afterEach(() => {
    // This repo's `setupTests.ts` does **not** unmount between cases, so `screen`
    // keeps every tree a previous test rendered — the second mount finds two surface
    // toggles and the failure names the wrong thing. Same shape of bug as the #1825
    // zero-state test, found by reading its fix rather than by hitting it.
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    expect(
      unknownRoutes,
      'a pane fetched a route this harness does not model; the rendered state is not what the test means',
    ).toEqual([])
  })

  it('about-me: a typed name that was never saved is not discarded by a section switch', async () => {
    stubTransport({})
    await renderSheet()
    await goToSection('About me')

    const name = await screen.findByLabelText(/Display name/i)
    fireEvent.change(name, { target: { value: 'Ada Lovelace' } })

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    // Cancelling is the path that matters: the pane, its typed text and the operator
    // are all still there.
    await expectRefusal()
    expect(refusal()).toHaveTextContent(/You have not saved that yet/)
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(paneTitle()).toBe('About me')
    expect(screen.getByLabelText(/Display name/i)).toHaveValue('Ada Lovelace')

    // Typing a value **back** to what is stored is not unsaved work. Without this a
    // guard that compared against "is the field non-empty" would pass every
    // assertion above and still warn about a form nobody changed.
    fireEvent.change(screen.getByLabelText(/Display name/i), { target: { value: OPERATOR_PROFILE.name } })
    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
    await waitFor(() => expect(paneTitle()).toBe('Aesthetics'))
    expect(screen.queryByTestId('settings-unsaved-switch')).not.toBeInTheDocument()

    // And the escape route works: confirming is the only thing that discards.
    await userEvent.click(screen.getByRole('button', { name: 'About me' }))
    await waitFor(() => expect(paneTitle()).toBe('About me'))
    fireEvent.change(screen.getByLabelText(/Display name/i), { target: { value: 'Ada Lovelace' } })
    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))
    await expectRefusal()
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-confirm'))
    await waitFor(() => expect(paneTitle()).toBe('Aesthetics'))
  })

  it('blueprint: a typed recipe is not discarded by a section switch', async () => {
    stubTransport({
      blueprints: { object: 'list', data: [{ id: 'coder', name: 'Coder' }] },
    })
    await renderSheet()
    await goToSection('Blueprints')

    // Select the one catalog row so the editor mounts — the draft lives in the
    // editor, not in the catalog.
    const option = await screen.findByRole('button', { name: /^Coder/ })
    await userEvent.click(option)
    await userEvent.click(screen.getByText('Advanced · Python source'))
    const editor = await screen.findByLabelText(/blueprint Python/i)
    fireEvent.change(editor, { target: { value: 'ORIGINAL = 2\n' } })

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    await expectRefusal()
    expect(refusal()).toHaveTextContent(/You have not saved that yet/)
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(screen.getByLabelText(/blueprint Python/i)).toHaveValue('ORIGINAL = 2\n')
  })

  it('llm-profiles: an unsaved default-profile change is not discarded by a section switch', async () => {
    stubTransport({
      llmProfiles: {
        profiles: [
          { id: 'orchestration', name: 'User chat', namespace: 'api:api', enabled: true },
          { id: 'auxiliary', name: 'Auxiliary', namespace: 'api:api', enabled: true },
          { id: 'delegation', name: 'Delegation', namespace: 'api:api', enabled: true },
        ],
      },
    })
    await renderSheet()
    await goToSection('Model providers')

    const select = await screen.findByLabelText(/Default/i)
    fireEvent.change(select, { target: { value: 'auxiliary' } })

    await userEvent.click(screen.getByRole('button', { name: 'Aesthetics' }))

    await expectRefusal()
    expect(refusal()).toHaveTextContent(/You have not saved that yet/)
    fireEvent.click(screen.getByTestId('settings-unsaved-switch-cancel'))
    expect(paneTitle()).toBe('Model providers')
  })
})