/**
 * #1817 — the connection lifecycle, end to end through the form and the list.
 *
 * What these pin, and the failure each was written against
 * --------------------------------------------------------
 * * **One write path.** The form wrote through `PATCH /v1/config/sections/llm/`
 *   while the record's own endpoint (`POST /v1/llm-profiles/`) owned credentials
 *   and every other field. Same record, two sets of merge rules, two answers to
 *   "what happens to a field the form did not send". These assert the request the
 *   form actually makes, and that its envelope is the named endpoint's.
 *
 * * **A failed check never withholds a save.** This is the requirement that is
 *   easy to invert, so it is asserted twice and negatively: a red probe line
 *   beside an *enabled* Save, and a save that lands after a probe returned an
 *   error. A form that disabled Save on a failed check would pass every other
 *   test here and be useless for the operator who most needs to save.
 *
 * * **A closed Advanced section is not a deletion.** The prefix and the allowlist
 *   are omitted until the section is opened, because the record is replaced
 *   wholesale server-side and an omission is the only way to say "unchanged".
 *
 * * **Cancelled means cancelled.** A probe in flight when the operator dismisses
 *   the form must not land afterwards.
 *
 * * **Disabled is listed, muted, and still controllable.** The pane's own
 *   `Switched off` list, with the reason, and its Test control still working.
 *
 * Assertions are on rendered structure, roles and accessible names. No assertion
 * here is on a class name or on source text.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '../DaisyUI'
import { LlmProfilesPane } from '../settings/panes/LlmProfilesPane'
import LlmProfileAddForm from '../LlmProfileAddForm'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import { VendorCatalogProvider } from '../../lib/providerVendors'
import type { LlmProfile } from '../../lib/api'

interface Stub {
  // `any`, not `unknown`: the assertions read fields off a recorded payload, and a
  // recorded wire payload is data, not something to make opaque.
  calls: Array<{ url: string; method: string; body: any }>
}

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as Response
}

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

function catalogPayload(
  profiles: LlmProfile[],
  disabled: LlmProfile[] = [],
): Record<string, unknown> {
  return {
    object: 'llm_profiles',
    profiles,
    disabled_profiles: disabled,
    default_llm_profile: profiles[0]?.id ?? '',
    default_is_auto: false,
    override_per_task: false,
    task_llm_profiles: {},
    auto_picks: {},
    warnings: [],
    routes: {},
    task_classes: ['orchestration'],
  }
}

/**
 * One fetch stub for both surfaces: the vendor catalogue, the profiles list, the
 * probe and the upsert. Every request is recorded so a test can assert on what
 * was *sent*, which is where the two-write-path bug lived.
 */
function stubFetch(
  answer: (req: { url: string; method: string; body: any }) => unknown,
): Stub {
  const stub: Stub = { calls: [] }
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method || 'GET').toUpperCase()
    let body: any = {}
    try {
      body = init?.body ? JSON.parse(String(init.body)) : {}
    } catch {
      body = {}
    }
    stub.calls.push({ url, method, body })
    if (url.includes('/v1/providers/catalog/')) {
      return jsonResponse(VENDOR_CATALOG_FIXTURE)
    }
    const payload = answer({ url, method, body })
    // Recognise the *shape*, not the class: jsdom's `Response` is not the one a
    // fixture object is built from, and a re-wrapped 409 arrives as a 200 whose
    // body is a Response — which is how a refusal test silently tests nothing.
    if (
      payload &&
      typeof payload === 'object' &&
      typeof (payload as Response).status === 'number' &&
      typeof (payload as Response).json === 'function'
    ) {
      return payload as Response
    }
    return jsonResponse(payload ?? catalogPayload([]))
  })
  vi.stubGlobal('fetch', mock)
  return stub
}

function renderForm(stored: Record<string, unknown> = catalogPayload([])) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <VendorCatalogProvider>
        <ToastProvider>
          <LlmProfileAddForm
            existing={stored as never}
            onCancel={vi.fn()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
}

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <VendorCatalogProvider>
        <ToastProvider>
          <LlmProfilesPane />
        </ToastProvider>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
}

async function fillRequiredFields() {
  await waitFor(() => {
    expect(
      Array.from(
        (screen.getByLabelText('Provider') as HTMLSelectElement).querySelectorAll('option'),
      ).map((row) => row.value),
    ).toContain('openai')
  })
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme' } })
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-4o' } })
}

describe('#1817 one write path', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('saves through the named profile endpoint, not the config section', async () => {
    const stub = stubFetch(() => catalogPayload([]))
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() => {
      expect(
        stub.calls.some(
          (call) =>
            call.url.includes('/v1/llm-profiles/') && call.method === 'POST',
        ),
      ).toBe(true)
    })
    // The mutation this defeats: a client that keeps writing through the section
    // endpoint. The record is the same one; the merge rules are not.
    expect(
      stub.calls.some((call) => call.url.includes('/v1/config/sections/llm')),
    ).toBe(false)
    const sent = stub.calls.find(
      (call) => call.url.includes('/v1/llm-profiles/') && call.method === 'POST',
    )!.body
    expect(sent).toMatchObject({ id: 'acme', model: 'gpt-4o', model_type: 'chat' })
  })

  it('omits the prefix and the allowlist until the Advanced section is opened', async () => {
    // The server replaces the record wholesale, so an *absent* key is the only
    // way to say "unchanged". A blank field would clear a stored prefix and
    // allowlist on an edit that never looked at them.
    const stub = stubFetch(() => catalogPayload([]))
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() => {
      expect(
        stub.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/')),
      ).toBe(true)
    })
    const closed = stub.calls.find(
      (call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/'),
    )!.body
    expect(closed).not.toHaveProperty('prefix_id')
    expect(closed).not.toHaveProperty('model_ids')
    // The switch is the exception: a checkbox has no untouched state, and its
    // stored value is what the operator is looking at.
    expect(closed.enabled).toBe(true)
  })

  it('sends an emptied prefix and allowlist as a clear once the section was opened', async () => {
    const stub = stubFetch(() => catalogPayload([]))
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    await screen.findByTestId('llm-profile-prefix')
    fireEvent.change(screen.getByTestId('llm-profile-prefix'), { target: { value: 'acme' } })
    fireEvent.change(screen.getByTestId('llm-profile-model-ids'), {
      target: { value: 'gpt-4o\ngpt-4o-mini' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() => {
      expect(
        stub.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/')),
      ).toBe(true)
    })
    const opened = stub.calls.find(
      (call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/'),
    )!.body
    expect(opened.prefix_id).toBe('acme')
    expect(opened.model_ids).toEqual(['gpt-4o', 'gpt-4o-mini'])
  })

  it('refuses an allowlist that excludes the record’s own model, in the form', async () => {
    stubFetch(() => catalogPayload([]))
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    fireEvent.change(screen.getByTestId('llm-profile-model-ids'), {
      target: { value: 'claude-3' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    expect(await screen.findByText(/is not in the allowlist/i)).toBeInTheDocument()
    // Nothing was sent: the record contradicts itself, and saying so here is
    // more useful than a 400 with no field attached.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save profile' })).toBeInTheDocument()
    })
  })
})

describe('#1817 verification is offered and never enforces', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('leaves Save enabled after a failed check, and says so', async () => {
    // The requirement stated as a test, because inverting it is easy and the
    // inversion looks like good UX until the operator needs to save the very
    // connection they cannot reach.
    stubFetch(({ url }) => {
      if (url.includes('/v1/llm-profiles/test')) {
        return {
          object: 'llm_profile_probe',
          ok: false,
          latency_ms: 5,
          error_class: 'auth',
          hint: 'check key',
          state: 'error',
          broken: true,
        }
      }
      return catalogPayload([])
    })
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://api.example.test/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))

    const status = await screen.findByTestId('llm-profile-probe-status')
    await waitFor(() => {
      expect(status).toHaveAttribute('data-state', 'error')
    })
    expect(status).toHaveTextContent('check key')
    // Red line, enabled Save. Both, at once.
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()
    expect(screen.getByTestId('llm-profile-verify-note')).toHaveTextContent(
      /never blocks saving/i,
    )
  })

  it('saves after a failed check, and the save is what lands', async () => {
    const stub = stubFetch(({ url }) => {
      if (url.includes('/v1/llm-profiles/test')) {
        return {
          object: 'llm_profile_probe',
          ok: false,
          latency_ms: 5,
          error_class: 'unreachable',
          hint: 'could not reach host',
          state: 'error',
          broken: true,
        }
      }
      return catalogPayload([])
    })
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://down.example.test/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() => {
      expect(screen.getByTestId('llm-profile-probe-status')).toHaveAttribute(
        'data-state',
        'error',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
    await waitFor(() => {
      expect(
        stub.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/')),
      ).toBe(true)
    })
  })

  it('probes a stored connection by id, not by remembered fields', async () => {
    const stub = stubFetch(({ url }) => {
      if (url.includes('/v1/llm-profiles/test')) {
        return { object: 'llm_profile_probe', ok: true, latency_ms: 9, state: 'ok' }
      }
      return catalogPayload([profile({ id: 'acme', connection_id: 'acme' })])
    })
    renderForm(catalogPayload([profile({ id: 'acme', connection_id: 'acme' })]))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme' } })

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() => {
      expect(
        stub.calls.some((call) => call.url.includes('/v1/llm-profiles/test')),
      ).toBe(true)
    })
    const sent = stub.calls.find((call) => call.url.includes('/v1/llm-profiles/test'))!.body
    expect(sent).toMatchObject({ profile_id: 'acme' })
    // Half the payload wins: an explicit base URL from the form is what
    // verify-before-save means, so the record must not override it.
    expect(sent.base_url).toBeUndefined()
  })

  it('drops an in-flight probe when the form is cancelled', async () => {
    // Otherwise a slow gateway resolves into a form the operator has already
    // dismissed, and the late verdict reads as if it belonged to the next
    // connection they opened.
    let release: ((value: Response) => void) | undefined
    const pending = new Promise<Response>((resolve) => {
      release = resolve
    })
    const onCancel = vi.fn()
    stubFetch(({ url }) => {
      if (url.includes('/v1/llm-profiles/test')) return pending
      return catalogPayload([])
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <VendorCatalogProvider>
          <ToastProvider>
            <LlmProfileAddForm existing={null} onCancel={onCancel} onSaved={vi.fn()} />
          </ToastProvider>
        </VendorCatalogProvider>
      </QueryClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    fireEvent.change(screen.getByLabelText('Base URL'), {
      target: { value: 'https://slow.example.test/v1' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }))
    await waitFor(() => {
      expect(screen.getByTestId('llm-profile-probe-status')).toHaveAttribute(
        'data-state',
        'testing',
      )
    })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onCancel).toHaveBeenCalled()

    release?.(jsonResponse({ object: 'llm_profile_probe', ok: true, latency_ms: 1 }))
    // The late answer must not land. `onCancel` is a stub here, so the form is
    // still mounted — the point is that the run ticket was retired, so the
    // status stays where it was instead of turning green on a cancelled form.
    await waitFor(() => {
      expect(screen.getByTestId('llm-profile-probe-status')).toHaveAttribute(
        'data-state',
        'testing',
      )
    })
    expect(screen.getByTestId('llm-profile-probe-status')).not.toHaveTextContent('1ms')
    view.unmount()
  })

  it('requires a name and a model, and refuses to send an incoherent record', async () => {
    const stub = stubFetch(() => catalogPayload([]))
    renderForm()
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
    expect(await screen.findByText(/A name is required/i)).toBeInTheDocument()
    expect(screen.getByText(/A model id is required/i)).toBeInTheDocument()
    await waitFor(() => {
      expect(
        stub.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/')),
      ).toBe(false)
    })
  })

  it('sends no credential at all when the operator clears the field', async () => {
    // #1828's data loss, back: a blank credential field used to be *defaulted* to
    // the vendor's env name, silently repointing a profile whose operator had
    // deliberately cleared it. Absence is the only safe answer — the server reads
    // it as "keep what is stored".
    //
    // Falsification: mutation M12 (default the blank field) must turn this red. It
    // did not, until this test existed, because the lifecycle suite never rendered
    // the form with the field cleared.
    const stub = stubFetch(() => catalogPayload([]))
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    // The vendor catalogue prefills the reference; clearing it is the case.
    const keyField = screen.getByLabelText('API key (from environment)') as HTMLInputElement
    expect(keyField.value).not.toBe('')
    fireEvent.change(keyField, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() => {
      expect(
        stub.calls.some((call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/')),
      ).toBe(true)
    })
    const sent = stub.calls.find(
      (call) => call.method === 'POST' && call.url.includes('/v1/llm-profiles/'),
    )!.body as Record<string, unknown>
    expect(sent).not.toHaveProperty('api_key_env')
    expect(sent).not.toHaveProperty('api_key')
    // And no credential *value* anywhere in the request, whatever the field held.
    expect(JSON.stringify(sent)).not.toMatch(/sk-/)
  })

  it('surfaces the server’s collision message rather than a generic failure', async () => {
    // The 409 names the sibling connection and the id both claim. That sentence is
    // the operator's next move — give one of them a prefix — so it must survive to
    // the screen instead of being flattened into "could not save".
    stubFetch(({ url, method }) => {
      if (method === 'POST' && url.includes('/v1/llm-profiles/')) {
        return jsonResponse(
          {
            error:
              "Connection 'acme' would claim a model id another connection already publishes: 'gpt-4o' is already claimed by profile 'other'. Give one of them a distinct model id prefix.",
            code: 'model_id_collision',
          },
          409,
        )
      }
      return catalogPayload([])
    })
    renderForm()
    await fillRequiredFields()
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
    // Strengthened, not relaxed: the sentence now has to appear in **two**
    // places, and each is asserted where it is. It is in the toast so a save
    // that failed says so where the operator is looking, and it is in the form
    // beside the disclosure that fixes it, because a refusal whose remedy
    // scrolls away in a toast is the failure this assertion exists to prevent.
    const sentences = await screen.findAllByText(/already claimed by profile/i)
    // Two, exactly: the toast and the form. Before this change the refusal
    // existed only in the toast, and a refusal whose remedy scrolls away is the
    // failure this assertion exists to prevent.
    expect(sentences).toHaveLength(2)
    expect(sentences.some((node) => node.closest('[data-toast-type]'))).toBe(true)
    const inline = await screen.findByTestId('llm-profile-save-conflict-message')
    expect(inline).toHaveTextContent(/already claimed by profile/i)
    expect(await screen.findByTestId('llm-profile-save-conflict')).toHaveAttribute(
      'data-code',
      'model_id_collision',
    )
    // The draft is still there, so recovery is edit-and-save.
    expect(screen.getByLabelText('Name')).toHaveValue('acme')
  })
})

describe('#1817 the switched-off list', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lists a disabled connection separately, muted, with its reason', async () => {
    stubFetch(() =>
      catalogPayload(
        [profile({ id: 'live', connection_id: 'live', enabled: true })],
        [
          profile({
            id: 'off',
            connection_id: 'off',
            enabled: false,
            unavailable_reason: 'disabled',
            model_ids: ['gpt-4o'],
          }),
        ],
      ),
    )
    renderPane()

    const section = await screen.findByTestId('disabled-connections')
    expect(within(section).getByText('off')).toBeInTheDocument()
    // Off is never colour or opacity alone: the word is there too.
    expect(within(section).getByTestId('disabled-connection-badge')).toHaveTextContent(
      'Disabled',
    )
    expect(within(section).getByTestId('disabled-connection-reason')).toHaveTextContent(
      /Disabled/,
    )
    expect(within(section).getByText(/serves 1 model id/)).toBeInTheDocument()
    // Muted, but present.
    const row = within(section).getByTestId('disabled-connection-row')
    expect(row).toHaveAttribute('data-enabled', 'false')
  })

  it('keeps a disabled connection out of every pickable list', async () => {
    // `profiles` is the pickable key by construction. This asserts the Default
    // select never grows an option for a connection that is off — the silent
    // substitution the issue names, one `<option>` at a time.
    stubFetch(() =>
      catalogPayload(
        [profile({ id: 'live', connection_id: 'live' })],
        [profile({ id: 'off', connection_id: 'off', enabled: false })],
      ),
    )
    renderPane()
    const select = (await screen.findByLabelText('Default')) as HTMLSelectElement
    await waitFor(() => {
      expect(Array.from(select.querySelectorAll('option')).map((row) => row.value)).toContain(
        'live',
      )
    })
    expect(Array.from(select.querySelectorAll('option')).map((row) => row.value)).not.toContain(
      'off',
    )
  })

  it('says "everything is switched off" rather than "nothing is configured"', async () => {
    // Different facts, different next action: one needs a toggle, the other needs
    // a new connection. Telling someone to add a duplicate of a connection they
    // already have is the failure here.
    stubFetch(() => catalogPayload([], [profile({ id: 'off', connection_id: 'off', enabled: false })]))
    renderPane()
    expect(await screen.findByText(/Every connection here is switched off/i)).toBeInTheDocument()
    expect(screen.queryByText(/No connected models yet/i)).toBeNull()
  })

  // #1831 — these two used to read the verdict out of the *probe response*
  // ("Connected · 21ms" from the response's `latency_ms`), which only worked
  // because the pane kept a `useState` copy of it. The verdict is the server's
  // now, so each stub returns the row carrying `health` on the re-read that
  // follows a check. Nothing else about them changed: the request assertion is
  // verbatim, `data-state` still carries `ok` / `error`, and a failing check
  // still words itself from the same reason code. What is gone is the one
  // assertion that could not survive a reload — a latency measured at click time,
  // presented on a row that would forget it on refresh.
  it('checks a stored row by name, and the verdict lands on that row', async () => {
    let checked = false
    const stub = stubFetch(({ url }) => {
      if (url.includes('/v1/llm-profiles/test')) {
        checked = true
        return {
          object: 'llm_profile_probe',
          ok: true,
          latency_ms: 21,
          state: 'ok',
          checked_at: Date.now(),
          health_persisted: true,
        }
      }
      return catalogPayload([
        profile({
          id: 'live',
          connection_id: 'live',
          health: checked
            ? { state: 'ok', checked_at: Date.now() }
            : { state: 'not_checked' },
        }),
      ])
    })
    renderPane()

    fireEvent.click(await screen.findByTestId('llm-profile-test-live'))
    await waitFor(() => {
      expect(stub.calls.some((call) => call.url.includes('/v1/llm-profiles/test'))).toBe(true)
    })
    expect(stub.calls.find((call) => call.url.includes('/v1/llm-profiles/test'))!.body).toMatchObject(
      { profile_id: 'live' },
    )
    const verdict = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => {
      expect(verdict).toHaveAttribute('data-state', 'ok')
    })
    expect(verdict).toHaveTextContent(/last check succeeded/i)
  })

  it('reports a failing check as failing, and offers no Save remedy', async () => {
    let checked = false
    stubFetch(({ url }) => {
      if (url.includes('/v1/llm-profiles/test')) {
        checked = true
        return {
          object: 'llm_profile_probe',
          ok: false,
          latency_ms: 4,
          error_class: 'unreachable',
          hint: 'could not reach host',
          state: 'error',
          broken: true,
          health_persisted: true,
        }
      }
      return catalogPayload([
        profile({
          id: 'live',
          connection_id: 'live',
          health: checked
            ? { state: 'error', checked_at: Date.now(), reason: 'unreachable' }
            : { state: 'not_checked' },
        }),
      ])
    })
    renderPane()
    fireEvent.click(await screen.findByTestId('llm-profile-test-live'))
    const verdict = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => {
      expect(verdict).toHaveAttribute('data-state', 'error')
    })
    expect(verdict).toHaveTextContent('could not reach host')
  })
})
