/**
 * #1829 — the model-provider pane: vendor groups, honest rows, one entry point,
 * and empty states that are not the same state.
 *
 * The gaps these pin
 * ------------------
 * * the list was **flat**, so six connections to two vendors read as six
 *   unrelated things and there was no count a reader could check;
 * * a row stated its id and model but not **what it is for** — no endpoint, no
 *   derived request URL, no brand mark;
 * * the only edit path was retyping the profile into the add form, and a stored
 *   profile had **no edit control at all** on its row;
 * * `Default`, the per-task map and the override switch were **always** expanded
 *   above the list they change, so the list an operator came for was pushed
 *   below four controls they did not;
 * * "nothing configured yet" and "your filter matched nothing" were the same
 *   copy, which is the bug that sends someone to add a connection they already
 *   have.
 *
 * What is asserted
 * ----------------
 * * one header per vendor from the **shared registry**, with its brand mark and
 *   a count, and the namespace firewall visible in the grouping;
 * * a row states the endpoint, the derived request URL, credential presence and
 *   the server's last check — on the row, not only inside a form;
 * * `Edit` on a row opens the **same form and the same write** as `Add`;
 * * the defaults/bindings block is a real, keyboard-operable disclosure that
 *   starts closed, with its children still mounted;
 * * a query that matches nothing says so and offers to clear the query, and does
 *   **not** offer to add a connection.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '../../../DaisyUI'
import { LlmProfilesPane } from '../LlmProfilesPane'
import { VENDOR_CATALOG_FIXTURE } from '../../../../lib/__tests__/fixtures/vendorCatalog'
import { VendorCatalogProvider } from '../../../../lib/providerVendors'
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

function payload(profiles: LlmProfile[], extra: Record<string, unknown> = {}): Record<string, unknown> {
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
    task_classes: ['orchestration'],
    model_types: ['chat', 'categorizer'],
    ...extra,
  }
}

interface Call {
  url: string
  method: string
  body: unknown
}

function stub(profiles: LlmProfile[], extra: Record<string, unknown> = {}): Call[] {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method || 'GET').toUpperCase()
      let body: unknown = {}
      try {
        body = init?.body ? JSON.parse(String(init.body)) : {}
      } catch {
        body = {}
      }
      calls.push({ url, method, body })
      const json = (value: unknown, status = 200) =>
        ({ ok: status < 400, status, json: async () => value }) as Response
      if (url.includes('/v1/providers/catalog/')) return json(VENDOR_CATALOG_FIXTURE)
      if (url.includes('/v1/llm-profiles/test')) {
        return json({ object: 'llm_profile_probe', ok: true, latency_ms: 12, state: 'ok' })
      }
      return json(payload(profiles, extra))
    }),
  )
  return calls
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

/**
 * Unmount between tests and drop the fetch stub.
 *
 * `cleanup` is the load-bearing half. React Query refetches on mount, so a pane
 * from an earlier test can still be replacing its own DOM while the next test
 * holds a reference to a node that has just been detached — and a `within(stale
 * node)` query then silently answers about a tree that is no longer on screen.
 * That is not hypothetical: an earlier revision of this file scoped its queries
 * to a captured row and passed the "the row has an Edit button" check against a
 * detached subtree.
 */
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/**
 * The Edit control for one row, resolved **fresh** from the document.
 *
 * Re-queried per call rather than captured: the pane refetches, React reconciles,
 * and the node a test holds across an `await` can already be detached. Asking the
 * document for the control at the moment it is used is the only way the click
 * lands on the tree the operator is actually looking at.
 */
function editControl(id: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`edit ${id}`, 'i') })
}

describe('LlmProfilesPane (#1829): vendor groups', () => {
  it('groups rows under the registry vendor, with a brand mark and a count', async () => {
    stub([
      profile({ id: 'openai-main', owned_by: 'openai', model: 'gpt-4o', connection_id: 'openai-main' }),
      profile({ id: 'openai-mini', owned_by: 'openai', model: 'gpt-4o-mini', connection_id: 'openai-mini' }),
      profile({ id: 'mistral-large', owned_by: 'mistral', model: 'mistral-large-latest' }),
    ])
    renderPane()

    const openai = await screen.findByTestId('llm-provider-group-openai')
    expect(within(openai).getByTestId('llm-provider-group-label')).toHaveTextContent('OpenAI')
    expect(within(openai).getByTestId('llm-provider-group-count')).toHaveTextContent('2')
    // The brand mark is the registry's glyph key, stamped for CSS and tests.
    expect(openai.querySelector('[data-provider-icon="openai"]')).not.toBeNull()

    const mistral = screen.getByTestId('llm-provider-group-mistral')
    expect(within(mistral).getByTestId('llm-provider-group-count')).toHaveTextContent('1')
    expect(within(mistral).getByTestId('llm-provider-group-label')).toHaveTextContent('Mistral')

    // Every row is inside exactly one group, and no row is dropped by grouping.
    expect(screen.getAllByTestId('chat-profile-row')).toHaveLength(3)
  })

  it('keeps a CLI row out of the vendor group its model id would suggest', async () => {
    stub([
      profile({ id: 'api-anthropic', owned_by: 'anthropic' }),
      profile({ id: 'claude-sonnet', source: 'cli', namespace: 'cli', owned_by: 'anthropic' }),
    ])
    renderPane()

    await screen.findByTestId('llm-provider-group-anthropic')
    expect(
      within(screen.getByTestId('llm-provider-group-anthropic')).getAllByTestId('chat-profile-row'),
    ).toHaveLength(1)
    const cliGroup = screen.getByTestId('llm-provider-group-namespace-cli')
    expect(within(cliGroup).getByTestId('llm-provider-group-label')).toHaveTextContent('CLI runtimes')
    expect(within(cliGroup).getAllByTestId('chat-profile-row')).toHaveLength(1)
  })
})

describe('Model provider catalogue inventory', () => {
  it('keeps the full inventory searchable while mounting only expanded result batches', async () => {
    const models = Array.from({ length: 446 }, (_, index) => `codex-model-${index}`)
    stub([
      profile({ id: 'api-one', connection_id: 'api-one', owned_by: 'openai' }),
      profile({ id: 'api-one/alias', connection_id: 'api-one', owned_by: 'openai', model: 'upstream-alias' }),
      profile({ id: 'codex', source: 'cli', owned_by: 'codex', namespace: 'cli' }),
      ...models.map((id) => profile({ id, source: 'list_models', owned_by: 'codex', namespace: 'cli' })),
    ], {
      list_models_source: 'req44',
      cli_model_lists: [{ cli: 'codex', models }, { cli: 'pi', models: [models[445]] }],
    })
    renderPane()

    const count = await screen.findByTestId('llm-profile-search-count')
    expect(count).toHaveTextContent('1 API connection')
    expect(count).toHaveTextContent('1 configured CLI runtime')
    expect(count).toHaveTextContent('448 catalogue entries')
    expect(screen.queryAllByTestId('llm-catalogue-model')).toHaveLength(0)
    expect(screen.getAllByTestId('chat-profile-row')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: /codex model catalogue/i }))
    expect(screen.getAllByTestId('llm-catalogue-model')).toHaveLength(12)
    fireEvent.click(screen.getByRole('button', { name: /show more/i }))
    expect(screen.getAllByTestId('llm-catalogue-model')).toHaveLength(24)

    fireEvent.change(screen.getByTestId('llm-profile-search'), { target: { value: 'codex-model-445' } })
    expect(screen.getAllByTestId('llm-catalogue-model')).toHaveLength(2)
    expect(screen.getByRole('button', { name: /pi model catalogue/i })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('llm-profile-search-count')).toHaveTextContent('2 of 450 entries')
  })
})

describe('LlmProfilesPane (#1829): a row states what it is for', () => {
  it('shows the endpoint, the derived request URL and credential presence on the row', async () => {
    stub([
      profile({
        id: 'openai-main',
        owned_by: 'openai',
        model: 'gpt-4o',
        base_url: 'https://api.openai.com/v1',
        connection_id: 'openai-main',
        api_key_env: 'OPENAI_API_KEY',
        api_key_set: true,
      }),
    ])
    renderPane()

    const row = await screen.findByTestId('chat-profile-row')
    expect(row).toHaveTextContent('https://api.openai.com/v1')
    // The derived endpoint tells the operator what the connection is *for*
    // without a docs lookup.
    expect(row).toHaveTextContent('https://api.openai.com/v1/chat/completions')
    expect(within(row).getByTestId('chat-profile-credential')).toHaveTextContent('Credential set')
    // The raw id stays secondary mono text, never the only thing on the row.
    expect(within(row).getByTestId('chat-profile-id')).toHaveClass('font-mono')
  })

  it('does not invent a request URL for a connection with no stored endpoint', async () => {
    stub([profile({ id: 'no-endpoint', owned_by: 'ollama', model: 'llama3', connection_id: 'no-endpoint' })])
    renderPane()

    const row = await screen.findByTestId('chat-profile-row')
    expect(row).not.toHaveTextContent('/chat/completions')
    expect(within(row).getByTestId('chat-profile-endpoint-unknown')).toHaveTextContent(
      /vendor default|no endpoint|cannot derive/i,
    )
  })
})

describe('LlmProfilesPane (#1829): one entry point for create and edit', () => {
  it('Edit on a row opens the same form, prefilled, and writes the same record', async () => {
    // `removable: true` is the backend's own statement that a stored record
    // exists behind this id. Edit is gated on the same flag as Remove, because it
    // is gated on the same fact: the extra catalog rows a connection publishes
    // per model id have no record, and an Edit there could only 404.
    const calls = stub([
      profile({
        id: 'openai-main',
        owned_by: 'openai',
        model: 'gpt-4o',
        base_url: 'https://api.openai.com/v1',
        connection_id: 'openai-main',
        model_ids: ['gpt-4o', 'gpt-4o-mini'],
        removable: true,
      }),
    ])
    renderPane()

    await screen.findByTestId('chat-profile-row')
    // The control is looked up on the document, not inside a captured row: the
    // pane refetches and React reconciles, so a node held across an `await` can
    // already be detached, and a click on it lands on nothing.
    fireEvent.click(editControl('openai-main'))

    // The same overlay the add path uses — one form, one write API.
    const overlay = await screen.findByTestId('llm-profile-add-overlay')
    expect(within(overlay).getByLabelText('Name')).toHaveValue('openai-main')
    expect(within(overlay).getByLabelText('Model')).toHaveValue('gpt-4o')
    expect(within(overlay).getByLabelText('Base URL')).toHaveValue('https://api.openai.com/v1')

    // `gpt-4o-mini`, not a brand-new id: the stored connection serves
    // `[gpt-4o, gpt-4o-mini]` and the form refuses a model outside its own
    // allowlist, so a save here is a *change inside* the connection rather than a
    // new upstream id. That refusal is asserted separately below.
    fireEvent.change(within(overlay).getByLabelText('Model'), { target: { value: 'gpt-4o-mini' } })
    fireEvent.click(within(overlay).getByRole('button', { name: /save profile/i }))

    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.url.includes('/v1/llm-profiles/') && call.method === 'POST',
        ),
      ).toBe(true),
    )
    const upsert = calls.find(
      (call) => call.url.includes('/v1/llm-profiles/') && call.method === 'POST',
    )
    // One record, one id — an edit is not a second profile under a new name.
    expect(upsert?.body).toMatchObject({ id: 'openai-main', model: 'gpt-4o-mini' })
    // And the allowlist is sent as the array the endpoint takes, because the
    // edit path opened Technical details' content rather than clearing it.
    expect(upsert?.body).toMatchObject({ model_ids: ['gpt-4o', 'gpt-4o-mini'] })
  })

  it('refuses to save an edit whose model its own allowlist excludes', async () => {
    const calls = stub([
      profile({
        id: 'openai-main',
        owned_by: 'openai',
        model: 'gpt-4o',
        connection_id: 'openai-main',
        model_ids: ['gpt-4o'],
        removable: true,
      }),
    ])
    renderPane()
    await screen.findByTestId('chat-profile-row')
    fireEvent.click(editControl('openai-main'))
    const overlay = await screen.findByTestId('llm-profile-add-overlay')

    fireEvent.change(within(overlay).getByLabelText('Model'), { target: { value: 'gpt-5' } })
    fireEvent.click(within(overlay).getByRole('button', { name: /save profile/i }))

    // The refusal is on the field, and nothing was written.
    await waitFor(() =>
      expect(within(overlay).getByTestId('llm-profile-model-ids')).toHaveAttribute(
        'aria-invalid',
        'true',
      ),
    )
    expect(
      calls.some((call) => call.url.includes('/v1/llm-profiles/') && call.method === 'POST'),
    ).toBe(false)
  })

  it('labels the form for what it is doing', async () => {
    stub([profile({ id: 'openai-main', owned_by: 'openai', removable: true })])
    renderPane()
    await screen.findByTestId('chat-profile-row')
    fireEvent.click(editControl('openai-main'))
    const overlay = await screen.findByTestId('llm-profile-add-overlay')
    // Named for the record being edited, not for the form's original purpose.
    expect(overlay).toHaveAttribute('data-mode', 'edit')
    expect(overlay).toHaveTextContent('Edit openai-main')
    // And the shared cancel path closes it again.
    fireEvent.click(within(overlay).getByRole('button', { name: /cancel/i }))
    await waitFor(() => expect(screen.queryByTestId('llm-profile-add-overlay')).toBeNull())
  })
})

describe('LlmProfilesPane (#1829): progressive disclosure', () => {
  it('starts the defaults block closed, as a real details/summary on the Tab path', async () => {
    stub([profile({ id: 'openai-main', owned_by: 'openai' })])
    renderPane()

    const disclosure = await screen.findByTestId('llm-profile-defaults-disclosure')
    expect(disclosure.tagName).toBe('DETAILS')
    // Closed: the summary is what the operator presses, and it is a real
    // `<summary>`, so Enter and Space reach it without a key handler.
    expect(disclosure).not.toHaveAttribute('open')
    const summary = disclosure.querySelector('summary')
    expect(summary).not.toBeNull()
    expect(summary?.textContent).toMatch(/model defaults/i)
    // The controls it owns are mounted, not destroyed: a collapsed disclosure
    // that unmounts its children loses the form's state on every toggle.
    expect(disclosure.querySelector('select[name="default-llm-profile"]')).not.toBeNull()
  })

  it('keeps rate limits behind their own labelled disclosure, separate from the defaults', async () => {
    stub([profile({ id: 'openai-main', owned_by: 'openai', connection_id: 'openai-main' })])
    renderPane()
    await screen.findByTestId('chat-profile-row')
    const advanced = screen.getByTestId('llm-profile-advanced-disclosure')
    expect(advanced.tagName).toBe('DETAILS')
    expect(advanced).not.toHaveAttribute('open')
    expect(advanced.querySelector('summary')?.textContent).toMatch(/advanced/i)
    // One disclosure per group, not one per field: the point is the wall.
    expect(advanced.querySelectorAll('details')).toHaveLength(0)
  })
})

describe('LlmProfilesPane (#1829): empty is not "no matches"', () => {
  it('offers to add a connection when nothing is configured', async () => {
    stub([])
    renderPane()

    const empty = await screen.findByTestId('llm-profiles-empty')
    expect(empty).toHaveTextContent(/no connected models yet/i)
    // The action is here and it adds.
    const add = within(empty).getByRole('button', { name: /add llm profile/i })
    fireEvent.click(add)
    expect(await screen.findByTestId('llm-profile-add-overlay')).toBeInTheDocument()
  })

  it('offers to clear the query, not to add a connection, when a filter matched nothing', async () => {
    stub([
      profile({ id: 'openai-main', owned_by: 'openai', model: 'gpt-4o' }),
      profile({ id: 'mistral-large', owned_by: 'mistral', model: 'mistral-large-latest' }),
    ])
    renderPane()

    const search = await screen.findByTestId('llm-profile-search')
    fireEvent.change(search, { target: { value: 'zzz-no-such-provider' } })

    const noMatch = await screen.findByTestId('llm-profiles-no-match')
    expect(noMatch).toHaveTextContent(/no connection or model matches/i)
    // Different copy from "nothing configured", and a different next action.
    expect(screen.queryByTestId('llm-profiles-empty')).toBeNull()
    expect(within(noMatch).queryByRole('button', { name: /add llm profile/i })).toBeNull()
    fireEvent.click(within(noMatch).getByRole('button', { name: /clear/i }))
    await waitFor(() => expect(screen.getAllByTestId('chat-profile-row')).toHaveLength(2))
  })

  it('shows how many rows a query kept, next to the search box', async () => {
    stub([
      profile({ id: 'openai-main', owned_by: 'openai', model: 'gpt-4o' }),
      profile({ id: 'mistral-large', owned_by: 'mistral', model: 'mistral-large-latest' }),
    ])
    renderPane()

    const badge = await screen.findByTestId('llm-profile-search-count')
    await waitFor(() => expect(badge).toHaveTextContent('2'))
    fireEvent.change(screen.getByTestId('llm-profile-search'), {
      target: { value: 'mistral' },
    })
    await waitFor(() => expect(badge).toHaveTextContent('1'))
  })
})