/**
 * #1830 — the Remotes pane's Remove used to be a single click.
 *
 * The only gate in front of it was the #642 usage lock, which is a
 * *correctness* guard: an unused remote was one stray click away from being
 * dropped from the catalog and every remote dropdown, with no way back from
 * Settings. The confirm dialog is the consent guard. Both stay — this file
 * holds the lock's behaviour unchanged and adds the consent on top.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RemotesCatalogPane } from '../RemotesCatalogPane'
import { ToastProvider } from '../../../DaisyUI'
vi.mock('../../../../lib/railPreviewScope',async importOriginal=>({...(await importOriginal<object>()),getRailPreviewScope:()=> 'a'.repeat(48),ensureRailPreviewScope:()=>undefined}))

const REMOTE = {
  id: 'peer',
  kind: 'peer',
  title: 'Peer host',
  base_url: 'http://198.51.100.45/v1',
  source: 'config',
}

const writes: { url: string; method: string }[] = []
let configured: Record<string, unknown>[] = [REMOTE]
let deleteStatus = 200

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (input: RequestInfo, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method !== 'GET') writes.push({ url, method })
      if (url.includes('/v1/rate-limits')) {
        return { ok: true, status: 200, json: async () => ({ data: [] }) } as Response
      }
      if (url.includes('/v1/remotes/') && method === 'DELETE') {
        // A real DELETE empties the row out of the catalog, so the refetch the
        // pane triggers afterwards has to agree with it.
        if (deleteStatus < 400) configured = configured.filter((row) => row.id !== 'peer')
        return {
          ok: deleteStatus < 400,
          status: deleteStatus,
          json: async () => ({ error: 'could not delete' }),
        } as Response
      }
      if (url.includes('/v1/remotes/')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            object: 'list',
            kinds: [{ id: 'peer', label: 'Peer host' }],
            configured,
            data: configured,
          }),
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({ object: 'list', data: [] }) } as Response
    }),
  )
}

function renderPane() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RemotesCatalogPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
}

const deletions = () => writes.filter((write) => write.method === 'DELETE')

describe('RemotesCatalogPane: removing a remote confirms first', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    writes.length = 0
    configured = [REMOTE]
    deleteStatus = 200
  })

  it('clicking Remove asks, and asks before it writes', async () => {
    stubFetch()
    renderPane()
    const remove = await screen.findByTestId('remote-remove-peer')
    fireEvent.click(remove)
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(deletions()).toEqual([])
  })

  it('Cancel leaves the remote configured', async () => {
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('remote-remove-peer'))
    fireEvent.click(screen.getByTestId('remote-remove-confirm-cancel'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(deletions()).toEqual([])
    expect(screen.getByTestId('remote-remove-peer')).toBeInTheDocument()
  })

  it('Escape leaves the remote configured', async () => {
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('remote-remove-peer'))
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(deletions()).toEqual([])
    expect(screen.getByTestId('remote-remove-peer')).toBeInTheDocument()
  })

  it('does not focus the destructive button on open', async () => {
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('remote-remove-peer'))
    await screen.findByRole('dialog')
    expect(document.activeElement).toBe(screen.getByTestId('remote-remove-confirm-cancel'))
  })

  it('names the remote, and says the far side and the key both survive', async () => {
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('remote-remove-peer'))
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveAccessibleName('Remove remote "peer"?')
    expect(dialog).toHaveTextContent('peer')
    expect(dialog).toHaveTextContent(/cannot be undone/i)
    // The half an operator actually gets wrong: "Remove" read as "delete the
    // far-side host / delete my key".
    expect(dialog).toHaveTextContent(/far side|host keeps running/i)
    expect(dialog).toHaveTextContent(/stays in your environment/i)
    expect(dialog).toHaveTextContent(/does not delete or rotate a credential/i)
  })

  it('confirming is the only route that deletes', async () => {
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('remote-remove-peer'))
    fireEvent.click(screen.getByTestId('remote-remove-confirm-confirm'))
    await waitFor(() => expect(deletions()).toHaveLength(1))
    expect(deletions()[0].url).toContain('/v1/remotes/peer/')
    await waitFor(() => expect(screen.queryByTestId('remote-remove-peer')).toBeNull())
  })

  it('a failed delete keeps the remote and says why', async () => {
    stubFetch()
    renderPane()
    fireEvent.click(await screen.findByTestId('remote-remove-peer'))
    deleteStatus = 500
    fireEvent.click(screen.getByTestId('remote-remove-confirm-confirm'))
    const failure = await screen.findByTestId('remote-remove-confirm-error')
    expect(failure).toHaveTextContent('could not delete')
    expect(screen.getByTestId('remote-remove-peer')).toBeInTheDocument()
  })

  it('a locked remote still refuses before any dialog appears', async () => {
    // #642 unchanged: the lock is a correctness guard, not a substitute for the
    // dialog, and neither weakens the other. Asserted as one test because the
    // pair is the point — a remote with no dependents must still be asked about.
    configured = [
      { ...REMOTE, agents: [{ id: 'bee', name: 'Bee' }] },
      { ...REMOTE, id: 'second', kind: 'second', title: 'Second host', base_url: '', agents: [] },
    ]
    stubFetch()
    renderPane()
    const locked = await screen.findByTestId('remote-remove-peer')
    expect(locked).toBeDisabled()
    expect(locked.getAttribute('title')).toMatch(/agents using this type of provider/i)
    fireEvent.click(locked)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(deletions()).toEqual([])

    const free = screen.getByTestId('remote-remove-second')
    expect(free).toBeEnabled()
    fireEvent.click(free)
    expect(await screen.findByRole('dialog')).toHaveAccessibleName('Remove remote "second"?')
    expect(deletions()).toEqual([])
  })
})