/**
 * #1831 — the connection health pill, and what it refuses to say.
 *
 * The gap these pin
 * -----------------
 * The per-row verdict lived in a `useState` map inside the pane. It rendered the
 * probe's *own* wording — "Connected · 21ms" — and it was gone on reload. So the
 * operator had two bad options after a page refresh: press Test on everything
 * again, or read a green pill from this morning as a statement about now.
 *
 * What is asserted here
 * ---------------------
 * * the pill is the **server's** answer (`profile.health`), so it survives a
 *   reload and a re-render cannot invent one. A test that only checked the text
 *   would pass against the old ephemeral state, so each case below checks where
 *   the answer came from;
 * * five states, all distinct, and none of them claims the present tense;
 * * a stale verdict is not painted with the previous verdict's colour;
 * * "switched off" is configuration, not health — the verdict survives the toggle;
 * * one check of a connection never becomes a claim about a model row.
 *
 * Assertions are on rendered text, `data-state`, and which requests were sent.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '../../../DaisyUI'
import { LlmProfilesPane } from '../LlmProfilesPane'
import { VENDOR_CATALOG_FIXTURE } from '../../../../lib/__tests__/fixtures/vendorCatalog'
import { VendorCatalogProvider } from '../../../../lib/providerVendors'
import type { LlmProfile, LlmProfileHealth } from '../../../../lib/api'

const NOW = 1_760_000_000_000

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

/**
 * Two minutes before now, on the real clock.
 *
 * The pane measures its stamps against `Date.now()` when the list loads, so a
 * fixture stamped at a hard-coded epoch would render "516718m ago" and the test
 * would be asserting on arithmetic rather than on the verdict.
 */
const TWO_MIN_AGO = () => Date.now() - 120_000

function health(
  state: LlmProfileHealth['state'],
  extra: Partial<LlmProfileHealth> = {},
): LlmProfileHealth {
  return state === 'not_checked' ? { state } : { state, checked_at: TWO_MIN_AGO(), ...extra }
}

function catalogPayload(profiles: LlmProfile[], disabled: LlmProfile[] = []): Record<string, unknown> {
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

interface Call {
  url: string
  method: string
  body: unknown
}

/**
 * One stub for the vendor catalogue, the profiles list and the probe.
 *
 * `afterProbe` is the whole point: it lets a test decide what the server says
 * *after* a check, which is how "the pill comes from a re-read" is told apart
 * from "the pill echoes the probe response".
 */
function stubFetch(options: {
  answer?: (call: Call) => unknown
  afterProbe?: (call: Call) => unknown
}): { calls: Call[] } {
  const stub: Call[] = []
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method || 'GET').toUpperCase()
    let body: unknown = {}
    try {
      body = init?.body ? JSON.parse(String(init.body)) : {}
    } catch {
      body = {}
    }
    const call: Call = { url, method, body }
    stub.push(call)
    const json = (value: unknown, status = 200) =>
      ({ ok: status < 400, status, json: async () => value }) as Response
    if (url.includes('/v1/providers/catalog/')) return json(VENDOR_CATALOG_FIXTURE)
    if (url.includes('/v1/llm-profiles/test')) {
      const answer = options.afterProbe ?? options.answer
      return json(
        answer?.(call) ?? {
          object: 'llm_profile_probe',
          ok: true,
          latency_ms: 21,
          state: 'ok',
          checked_at: NOW,
          health_persisted: true,
        },
      )
    }
    const answer = options.answer
    if (answer && !url.includes('/v1/llm-profiles/')) return json(answer(call))
    return json(options.answer?.(call) ?? catalogPayload([]))
  })
  vi.stubGlobal('fetch', mock)
  return { calls: stub }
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

function pill(id: string): HTMLElement {
  return screen.getByTestId(`llm-profile-verdict-${id}`)
}

describe('LlmProfilesPane: the connection health pill', () => {
  it('renders a verdict the server stored, before anything is pressed', async () => {
    // The falsifier for the old ephemeral map: this row was never touched in
    // this session, so any text on it can only have come from the payload.
    stubFetch({
      answer: () =>
        catalogPayload([profile({ id: 'live', connection_id: 'live', health: health('ok') })]),
    })

    renderPane()

    const row = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => expect(row).toHaveAttribute('data-state', 'ok'))
    expect(row).toHaveTextContent(/last check succeeded/i)
    // Never the present tense, and always stamped with when it was measured.
    expect(row).not.toHaveTextContent(/connected/i)
    expect(row).toHaveTextContent(/2m ago/)
  })

  it('says "not checked yet" in neutral, never as good news', async () => {
    stubFetch({
      answer: () =>
        catalogPayload([profile({ id: 'live', connection_id: 'live', health: health('not_checked') })]),
    })

    renderPane()

    const row = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => expect(row).toHaveAttribute('data-state', 'not_checked'))
    expect(row).toHaveAttribute('data-tone', 'neutral')
    expect(row).toHaveTextContent(/not checked yet/i)
    expect(row).not.toHaveTextContent(/ago/i)
  })

  it('a failure names the reason code, not the raw provider text', async () => {
    stubFetch({
      answer: () =>
        catalogPayload([
          profile({
            id: 'live',
            connection_id: 'live',
            health: health('error', { reason: 'unreachable' }),
          }),
        ]),
    })

    renderPane()

    const row = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => expect(row).toHaveAttribute('data-state', 'error'))
    expect(row).toHaveTextContent(/last check failed/i)
    // The code went through the same hint table the add form uses.
    expect(row).toHaveTextContent(/could not reach host/i)
    expect(row).toHaveTextContent(/2m ago/)
  })

  it('a stale verdict keeps neither the previous wording nor the previous colour', async () => {
    stubFetch({
      answer: () =>
        catalogPayload([
          profile({ id: 'live', connection_id: 'live', health: health('stale') }),
        ]),
    })

    renderPane()

    const row = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => expect(row).toHaveAttribute('data-state', 'stale'))
    // This is the assertion that matters: an edited connection must not read as
    // the passing check that was taken against the configuration before the edit.
    expect(row).toHaveAttribute('data-tone', 'neutral')
    expect(row).not.toHaveTextContent(/succeeded/i)
    expect(row).toHaveTextContent(/connection changed/i)
    expect(row).toHaveTextContent(/2m ago/)
  })

  it('re-checks by re-reading the server, not by echoing the probe response', async () => {
    // The probe answers "unreachable", but the row the server then returns says
    // the connection is healthy. A pill that trusted the response would show the
    // failure; one that re-reads shows what is stored — which is what a reload
    // will show too.
    let probed = false
    stubFetch({
      answer: (call) => {
        if (call.url.includes('/v1/llm-profiles/') && probed) {
          return catalogPayload([
            profile({ id: 'live', connection_id: 'live', health: health('ok') }),
          ])
        }
        return catalogPayload([
          profile({ id: 'live', connection_id: 'live', health: health('not_checked') }),
        ])
      },
      afterProbe: (call) => {
        probed = true
        return {
          object: 'llm_profile_probe',
          ok: false,
          latency_ms: 4,
          error_class: 'unreachable',
          hint: 'could not reach host',
          state: 'error',
          checked_at: NOW,
          health_persisted: true,
          ...(call.body as Record<string, unknown>),
        }
      },
    })

    renderPane()

    const before = await screen.findByTestId('llm-profile-verdict-live')
    await waitFor(() => expect(before).toHaveAttribute('data-state', 'not_checked'))

    fireEvent.click(screen.getByTestId('llm-profile-test-live'))

    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-verdict-live')).toHaveAttribute('data-state', 'ok'),
    )
  })

  it('reports a check the server could not store instead of showing a green pill', async () => {
    // A write that failed must be visible. Otherwise the operator sees a verdict,
    // reloads, and finds "not checked yet" with no explanation.
    let probed = false
    stubFetch({
      answer: (call) => {
        if (call.url.includes('/v1/llm-profiles/') && probed) {
          return catalogPayload([
            profile({ id: 'live', connection_id: 'live', health: health('ok') }),
          ])
        }
        return catalogPayload([
          profile({ id: 'live', connection_id: 'live', health: health('not_checked') }),
        ])
      },
      afterProbe: () => {
        probed = true
        return {
          object: 'llm_profile_probe',
          ok: true,
          latency_ms: 21,
          state: 'ok',
          checked_at: NOW,
          health_persisted: false,
        }
      },
    })

    renderPane()

    await screen.findByTestId('llm-profile-test-live')
    fireEvent.click(screen.getByTestId('llm-profile-test-live'))

    expect(await screen.findByText(/not saved/i)).toBeInTheDocument()
  })

  it('a failed request leaves the stored verdict standing and says so', async () => {
    // A transport failure is not a provider that answered "no". Overwriting the
    // row with it would put two different facts in one place.
    stubFetch({
      answer: () =>
        catalogPayload([
          profile({ id: 'live', connection_id: 'live', health: health('ok') }),
        ]),
    })
    const mock = vi.spyOn(globalThis, 'fetch')

    renderPane()
    await screen.findByTestId('llm-profile-verdict-live')
    mock.mockImplementationOnce(async (input: RequestInfo | URL) => {
      if (String(input).includes('/v1/llm-profiles/test')) {
        throw new Error('network down')
      }
      return {
        ok: true,
        status: 200,
        json: async () =>
          catalogPayload([
            profile({ id: 'live', connection_id: 'live', health: health('ok') }),
          ]),
      } as Response
    })

    fireEvent.click(screen.getByTestId('llm-profile-test-live'))

    expect(await screen.findByText(/could not check/i)).toBeInTheDocument()
    expect(pill('live')).toHaveAttribute('data-state', 'ok')
    mock.mockRestore()
  })

  it('keeps the verdict on a connection the operator switched off', async () => {
    stubFetch({
      answer: () =>
        catalogPayload(
          [profile({ id: 'live', connection_id: 'live', health: health('ok') })],
          [profile({ id: 'off', connection_id: 'off', enabled: false, health: health('error', { reason: 'auth' }) })],
        ),
    })

    renderPane()

    const section = await screen.findByTestId('disabled-connections')
    const row = within(section).getByTestId('llm-profile-verdict-off')
    await waitFor(() => expect(row).toHaveAttribute('data-state', 'error'))
    expect(row).toHaveTextContent(/last check failed/i)
    // Same component as the enabled list, so the two cannot drift apart.
    expect(row).toHaveAttribute('data-tone', 'error')
  })

  it('says it is checking, and does not show the previous verdict meanwhile', async () => {
    // A check in flight must not leave the last answer on screen looking current.
    // Without this, "Checking" is a state nothing renders and a stale green pill
    // sits there for the whole round trip.
    // A holder rather than a `let`: TypeScript narrows a `let` that is only ever
    // assigned inside a callback down to `never` at the call site, and the test
    // would fail `tsc --noEmit` for a reason that has nothing to do with the pill.
    const gate: { release?: () => void } = {}
    stubFetch({
      answer: () =>
        catalogPayload([
          profile({ id: 'live', connection_id: 'live', health: health('error', { reason: 'auth' }) }),
        ]),
    })
    const mock = vi.spyOn(globalThis, 'fetch')
    mock.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes('/v1/llm-profiles/test')) {
        await new Promise<void>((resolve) => {
          gate.release = resolve
        })
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'llm_profile_probe',
            ok: true,
            latency_ms: 9,
            state: 'ok',
            checked_at: Date.now(),
            health_persisted: true,
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () =>
          catalogPayload([
            profile({
              id: 'live',
              connection_id: 'live',
              health: health('error', { reason: 'auth' }),
            }),
          ]),
      } as Response
    })

    renderPane()
    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-verdict-live')).toHaveAttribute('data-state', 'error'),
    )

    fireEvent.click(screen.getByTestId('llm-profile-test-live'))

    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-verdict-live')).toHaveAttribute(
        'data-state',
        'checking',
      ),
    )
    expect(screen.getByTestId('llm-profile-verdict-live')).toHaveTextContent(/checking/i)
    gate.release?.()
    await waitFor(() =>
      expect(screen.getByTestId('llm-profile-verdict-live')).not.toHaveAttribute(
        'data-state',
        'checking',
      ),
    )
    mock.mockRestore()
  })

  it('does not put a connection verdict on a model row', async () => {
    // One check of a connection cannot speak for the specific model id on another
    // row. The backend publishes no `health` for that row, and the client must
    // not fill one in from the connection — a second "Not checked yet" beside a
    // green pill would read as "this model is unchecked", which nobody measured.
    stubFetch({
      answer: () =>
        catalogPayload([
          profile({ id: 'acme', connection_id: 'acme', health: health('ok') }),
          profile({ id: 'acme/gpt-4o-mini', connection_id: 'acme', model: 'gpt-4o-mini' }),
        ]),
    })

    renderPane()

    const rows = await screen.findAllByTestId('llm-profile-verdict-acme')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toHaveAttribute('data-state', 'ok')
    // The model row has no verdict element at all, so there is nothing to read
    // the connection's answer off.
    expect(screen.queryByTestId('llm-profile-verdict-acme/gpt-4o-mini')).toBeNull()
    expect(screen.getAllByTestId(/llm-profile-verdict-/)).toHaveLength(1)
  })
})