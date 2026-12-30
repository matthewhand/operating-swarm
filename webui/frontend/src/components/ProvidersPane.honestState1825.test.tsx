/**
 * #1825 — the hub must not claim "you have none" when it has not finished asking.
 *
 * The delta this ticket recorded on 2026-10-02, still true until now
 * ---------------------------------------------------------------------------
 * "`ProvidersPane.tsx:29–44` converts missing query data into zero counts without
 * separately showing loading/error states."
 *
 * Every count in that pane was `data?.x ?? 0`, and `count === 0` is what selects
 * the zero-state. So a query that was still loading and a query that FAILED both
 * produced `0`, and the operator read *"No model provider connected. … Connect a
 * model provider."* That message is a claim about their configuration, and it
 * names an action to take. Following it fixes nothing, because the actual state
 * was that the pane had not finished asking or that the request errored.
 *
 * On a first run this is the worst place to be confidently wrong: it is the
 * screen where help matters most, and the operator's first act is to obey the
 * instruction they were given.
 *
 * What is asserted
 * ----------------
 * * a **loading** query shows no count and no zero-state, because a `0` that was
 *   never measured is not a measurement;
 * * an **errored** query says so, bounded to *this request* — never "the backend
 *   is down", which is a claim about a service this pane never reached;
 * * an unreadable card offers **no call to action**, because there is nothing to
 *   configure your way out of;
 * * the empty state still appears the moment the answer genuinely arrives empty,
 *   so the #1829 zero-state work is not regressed by being made honest;
 * * each card's note comes from the query that produced **that card's own
 *   count**, so a CLI failure cannot caption the API card.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ProvidersPane from './ProvidersPane'
import { fetchCliAgents, fetchLlmProfiles, fetchRemotes } from '../lib/api'

vi.mock('../lib/api', () => ({
  fetchLlmProfiles: vi.fn(),
  fetchCliAgents: vi.fn(),
  fetchRemotes: vi.fn(),
  fetchCustomBlueprints: vi.fn(async () => ({ object: 'list', data: [] })),
}))
vi.mock('../lib/webgpuProvider', () => ({ isWebGpuProviderEnabled: () => false }))
vi.mock('./settings/kernel', () => ({ openSettingsSheet: vi.fn() }))

const EMPTY_PROFILES = {
  object: 'llm_profiles',
  profiles: [],
  disabled_profiles: [],
  default_llm_profile: '',
  default_is_auto: true,
  override_per_task: false,
  task_llm_profiles: {},
  auto_picks: {},
  warnings: [],
  routes: {},
  task_classes: [],
  model_types: ['chat', 'categorizer'],
}

const CLI_OK = {
  clis: [],
  configured: [],
  discovered: ['grok', 'codex'],
  installed: ['grok', 'codex'],
}

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(
    <QueryClientProvider client={client}>
      <ProvidersPane />
    </QueryClientProvider>,
  )
  return { ...view, client }
}

afterEach(() => {
  vi.mocked(fetchLlmProfiles).mockReset()
  vi.mocked(fetchCliAgents).mockReset()
  vi.mocked(fetchRemotes).mockReset()
})

describe('#1825 — the hub distinguishes "you have none" from "we could not ask"', () => {
  it('shows neither a count nor an empty state while a list is still loading', async () => {
    // A promise that never settles is the honest way to hold the pane in its
    // loading state; a resolved-once promise would race the first paint.
    vi.mocked(fetchLlmProfiles).mockReturnValue(new Promise(() => undefined) as never)
    vi.mocked(fetchCliAgents).mockResolvedValue(CLI_OK as never)
    vi.mocked(fetchRemotes).mockResolvedValue({ object: 'list', data: [] } as never)
    const { unmount } = renderPane()

    const card = await screen.findByTestId('providers-card-api')
    await waitFor(() =>
      expect(screen.getByTestId('providers-card-api-unreadable')).toHaveTextContent(/still loading/i),
    )
    // The count line is withheld rather than shown as a `0` nobody measured.
    expect(card).not.toHaveTextContent('0 chat profiles')
    // And no zero-state, so nobody is told to connect something already connected.
    expect(screen.queryByTestId('providers-card-api-empty')).toBeNull()
    // A pane still loading offers no action to take.
    expect(screen.queryByTestId('providers-card-api-cta')).toBeNull()
    unmount()
  })

  it('says a failed list could not be read, and offers no action', async () => {
    vi.mocked(fetchLlmProfiles).mockRejectedValue(new Error('503 from the profiles endpoint') as never)
    vi.mocked(fetchCliAgents).mockResolvedValue(CLI_OK as never)
    vi.mocked(fetchRemotes).mockResolvedValue({ object: 'list', data: [] } as never)
    const { unmount } = renderPane()

    const note = await screen.findByTestId('providers-card-api-unreadable')
    await waitFor(() => expect(note).toHaveTextContent(/could not read/i))
    // The endpoint's own words, so the operator can match it against a log.
    expect(note).toHaveTextContent(/503 from the profiles endpoint/)
    // Bounded to THIS request: not "the backend is down".
    expect(note).not.toHaveTextContent(/backend is down|server is down|unreachable/i)
    // No zero-state and no CTA — there is nothing to configure your way out of.
    expect(screen.queryByTestId('providers-card-api-empty')).toBeNull()
    expect(screen.queryByTestId('providers-card-api-cta')).toBeNull()
    unmount()
  })

  it('still shows the real empty state once the answer arrives empty', async () => {
    // The #1829 zero-state work, unchanged: this is the case it was written for.
    vi.mocked(fetchLlmProfiles).mockResolvedValue(EMPTY_PROFILES as never)
    vi.mocked(fetchCliAgents).mockResolvedValue(CLI_OK as never)
    vi.mocked(fetchRemotes).mockResolvedValue({ object: 'list', data: [] } as never)
    const { unmount } = renderPane()

    const empty = await screen.findByTestId('providers-card-api-empty')
    expect(empty).toHaveTextContent(/no model provider connected/i)
    expect(screen.getByTestId('providers-card-api-cta')).toBeInTheDocument()
    expect(screen.queryByTestId('providers-card-api-unreadable')).toBeNull()
    unmount()
  })

  it('shows a real count when the answer arrives populated', async () => {
    vi.mocked(fetchLlmProfiles).mockResolvedValue({
      ...EMPTY_PROFILES,
      profiles: [{ id: 'p1', source: 'config', connection_id: 'p1', model: 'gpt-5', base_url: 'https://x/v1' }],
    } as never)
    vi.mocked(fetchCliAgents).mockResolvedValue({
      ...CLI_OK,
      configured: ['grok'],
      discovered: ['grok', 'codex'],
      installed: ['grok', 'codex'],
    } as never)
    vi.mocked(fetchRemotes).mockResolvedValue({ object: 'list', data: [] } as never)
    const { unmount } = renderPane()

    const card = await screen.findByTestId('providers-card-api')
    await waitFor(() => expect(card).toHaveTextContent('1 API connection'))
    expect(screen.queryByTestId('providers-card-api-empty')).toBeNull()
    expect(screen.queryByTestId('providers-card-api-unreadable')).toBeNull()
    unmount()
  })

  it('a failing list captions only its own card', async () => {
    // The gate is per-card and per-query. If the note were computed once for the
    // pane, a CLI failure would caption the API card too, and the operator would
    // go looking for a provider problem that is actually a CLI-discovery problem.
    vi.mocked(fetchLlmProfiles).mockResolvedValue(EMPTY_PROFILES as never)
    vi.mocked(fetchCliAgents).mockRejectedValue(new Error('cli list unavailable') as never)
    vi.mocked(fetchRemotes).mockResolvedValue({ object: 'list', data: [] } as never)
    const { unmount } = renderPane()

    await screen.findByTestId('providers-card-cli-unreadable')
    await waitFor(() =>
      expect(screen.getByTestId('providers-card-cli-unreadable')).toHaveTextContent(/cli list unavailable/),
    )
    // The API card answered fine, so it shows its own honest state.
    expect(screen.getByTestId('providers-card-api-empty')).toBeInTheDocument()
    expect(screen.queryByTestId('providers-card-api-unreadable')).toBeNull()
    expect(screen.queryByTestId('providers-card-remotes-unreadable')).toBeNull()
    unmount()
  })
})
