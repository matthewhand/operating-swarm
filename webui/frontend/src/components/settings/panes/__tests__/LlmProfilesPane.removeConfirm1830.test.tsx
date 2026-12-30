/**
 * #1830 — removing an API provider profile asks first, and only asks once.
 *
 * Before this, the row had no remove control at all and the API had no DELETE:
 * a mistyped profile name was permanent. What these tests hold in place:
 *
 *  - Remove appears only where a record exists behind the id;
 *  - clicking it opens the dialog and sends nothing;
 *  - Cancel and Escape both leave the list untouched;
 *  - the destructive button is not the focused one on open;
 *  - the copy names the record, says what cannot be undone, and says the key
 *    survives — with no secret in it;
 *  - a profile something still references is locked, with the dependents named;
 *  - a 409 keeps the dialog open and shows the backend's list.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LlmProfilesPane } from '../LlmProfilesPane'
import { ToastProvider } from '../../../DaisyUI'

interface ProfileRow {
  id: string
  model?: string
  base_url?: string
  removable?: boolean
  /** `chat` (default) / `categorizer` — a System1 gate rather than a chat seat. */
  model_type?: string
  dependents?: { kind: string; ref: string; label: string }[]
}

function payload(rows: ProfileRow[], over: Record<string, unknown> = {}) {
  return {
    object: 'llm_profiles',
    profiles: rows.map((row) => ({
      object: 'llm_profile',
      source: 'config',
      namespace: 'api',
      model_type: 'chat',
      owned_by: 'openai',
      ...row,
    })),
    default_llm_profile: rows[0]?.id ?? 'default',
    default_is_auto: false,
    override_per_task: false,
    task_llm_profiles: {},
    auto_picks: {},
    warnings: [],
    routes: {},
    task_classes: ['orchestration'],
    model_types: ['chat', 'categorizer'],
    list_models_source: 'stub',
    cli_model_lists: [],
    ...over,
  }
}

const KEEP: ProfileRow = {
  id: 'keep-me',
  model: 'small',
  removable: true,
}
const TYPO: ProfileRow = {
  id: 'typo-prod',
  model: 'big',
  base_url: 'http://198.51.100.44/v1',
  removable: true,
}
// The backend publishes each profile's model id as its own catalog row. It has
// no record behind it, so it must not offer a Remove that can only 404.
const MODEL_ALIAS: ProfileRow = { id: 'big', model: 'big', removable: false }

const calls: { method: string; url: string }[] = []
let listedRows: ProfileRow[] = [KEEP, TYPO, MODEL_ALIAS]
let rowsAfterDelete: ProfileRow[] | null = null
let deleteResponse: { status: number; body: unknown } = { status: 200, body: {} }

/** One stub for the whole file: the row list and the DELETE outcome are
 *  variables, so a test sets what it needs before rendering rather than
 *  re-stubbing a query that has already been answered. */
function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ method, url })
      if (url.includes('/v1/rate-limits')) {
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }
      if (url.includes('/v1/llm-profiles') && method === 'DELETE') {
        const status = deleteResponse.status
        return {
          ok: status < 400,
          status,
          json: async () => deleteResponse.body,
        } as Response
      }
      if (url.includes('/v1/llm-profiles')) {
        return {
          ok: true,
          status: 200,
          json: async () => payload(rowsAfterDelete ?? listedRows),
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    }),
  )
}

function renderPane() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <LlmProfilesPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

const deletes = () => calls.filter((call) => call.method === 'DELETE')

async function openRemove(profileId: string) {
  const button = await screen.findByTestId(`llm-profile-remove-${profileId}`)
  const user = userEvent.setup()
  await user.click(button)
  return screen.findByRole('dialog')
}

describe('LlmProfilesPane: removing a profile confirms first', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    calls.length = 0
    listedRows = [KEEP, TYPO, MODEL_ALIAS]
    rowsAfterDelete = null
    deleteResponse = { status: 200, body: {} }
  })

  it('offers Remove on the profile record and not on its model-id row', async () => {
    stubFetch()
    renderPane()
    expect(await screen.findByTestId('llm-profile-remove-typo-prod')).toBeEnabled()
    // The alias row is a catalog entry, not a record.
    expect(screen.queryByTestId('llm-profile-remove-big')).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(deletes()).toEqual([])
  })

  it('clicking Remove opens the dialog and sends no request until confirmed', async () => {
    stubFetch()
    renderPane()
    const dialog = await openRemove('typo-prod')
    expect(dialog).toBeInTheDocument()
    expect(deletes()).toEqual([])
  })

  it('Cancel leaves the profile in place', async () => {
    stubFetch()
    renderPane()
    await openRemove('typo-prod')
    fireEvent.click(screen.getByTestId('llm-profile-remove-confirm-cancel'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(deletes()).toEqual([])
    expect(screen.getByTestId('llm-profile-remove-typo-prod')).toBeInTheDocument()
  })

  it('Escape leaves the profile in place', async () => {
    stubFetch()
    renderPane()
    await openRemove('typo-prod')
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(deletes()).toEqual([])
    expect(screen.getByTestId('llm-profile-remove-typo-prod')).toBeInTheDocument()
  })

  it('does not focus the destructive button on open', async () => {
    stubFetch()
    renderPane()
    await openRemove('typo-prod')
    expect(document.activeElement).toBe(
      screen.getByTestId('llm-profile-remove-confirm-cancel'),
    )
  })

  it('names the record, what cannot be undone, and what survives — with no secret', async () => {
    stubFetch()
    renderPane()
    const dialog = await openRemove('typo-prod')
    expect(
      within(dialog).getByRole('heading', { name: /Remove model provider "typo-prod"\?/ }),
    ).toBeInTheDocument()
    // The non-sensitive hint is what identifies the target: name + model + URL.
    expect(dialog).toHaveTextContent('big')
    expect(dialog).toHaveTextContent('http://198.51.100.44/v1')
    expect(dialog).toHaveTextContent(/cannot be undone/i)
    // …and the truth that stops the operator worrying about the wrong thing.
    expect(dialog).toHaveTextContent(/not.*deleted or rotated/i)
    expect(dialog).toHaveTextContent(/environment/i)
    // No credential is rendered to make any of this readable.
    expect(dialog).not.toHaveTextContent('${')
  })

  it('confirming deletes the record and the row goes away', async () => {
    stubFetch()
    renderPane()
    await openRemove('typo-prod')
    rowsAfterDelete = [KEEP, MODEL_ALIAS]
    fireEvent.click(screen.getByTestId('llm-profile-remove-confirm-confirm'))
    await waitFor(() => expect(screen.queryByTestId('llm-profile-remove-typo-prod')).toBeNull())
    expect(deletes()).toHaveLength(1)
    expect(deletes()[0].url).toContain('/v1/llm-profiles/typo-prod/')
    expect(screen.getByTestId('llm-profile-remove-keep-me')).toBeInTheDocument()
  })

  it('locks Remove on a referenced profile and names the dependents', async () => {
    listedRows = [
      {
        id: 'prod',
        model: 'big',
        removable: true,
        dependents: [
          {
            kind: 'default',
            ref: 'default_llm_profile',
            label: 'The stored default chat model',
          },
        ],
      },
    ]
    stubFetch()
    renderPane()
    const remove = await screen.findByTestId('llm-profile-remove-prod')
    expect(remove).toBeDisabled()
    expect(remove).toHaveAttribute('aria-disabled', 'true')
    expect(remove.getAttribute('title')).toMatch(/still in use by/i)
    expect(remove.getAttribute('title')).toContain('The stored default chat model')
  })

  it('a 409 keeps the dialog open and shows the list the backend sent', async () => {
    stubFetch()
    renderPane()
    const dialog = await openRemove('typo-prod')
    deleteResponse = {
      status: 409,
      body: {
        error: "LLM profile 'typo-prod' is still referenced by 2 configuration entries.",
        code: 'profile_in_use',
        dependents: [
          { kind: 'task_class', ref: 'auxiliary', label: 'Task class auxiliary' },
          { kind: 'seat', ref: 'bp-critic', label: 'Critic' },
        ],
      },
    }
    fireEvent.click(screen.getByTestId('llm-profile-remove-confirm-confirm'))
    const blocked = await screen.findByTestId('llm-profile-remove-confirm-blocked')
    expect(blocked).toHaveTextContent('Nothing was removed')
    expect(blocked).toHaveTextContent(/task class/i)
    expect(blocked).toHaveTextContent('Critic')
    // Still open, and the row is still there: a refusal is not a delete.
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.getByTestId('llm-profile-remove-typo-prod')).toBeInTheDocument()
    expect(dialog).toBeInTheDocument()
  })

  it('a System1 gate is removable too — the gate list is not the place a record hides', async () => {
    // A categorizer profile is an API provider profile with a different model
    // type. Leaving the gate list out of the confirm sweep would have kept the
    // permanent-record gap in the one list nobody thinks to check.
    listedRows = [{ id: 'gate', model: 'filter', removable: true, model_type: 'categorizer' }]
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('llm-profile-remove-gate'))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleName('Remove System1 gate "gate"?')
    expect(dialog).toHaveTextContent(/loses its gate/i)
    expect(deletes()).toEqual([])
    fireEvent.click(screen.getByTestId('llm-profile-remove-confirm-confirm'))
    await waitFor(() => expect(deletes()).toHaveLength(1))
    expect(deletes()[0].url).toContain('/v1/llm-profiles/gate/')
  })

  it('a failed delete reports in place and leaves the row', async () => {
    stubFetch()
    renderPane()
    await openRemove('typo-prod')
    deleteResponse = { status: 500, body: { error: 'failed to persist: disk full' } }
    fireEvent.click(screen.getByTestId('llm-profile-remove-confirm-confirm'))
    const failure = await screen.findByTestId('llm-profile-remove-confirm-error')
    expect(failure).toHaveTextContent('failed to persist: disk full')
    expect(screen.getByTestId('llm-profile-remove-typo-prod')).toBeInTheDocument()
  })
})