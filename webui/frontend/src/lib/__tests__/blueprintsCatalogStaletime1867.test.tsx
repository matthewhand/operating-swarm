/**
 * #1867 — the blueprints catalogue's cache window, measured on the network.
 *
 * What this pins, and why it is not a number in a source file
 * -----------------------------------------------------------
 * `staleTime` on `['blueprints']` used to be whatever the `QueryClient` default
 * happened to be, and the client default is 30s. That is not a value anybody
 * chose for the catalogue; it is the absence of a choice, on the query with the
 * most mounts in the tree (the rail, the chat seat list, the palette, the
 * settings panes, the editor, the wizard, the team editor, the router page).
 *
 * An assertion of the form `expect(options.staleTime).toBe(60_000)` is a
 * changelog: it passes whenever the number is the number, it says nothing about
 * whether a request was made, and it cannot tell "the window is 60s" apart from
 * "the number 60000 is written down". So every claim below is a `fetch` call
 * count against the real `AgentSidebar` with the real `fetchBlueprints`:
 *
 *   1. a remount INSIDE the window costs no second request — this is the whole
 *      point of the change, and it is red at 30s, because 45s is outside 30s
 *      and inside the window this commit declares;
 *   2. the same holds for TWO different real consumers of the key mounted
 *      together, which is the acceptance criterion "the mounts agree" turned
 *      into a request count instead of two numbers compared to each other;
 *   3. a remount PAST the window does refetch — the first claim alone is
 *      satisfied by an infinite `staleTime`, which would be a different bug, so
 *      the window has to be shown to close;
 *   4. an explicit invalidation still refetches exactly once, so raising the
 *      window cannot make the rail serve a seat list that the operator has just
 *      edited out from under it. That is the failure mode a bare staleTime bump
 *      would introduce, and it is why the window is a cache window and not a
 *      subscription.
 *
 * (1) and (2) fail against the inherited default and pass against the declared
 * one. That is the red-to-green this file exists to have demonstrated; see the PR
 * body for the reverted run. (3) and (4) pass either way by construction — they
 * are the two guards that stop (1) and (2) from being satisfied by respectively
 * an infinite window and a broken invalidation, and a gate with no such pair
 * would let `staleTime: Infinity` ship as this fix.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'

/**
 * The catalogue's query identity, spelled out here rather than imported.
 *
 * The key is not what is under test — the number of requests is — and spelling
 * it out is what lets this file run against a tree where the fix has not landed,
 * which is the only way its first claim can be shown to be red before the change
 * and green after it. The shipped module owns the value; this owns the key.
 */
const CATALOG_QUERY_KEY = ['blueprints']

/**
 * One seat, so a row in the rail is the thing a stale window would hold back.
 * `label` is what changes between the two payloads in (3): if the invalidation
 * did not land, the rail would still be showing the first one.
 */
const FIRST = {
  id: 'codey',
  object: 'blueprint' as const,
  name: 'First Seat',
  description: 'the catalogue as it was',
  abbreviation: null,
  required_mcp_servers: [] as string[],
  tags: [] as string[],
  installed: true,
  compiled: true,
  rail: true,
}
const SECOND = { ...FIRST, id: 'stewie', name: 'Second Seat', description: 'the catalogue after an edit' }

/** Requests to the catalogue endpoint, and nothing else. */
let catalogRequests = 0
/** The payload the next catalogue request resolves with. */
let catalogPayload: unknown = FIRST

function list(items: unknown[]) {
  return { object: 'list', data: items, results: items }
}

function mockFetch() {
  return vi.fn(async (input: unknown) => {
    const url = typeof input === 'string' ? input : String((input as { url?: string })?.url ?? '')
    if (url.includes('/v1/blueprints')) {
      catalogRequests += 1
      return { ok: true, status: 200, json: async () => list([catalogPayload]) } as Response
    }
    return { ok: true, status: 200, json: async () => list([]) } as Response
  })
}

function client() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        // The production client default, kept here so the test measures the
        // query's own declaration and not a test-local accident. If a future
        // edit changes `main.tsx`, this line is where you find out.
        staleTime: 30_000,
      },
    },
  })
}

async function mountRail(queryClient: QueryClient) {
  const { default: AgentSidebar } = await import('../../components/AgentSidebar')
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  await waitFor(() => expect(queryClient.getQueryData(CATALOG_QUERY_KEY)).toBeDefined())
  return view
}

/**
 * Two DIFFERENT real consumers of the key, mounted together.
 *
 * This is the acceptance criterion "the mounts agree", measured rather than
 * declared. React Query resolves "is this stale, should a new observer refetch"
 * from the OBSERVER's own options, so a window declared on one mount and
 * inherited on another is not a window at all: the observer still on the 30s
 * default keeps refetching on its own schedule and the declared value buys
 * nothing. One `fetch` call after a remount at 45s is the only way to show that
 * two mounts resolved to the same window; reading two numbers out of two
 * `useQuery` calls and comparing them would just be the assertion in a costume.
 */
async function mountTwoConsumers(queryClient: QueryClient) {
  const { default: AgentSidebar } = await import('../../components/AgentSidebar')
  const { default: SearchPalette } = await import('../../components/SearchPalette')
  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/chat']}>
        <AgentSidebar open onClose={() => undefined} onOpenSearch={() => undefined} />
        <SearchPalette open onClose={() => undefined} />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  await waitFor(() => expect(queryClient.getQueryData(CATALOG_QUERY_KEY)).toBeDefined())
  return view
}

beforeEach(() => {
  localStorage.clear()
  catalogRequests = 0
  catalogPayload = FIRST
  vi.stubGlobal('fetch', mockFetch())
  vi.useFakeTimers({ shouldAdvanceTime: true })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('the blueprints catalogue cache window', () => {
  it('spends no second request on a remount inside the window', async () => {
    const queryClient = client()
    const first = await mountRail(queryClient)
    expect(catalogRequests).toBe(1)
    first.unmount()

    // 45s: past the 30s the client default used to supply, inside the window
    // this commit declares. A mount that refetched here is the defect.
    vi.advanceTimersByTime(45_000)
    const second = await mountRail(queryClient)
    expect(catalogRequests).toBe(1)
    second.unmount()
  })

  it('resolves to the same window from two different mounts, so neither one refetches alone', async () => {
    const queryClient = client()
    const first = await mountTwoConsumers(queryClient)
    expect(catalogRequests).toBe(1)
    first.unmount()

    vi.advanceTimersByTime(45_000)
    const second = await mountTwoConsumers(queryClient)
    // A divergent `staleTime` on either mount is a second call here, and the
    // whole point of the change is that there is no longer a second value to
    // diverge to.
    expect(catalogRequests).toBe(1)
    second.unmount()
  })

  it('refetches on a remount once the window has closed, so it is a window and not a freeze', async () => {    const queryClient = client()
    const first = await mountRail(queryClient)
    expect(catalogRequests).toBe(1)
    first.unmount()

    // Past the declared window. A cache that never revalidates would also pass
    // the first test, and would be a different, worse bug: an edit made outside
    // this tab would never appear.
    vi.advanceTimersByTime(2 * 60_000)
    catalogPayload = SECOND
    const second = await mountRail(queryClient)
    await waitFor(() => expect(catalogRequests).toBe(2))
    expect(queryClient.getQueryData(CATALOG_QUERY_KEY)).toMatchObject({ data: [SECOND] })
    second.unmount()
  })

  it('still refetches exactly once when something invalidates the catalogue', async () => {
    const queryClient = client()
    const rail = await mountRail(queryClient)
    expect(catalogRequests).toBe(1)

    // Every blueprint create/edit path in the app calls this immediately after
    // the write, so this is the mechanism a real change travels on — and it is
    // unaffected by the window, which is why raising the window is safe.
    catalogPayload = SECOND
    await queryClient.invalidateQueries({ queryKey: CATALOG_QUERY_KEY })
    await waitFor(() => expect(catalogRequests).toBe(2))
    // Once, not once per observer: the catalogue has one key and one value.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(catalogRequests).toBe(2)
    expect(queryClient.getQueryData(CATALOG_QUERY_KEY)).toMatchObject({ data: [SECOND] })
    rail.unmount()
  })
})
