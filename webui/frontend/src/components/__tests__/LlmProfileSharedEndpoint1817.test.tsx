/**
 * #1817 — one gateway can serve several connections, and the server owns the
 * only identity that must not collide.
 *
 * The gap these pin
 * -----------------
 * The add/edit form refused a save whenever *any* other connection shared the
 * base URL. That is not a rule the owner has: `llm_connection_policy` publishes
 * `<prefix><model>` per connection and refuses only a **catalog id** collision
 * (409 `model_id_collision`). A second credential for the same vendor, a second
 * model behind one gateway, or a staging host beside production are all
 * configurations the operator is expected to make — and the form's own message
 * even said "give them distinct model id prefixes so both stay selectable",
 * while the code never looked at a prefix. URL equality is not identity, so the
 * refusal blocked records the server accepts and did nothing about the one
 * collision that is real.
 *
 * What is asserted here
 * ---------------------
 * * two connections on one gateway, with distinct prefixes, are **saveable** —
 *   Save is enabled and the payload goes out;
 * * the shared endpoint is *reported*, non-blocking, naming the sibling
 *   connection and the way out;
 * * the **server's** 409 is what stops a real collision, and it stops it in the
 *   form: the reason is stated, the disclosure holding the prefix opens, and the
 *   draft survives so recovery is edit-and-save rather than retype;
 * * a shared endpoint is not reported when the connection is editing itself.
 *
 * These are behavioural assertions on the rendered gate, not on the copy: each
 * one fails if the refusal comes back.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import LlmProfileAddForm from '../LlmProfileAddForm'
import { ToastProvider } from '../DaisyUI'
import { VendorCatalogProvider } from '../../lib/providerVendors'
import { ApiError, upsertLlmProfile } from '../../lib/api'
import { VENDOR_CATALOG_FIXTURE } from '../../lib/__tests__/fixtures/vendorCatalog'
import type { LlmProfile, LlmProfilesSettings } from '../../lib/api'

vi.mock('../../lib/api', async (importOriginal) => ({
  // `ApiError` is the real class on purpose: the refusal is classified by its
  // wire shape, so a test that invented its own error object would prove nothing
  // about what the server actually delivers.
  ...(await importOriginal<typeof import('../../lib/api')>()),
  upsertLlmProfile: vi.fn(),
  testLlmProfile: vi.fn(async () => ({ ok: true, hint: '', models: [] })),
}))

const GATEWAY = 'https://gateway.example/v1'

function profile(overrides: Partial<LlmProfile> & { id: string }): LlmProfile {
  return {
    object: 'llm_profile',
    source: 'config',
    namespace: 'api',
    owned_by: 'openai',
    model_type: 'chat',
    model: 'gpt-4o',
    base_url: GATEWAY,
    ...overrides,
  }
}

function settings(profiles: LlmProfile[]): LlmProfilesSettings {
  return {
    object: 'llm_profiles',
    profiles,
    disabled_profiles: [],
    default_llm_profile: profiles[0]?.id ?? '',
    default_is_auto: false,
    override_per_task: false,
    task_llm_profiles: {},
    auto_picks: {},
    warnings: [],
    routes: {},
    task_classes: [],
  } as unknown as LlmProfilesSettings
}

function renderForm(existing: LlmProfilesSettings, editing: LlmProfile | null = null) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <VendorCatalogProvider>
        <ToastProvider>
          <LlmProfileAddForm
            existing={existing}
            editing={editing}
            onCancel={vi.fn()}
            onSaved={vi.fn()}
          />
        </ToastProvider>
      </VendorCatalogProvider>
    </QueryClientProvider>,
  )
}

function fillGatewayPair() {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme-us' } })
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-4o' } })
  if (!screen.queryByTestId('llm-profile-add-advanced')) {
    fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
  }
  fireEvent.change(screen.getByTestId('llm-profile-base'), { target: { value: GATEWAY } })
}

describe('#1817 a shared gateway endpoint is not a refusal', () => {
  beforeEach(() => {
    // The form's vendor axis is a real query against the real catalogue, so the
    // "does this vendor publish an endpoint?" advisory is exercised against the
    // catalogue rather than against an absent fetch.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/v1/providers/catalog/')) {
          return {
            ok: true,
            status: 200,
            json: async () => VENDOR_CATALOG_FIXTURE,
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response
      }),
    )
    vi.mocked(upsertLlmProfile).mockReset()
    vi.mocked(upsertLlmProfile).mockResolvedValue(settings([]) as never)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('lets a second connection on the same gateway save, and sends the payload', async () => {
    const existing = settings([
      profile({ id: 'acme-eu', connection_id: 'acme-eu', prefix: 'acme-eu/' }),
    ])
    renderForm(existing)
    fillGatewayPair()

    // The sibling is named, so the operator knows what they are about to share
    // an endpoint with…
    const notice = await screen.findByTestId('llm-profile-base-shared')
    expect(notice).toHaveTextContent('acme-eu')
    expect(notice).toHaveAttribute('data-blocking', 'false')
    // …and it is a status, not an alert: nothing here demands an action.
    expect(notice).toHaveAttribute('role', 'status')

    // …and Save is not withheld. This is the assertion the old refusal broke.
    const save = screen.getByRole('button', { name: 'Save profile' })
    expect(save).toBeEnabled()

    fireEvent.click(save)
    await waitFor(() => expect(upsertLlmProfile).toHaveBeenCalledTimes(1))
    const body = vi.mocked(upsertLlmProfile).mock.calls[0][0]
    expect(body.base_url).toBe(GATEWAY)
    expect(body.id).toBe('acme-us')
  })

  it('says nothing about a shared endpoint when the connection is editing itself', async () => {
    const existing = settings([
      profile({ id: 'acme-eu', connection_id: 'acme-eu', prefix: 'acme-eu/' }),
    ])
    renderForm(existing, profile({ id: 'acme-eu', connection_id: 'acme-eu', prefix: 'acme-eu/' }))
    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-form-heading')).toHaveTextContent('Edit acme-eu'),
    )
    expect(screen.queryByTestId('llm-profile-base-shared')).toBeNull()
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()
  })

  it("lets the server's 409 stop a real collision, in the form, with the draft intact", async () => {
    vi.mocked(upsertLlmProfile).mockRejectedValue(
      new ApiError(
        409,
        "Connection 'acme-us' would claim a model id another connection already publishes: " +
          "'gpt-4o' is already claimed by profile 'acme-eu'. Give one of them a distinct model id prefix.",
        { code: 'model_id_collision' },
      ),
    )
    const existing = settings([profile({ id: 'acme-eu', connection_id: 'acme-eu' })])
    renderForm(existing)
    fillGatewayPair()

    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
    await waitFor(() => expect(upsertLlmProfile).toHaveBeenCalledTimes(1))

    // The refusal is in the form, with the server's own sentence.
    const conflict = await screen.findByTestId('llm-profile-save-conflict')
    expect(conflict).toHaveAttribute('data-code', 'model_id_collision')
    expect(conflict).toHaveTextContent('already claimed by profile')
    // The remedy lives in a disclosure, so the disclosure is open — a refusal
    // whose fix is hidden reads as a broken button.
    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-add-advanced')).toBeInTheDocument(),
    )
    expect(screen.getByTestId('llm-profile-prefix')).toBeInTheDocument()
    // And the draft survived, so recovery is edit-and-save.
    expect(screen.getByLabelText('Name')).toHaveValue('acme-us')
    expect(screen.getByTestId('llm-profile-base')).toHaveValue(GATEWAY)
  })

  it('attaches a bad prefix refusal to the prefix field, not to a toast', async () => {
    vi.mocked(upsertLlmProfile).mockRejectedValue(
      new ApiError(400, 'Model id prefix must be 64 characters or fewer.', {
        code: 'bad_prefix',
      }),
    )
    renderForm(settings([]))
    fillGatewayPair()
    fireEvent.change(screen.getByTestId('llm-profile-prefix'), { target: { value: 'acme' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))

    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-prefix-error')).toHaveTextContent(
        '64 characters or fewer',
      ),
    )
    // A second save is possible: nothing disabled the button.
    expect(screen.getByRole('button', { name: 'Save profile' })).toBeEnabled()
  })

  it('names the published model id, so a shared gateway is not mistaken for a shared row', async () => {
    renderForm(settings([profile({ id: 'acme-eu', connection_id: 'acme-eu' })]))
    fillGatewayPair()
    fireEvent.change(screen.getByTestId('llm-profile-prefix'), { target: { value: 'acme-us' } })
    // The hint shows the id this record publishes — the thing that has to differ.
    expect(screen.getByTestId('llm-profile-prefix-hint')).toHaveTextContent('acme-us/gpt-4o')
  })

  it('refuses a prefix the server would refuse, before any request', async () => {
    renderForm(settings([]))
    fillGatewayPair()
    fireEvent.change(screen.getByTestId('llm-profile-prefix'), {
      target: { value: '${ACME_PREFIX}' },
    })

    expect(await screen.findByTestId('llm-profile-prefix-error')).toHaveTextContent(
      /environment variable/i,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }))
    await waitFor(() => expect(screen.getByTestId('llm-profile-prefix-error')).toBeInTheDocument())
    expect(upsertLlmProfile).not.toHaveBeenCalled()
  })

  it('says nothing about a missing endpoint for a vendor that publishes one', async () => {
    // The catalogue the harness serves publishes `default_base_url` for every
    // vendor it declares, so an empty field really does inherit something. A
    // warning here would be the form crying wolf on every ordinary record.
    renderForm(settings([]))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme' } })
    if (!screen.queryByTestId('llm-profile-add-advanced')) {
      fireEvent.click(screen.getByTestId('llm-profile-technical-details-toggle'))
    }
    // Settled: the catalogue query has resolved into the context, so this
    // asserts the real answer rather than the in-flight empty catalogue.
    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-base-hint')).toBeInTheDocument(),
    )
    expect(screen.queryByTestId('llm-profile-base-missing')).toBeNull()
    expect(screen.getByTestId('llm-profile-base-hint')).toHaveTextContent(/catalogue publishes/i)
  })

  it('names the vendor that publishes no endpoint, once the catalogue has answered', async () => {
    // The positive half, driven through the real render: a provider the
    // catalogue publishes *without* a `default_base_url` has no documented
    // default to inherit, and the old hint claimed one unconditionally.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/v1/providers/catalog/')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ...VENDOR_CATALOG_FIXTURE,
              vendors: VENDOR_CATALOG_FIXTURE.vendors.map((vendor) =>
                vendor.key === 'openai' ? { ...vendor, default_base_url: '' } : vendor,
              ),
            }),
          } as Response
        }
        return { ok: true, status: 200, json: async () => ({}) } as Response
      }),
    )
    renderForm(settings([]))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'acme' } })
    const notice = await screen.findByTestId('llm-profile-base-missing')
    expect(notice).toHaveTextContent('OpenAI does not publish one')
    // Advisory, not a refusal: the field is not marked invalid, and the copy
    // states the uncertainty rather than resolving it.
    expect(screen.getByTestId('llm-profile-base')).not.toHaveAttribute('aria-invalid', 'true')
    expect(notice).toHaveTextContent(/client library supplies its own default/)
  })
})