/*
 * #1752 — a dual-remote roster has to SHOW both names, so a remote row has to be
 * an identity row rather than a settings form.
 *
 * The defect this file is about is not the label resolver. That one was already
 * fixed and is proved by `RemotesCatalogPane.instanceLabel1752.test.tsx`: the row
 * reads `remoteOptionLabel`, which carries the operator's own instance name, so
 * two instances of one kind stop rendering as two identical rows. The PAINT half
 * was still broken, and the browser gate written for it measured why with no
 * theory at all:
 *
 *   [desktop light 1.0x dual] name "Open WebUI (dev)" is painted under p.mt-1 at
 *     its own centre
 *   [phone  light 1.0x dual] name "Open WebUI (dev)" is painted under
 *     input.input at its own centre
 *   [phone  light 1.5x dual] name "Open WebUI (dev)" is laid out outside the
 *     viewport: {"x":55,"y":1476.56,"w":170.13,"h":72}
 *
 * The covering nodes are the operate pane's base-URL paragraph and its Send
 * target input — painted BELOW the list — and every node in both cover chains
 * measured `position: static` with `z-index: auto`. There is no overlay to blame.
 * The two names measured 320.72px apart (y=193 and y=513.72 at 1280x900) inside a
 * list capped at 18rem, so the second row's name was simply not painted: REQ-149
 * wrote that cap for "~8-10 rows / 288px", and a row that carried
 * `ProviderRateLimitFields` — a legend, a paragraph, three inputs and a Save
 * button — was eleven times that budget. #1752 asks for "both labels visible when
 * dual remotes are configured"; they were not.
 *
 * The fix is #1817's own rule for this surface, which had not reached this row:
 * "list → detail … edit sheet for depth (not every advanced field on the list
 * row)". The editor moves behind a per-row `<details>`, so a row is its name, its
 * URL and its provenance badges again, both names fit inside the same capped
 * list, and a long roster is still bounded by the cap.
 *
 * What this file claims, and what it does not
 * It claims the disclosure exists per row, starts closed, is opened by the
 * `focusProviderId` deep link for exactly the remote that link names, and opens
 * one row without opening another. It does NOT claim anything about paint,
 * scrolling or viewport geometry — jsdom has no layout, so it cannot answer any
 * of that, and the browser gate `measure-remote-instance-label-1752.mjs` is the
 * only thing in this project allowed to. Nothing here stands in for it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RemotesCatalogPane } from '../RemotesCatalogPane'
import { ToastProvider } from '../../../DaisyUI'

const DUAL = [
  { id: 'openwebui', kind: 'openwebui', label: 'Open WebUI', base_url: 'http://ops.invalid' },
  {
    id: 'openwebui-dev',
    kind: 'openwebui',
    label: 'Open WebUI (dev)',
    base_url: 'http://integration.invalid',
  },
]
const KINDS = [{ id: 'openwebui', label: 'Open WebUI' }]

function stubRemotes(configured: unknown[]) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo) => {
      const url = String(input)
      if (url.includes('/v1/rate-limits')) {
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }
      if (url.includes('/v1/remotes/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ object: 'list', kinds: KINDS, configured, data: configured }),
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }),
  )
}

async function renderPane(configured: unknown[], focusProviderId: string | null = null) {
  stubRemotes(configured)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RemotesCatalogPane focusProviderId={focusProviderId} />
      </ToastProvider>
    </QueryClientProvider>,
  )
  return screen.findByLabelText('Configured remotes')
}

/** The row headings, in DOM order — the thing an operator scans to tell two apart. */
function headings(): string[] {
  return Array.from(document.querySelectorAll('ul[aria-label="Configured remotes"] p.font-medium')).map(
    (el) => el.textContent || '',
  )
}

/**
 * The row's own disclosure, found through its summary's testid so nothing here
 * depends on where in the row the element sits.
 */
function disclosureFor(remoteId: string): HTMLDetailsElement | null {
  return screen.queryByTestId(`remote-rate-limits-open-${remoteId}`)?.closest('details') ?? null
}

/** Whether that remote's rate-limit editor is revealed. */
function editorOpenFor(remoteId: string): boolean | null {
  const details = disclosureFor(remoteId)
  return details ? details.open : null
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('#1752 a remote row is an identity row, so a dual roster shows both names', () => {
  it('gives every row a disclosure and starts every editor closed', async () => {
    await renderPane(DUAL)
    // Both names, unchanged: the label work is not what this is about, and this
    // file must not be the thing that regresses it.
    expect(headings()).toEqual(['Open WebUI', 'Open WebUI (dev)'])
    // The claim that matters. With the editor inline, the row is ~320px tall, the
    // capped list is 288px, and the second name is never painted at all.
    expect(editorOpenFor('openwebui')).toBe(false)
    expect(editorOpenFor('openwebui-dev')).toBe(false)
  })

  it('opens exactly the editor the rate-limits deep link names', async () => {
    // `SettingsSheet` passes `focusProviderId` when it was navigated to with
    // "show me this provider's rate limits". A disclosure must not swallow it.
    await renderPane(DUAL, 'remote:openwebui-dev')
    expect(editorOpenFor('openwebui-dev')).toBe(true)
    // And it must not become a licence to open every row.
    expect(editorOpenFor('openwebui')).toBe(false)
  })

  it('opens one row without opening the other', async () => {
    await renderPane(DUAL)
    fireEvent.click(screen.getByTestId('remote-rate-limits-open-openwebui-dev'))
    expect(editorOpenFor('openwebui-dev')).toBe(true)
    expect(editorOpenFor('openwebui')).toBe(false)
  })

  it('shows a single remote exactly as before', async () => {
    await renderPane([DUAL[0]])
    expect(headings()).toEqual(['Open WebUI'])
    expect(editorOpenFor('openwebui')).toBe(false)
  })
})
