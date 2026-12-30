/**
 * #1829 — the connection-overview hub: a zero-state per card, and a real blurb.
 *
 * The gap these pin
 * -----------------
 * The hub rendered five cards whose counts could all be `0`, with one sentence
 * for all five and no way to start anything. A count of zero is not an empty
 * state: it does not say what belongs on that card, why an operator would want
 * it, or what to press next. So the same "Providers / Overview of every
 * configured execution backend" blurb was the only help available on a first
 * run, where help matters most.
 *
 * What is asserted here
 * ---------------------
 * * a card with nothing on it says **what goes here**, **why you would want it**
 *   and offers a named action that opens that card's own pane;
 * * a card with something on it keeps its count and gains a blurb that names its
 *   contents in human terms;
 * * groups follow "what am I connecting to?", not the config section;
 * * the zero-state action is a **real button with an accessible name**, a
 *   sibling of the card's own button rather than nested inside it — nested
 *   interactive elements are unreachable by pointer and ambiguous to a keyboard,
 *   and the hub is exactly where a first-run operator meets the settings tree;
 * * a first-run hub with nothing configured offers a next action on every card,
 *   so no card is a dead end.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ProvidersPane from './ProvidersPane'
import { fetchCliAgents } from '../lib/api'

vi.mock('../lib/api', () => ({
  fetchLlmProfiles: vi.fn(async () => ({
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
  })),
  fetchCliAgents: vi.fn(async () => ({
    clis: [],
    configured: [],
    discovered: ['grok', 'codex'],
    installed: ['grok', 'codex'],
  })),
  fetchRemotes: vi.fn(async () => ({ object: 'list', data: [] })),
  fetchCustomBlueprints: vi.fn(async () => ({ object: 'list', data: [] })),
}))

vi.mock('../lib/webgpuProvider', () => ({ isWebGpuProviderEnabled: () => false }))

vi.mock('./settings/kernel', () => ({ openSettingsSheet: vi.fn() }))

import { openSettingsSheet } from './settings/kernel'

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ProvidersPane />
    </QueryClientProvider>,
  )
}

/** Every hub card's action, so "no dead ends" is one assertion rather than five. */
const CARDS = [
  { id: 'api', section: 'llm-profiles' },
  { id: 'system1', section: 'llm-profiles' },
  { id: 'cli', section: 'cli-agents' },
  { id: 'remotes', section: 'remotes' },
  { id: 'blueprints', section: 'blueprint' },
] as const

describe('ProvidersPane (#1829): a zero-state per card', () => {
  it('offers at most three actions per empty card — the ceiling, asserted as a number', async () => {
    // #1825's bar is "empty state offers ≤3 clear next actions … — no wall of
    // advanced fields". The sibling test above proves each card *has* a CTA; nothing
    // proved there were not six of them, which is the wall the ceiling exists to
    // prevent. This counts them.
    //
    // Counted as **actionable controls inside the empty block**, not as buttons on the
    // card: a card also carries its own open control, and folding that in would make
    // the count a statement about the card chrome rather than about what a first-run
    // operator is being offered. `<a>` counts, because "read the docs" is one of the
    // three the ticket names and is not a button.
    renderPane()
    await screen.findByTestId('providers-card-api-empty')
    for (const card of CARDS) {
      const empty = await screen.findByTestId(`providers-card-${card.id}-empty`)
      const actions = empty.querySelectorAll('button, a[href]')
      expect(actions.length, `${card.id} offers ${actions.length} actions`).toBeLessThanOrEqual(3)
      expect(actions.length, `${card.id} offers no way forward`).toBeGreaterThan(0)
    }
  })

  it('says what each empty card holds, why, and offers one named action', async () => {
    renderPane()

    const api = await screen.findByTestId('providers-card-api-empty')
    expect(api).toHaveTextContent(/model provider/i)
    // "why you would want it", not a restatement of the title
    expect(api).toHaveTextContent(/until|routes|dispatch/i)

    const gate = await screen.findByTestId('providers-card-system1-empty')
    expect(gate).toHaveTextContent(/gate/i)

    const cli = await screen.findByTestId('providers-card-cli-empty')
    expect(cli).toHaveTextContent(/CLI/i)

    const remotes = await screen.findByTestId('providers-card-remotes-empty')
    expect(remotes).toHaveTextContent(/remote/i)

    const blueprints = await screen.findByTestId('providers-card-blueprints-empty')
    expect(blueprints).toHaveTextContent(/blueprint|workflow/i)
  })

  it('gives every empty card a button that opens that card pane', async () => {
    renderPane()

    for (const card of CARDS) {
      const cta = await screen.findByTestId(`providers-card-${card.id}-cta`)
      // A real button with an accessible name: not a div, not an icon alone.
      expect(cta.tagName).toBe('BUTTON')
      expect(cta.textContent?.trim().length ?? 0).toBeGreaterThan(0)
      fireEvent.click(cta)
      await waitFor(() =>
        expect(openSettingsSheet).toHaveBeenCalledWith({ section: card.section }),
      )
    }
  })

  it('never nests one button inside another, so both stay reachable', async () => {
    const { container } = renderPane()

    await screen.findByTestId('providers-card-api-empty')
    for (const card of CARDS) {
      const cta = screen.getByTestId(`providers-card-${card.id}-cta`)
      expect(cta.tagName).toBe('BUTTON')
      // `closest` includes the element itself, so start from its parent: what is
      // being asserted is that no *other* button wraps it.
      expect(cta.parentElement?.closest('button')).toBeNull()
      // The card's own open control is a sibling, not the CTA's parent.
      const own = screen.getByTestId(`providers-card-${card.id}`)
      expect(own.tagName).toBe('BUTTON')
      expect(own.contains(cta)).toBe(false)
      expect(cta.contains(own)).toBe(false)
    }
    expect(container.querySelector('button button')).toBeNull()
  })

  it('groups the cards by what the operator is connecting to', async () => {
    renderPane()

    const models = await screen.findByTestId('providers-group-models')
    expect(models).toHaveTextContent(/models/i)
    // A first-run operator reads down one column, so both model cards belong
    // together rather than one of them under a seat heading.
    expect(within(models).getByTestId('providers-card-api')).toBeInTheDocument()
    expect(within(models).getByTestId('providers-card-system1')).toBeInTheDocument()

    const seats = await screen.findByTestId('providers-group-seats')
    expect(within(seats).getByTestId('providers-card-cli')).toBeInTheDocument()
    expect(within(seats).getByTestId('providers-card-remotes')).toBeInTheDocument()
    // And a model card is not under the seats heading.
    expect(within(seats).queryByTestId('providers-card-api')).toBeNull()
  })

  it('gives a populated card a blurb naming its contents, and keeps its count', async () => {
    // Detection is not configuration, so the CLI card has three detected agents
    // and one configured: it is populated, and the blurb still explains what a
    // configured one is for.
    vi.mocked(fetchCliAgents).mockResolvedValue({
      clis: ['grok', 'codex'],
      configured: ['grok'],
      discovered: ['grok', 'codex', 'agy'],
      installed: ['grok', 'codex', 'agy'],
    } as never)
    renderPane()

    const cli = await screen.findByTestId('providers-card-cli')
    await waitFor(() => expect(cli).toHaveTextContent('3 detected'))
    expect(cli).toHaveTextContent('1 configured')
    expect(screen.getByTestId('providers-card-cli-blurb')).toHaveTextContent(/native agent/i)
    // A populated card keeps its count instead of claiming an empty state.
    expect(screen.queryByTestId('providers-card-cli-empty')).toBeNull()
  })

  it('calls a detected-but-unconfigured card an empty state', async () => {
    // Detection found three agents and none is configured — the case the count
    // line got wrong.
    //
    // The mock is set HERE rather than relying on the module-level default,
    // because this file has no `cleanup()` between cases, so `screen` keeps every
    // tree a previous test rendered. That made the assertion order-dependent in
    // the worst direction: the case above overrides `fetchCliAgents` with one
    // CONFIGURED agent, and if this case inherits it, there is no empty state to
    // find and the failure reads as "the pane is broken" rather than "the test
    // read the previous test's tree". Measured: replacing this card's copy with
    // nonsense did NOT make this assertion fail, which is what proved it was
    // matching a stale node.
    vi.mocked(fetchCliAgents).mockResolvedValue({
      clis: ['grok', 'codex'],
      configured: [],
      discovered: ['grok', 'codex', 'agy'],
      installed: ['grok', 'codex', 'agy'],
    } as never)
    const { unmount } = renderPane()

    const cli = await screen.findByTestId('providers-card-cli-empty')
    expect(cli).toHaveTextContent(/No CLI agent configured/i)
    expect(cli).toHaveTextContent(/does not make one usable/i)
    expect(screen.getByTestId('providers-card-cli-blurb')).toHaveTextContent(/native agent/i)
    // Detected-but-unconfigured is still an empty state, and the count line is
    // NOT shown as a measured number, because there is nothing configured to
    // count. The detection figure belongs in the sentence, not in a count.
    expect(screen.getByTestId('providers-card-cli')).not.toHaveTextContent(/configured/)
    unmount()
  })
})