import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SystemPane } from '../SystemPane'
import { setBakedSpaVersionForTests } from '../../../../lib/spaVersion'
import { copyTextToClipboard } from '../../../../lib/clipboard'

vi.mock('../../../../lib/clipboard', () => ({
  copyTextToClipboard: vi.fn(),
}))


function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

function renderPane() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <SystemPane />
    </QueryClientProvider>,
  )
}

const LOCAL_STORE = {
  path: '~/.local/share/os/store.sqlite3',
  size_bytes: 2048,
  size_label: '2.0 KB',
  created: true,
  conversation_count: 3,
  message_count: 9,
}

describe('the System pane names the build that is answering', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    setBakedSpaVersionForTests(null)
    vi.mocked(copyTextToClipboard).mockReset()
  })

  it('reuses the baked SPA version string rather than inventing one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          url.includes('/v1/system/build/')
            ? jsonResponse({
                distribution: 'os-core',
                version: '9.9.9',
                python: '3.13.11',
                extras: [],
                missing_required: [],
                source_revision: 'abc123def456',
                frontend: null,
              })
            : jsonResponse(LOCAL_STORE),
        ),
      ),
    )
    setBakedSpaVersionForTests('9.9.9')

    renderPane()

    await waitFor(() => {
      expect(screen.getByTestId('settings-build-baked-version')).toHaveTextContent('9.9.9')
    })
  })

  it('prints the backend revision and the served bundle fingerprint', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (url.includes('/v1/system/build/')) {
          return Promise.resolve(
            jsonResponse({
              distribution: 'os-core',
              version: '0.0.0',
              python: '3.13.11',
              extras: ['wsgi'],
              missing_required: [],
              source_revision: 'abc123def456',
              frontend: {
                index_sha256: 'deadbeefdeadbeef',
                assets: ['assets/index-AbC123.js'],
              },
            }),
          )
        }
        return Promise.resolve(jsonResponse(LOCAL_STORE))
      }),
    )

    renderPane()

    await waitFor(() => {
      expect(screen.getByTestId('settings-build-revision-value')).toHaveTextContent('abc123def456')
    })
    expect(screen.getByText(/assets\/index-AbC123\.js/)).toBeInTheDocument()
    expect(screen.getByText(/deadbeefdeadbeef/)).toBeInTheDocument()
    expect(screen.getByText(/wsgi/)).toBeInTheDocument()
  })

  it('says "not built" rather than inventing a bundle when dist/ is absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve(
          url.includes('/v1/system/build/')
            ? jsonResponse({
                distribution: 'os-core',
                version: null,
                python: '3.13.11',
                extras: [],
                missing_required: [],
                source_revision: null,
                frontend: null,
              })
            : jsonResponse(LOCAL_STORE),
        ),
      ),
    )

    renderPane()

    await waitFor(() => {
      expect(screen.getByTestId('settings-build-revision-value')).toHaveTextContent(
        'not a checkout (installed package)',
      )
    })
    expect(screen.getByText('not built (source run)')).toBeInTheDocument()
    // A null version must not read as a version.
    expect(screen.getByText(/core only/)).toBeInTheDocument()
  })

  it('does not paint a revision, and leaves exactly one Retry when both reads fail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Internal server error 500')))

    renderPane()

    const error = await screen.findByTestId('settings-build-error')
    expect(error).toHaveTextContent(/cannot be confirmed/i)
    // The absence must be stated, never silently blank.
    expect(screen.queryByTestId('settings-build-revision-value')).toBeNull()
    // Exactly one Retry on the pane, the store's. A second identically named
    // control is ambiguous for assistive tech and for the operator — which is
    // what this test caught when the Build block had its own.
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1)
  })


  it('copies the existing build facts with accessible confirmation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '9.9.9', python: '3.13.11',
            extras: ['wsgi'], missing_required: [], source_revision: 'abc123def456',
            frontend: {
              index_sha256: 'deadbeefdeadbeef',
              assets: ['assets/index-AbC123.js'],
            },
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    setBakedSpaVersionForTests('9.9.9')
    vi.mocked(copyTextToClipboard).mockResolvedValue('copied')
    renderPane()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy build details' }))
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledTimes(1))
    const copied = vi.mocked(copyTextToClipboard).mock.calls[0][0]
    expect(copied).toBe([
      'Backend revision: abc123def456',
      'Frontend bundle: assets/index-AbC123.js · deadbeefdeadbeef',
      'Profile: 9.9.9 · python 3.13.11 · wsgi',
      'Bundle version (baked): 9.9.9',
      'Revision state: known',
      'Installed code: unknown',
      'Dependency locks: unavailable',
    ].join('\n'))
    expect(screen.getByText('assets/index-AbC123.js · deadbeefdeadbeef')).toBeInTheDocument()
    expect(copied).not.toContain('store.sqlite3')
    expect(await screen.findByText('Build details copied')).toBeInTheDocument()
  })

  it('copies honest unavailable labels when the checkout or bundle is absent', async () => {
    setBakedSpaVersionForTests('')
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: null, python: '',
            extras: [], missing_required: [], source_revision: null, frontend: null,
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    vi.mocked(copyTextToClipboard).mockResolvedValue('copied')
    renderPane()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy build details' }))
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledTimes(1))
    const copied = vi.mocked(copyTextToClipboard).mock.calls[0][0]
    expect(copied).toBe([
      'Backend revision: not a checkout (installed package)',
      'Frontend bundle: not built (source run)',
      'Profile: source · python unknown · core only',
      'Bundle version (baked): unknown',
      'Revision state: unknown',
      'Installed code: unknown',
      'Dependency locks: unavailable',
    ].join('\n'))
  })

  it('copies the same frontend line the panel shows when the hash is missing', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '1.2.3', python: '3.12',
            extras: [], missing_required: [], source_revision: 'abc123',
            frontend: { index_sha256: null, assets: ['assets/index-AbC123.js'] },
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    vi.mocked(copyTextToClipboard).mockResolvedValue('copied')
    renderPane()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy build details' }))
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledTimes(1))
    expect(screen.getByText('assets/index-AbC123.js · hash unavailable')).toBeInTheDocument()
    const copied = vi.mocked(copyTextToClipboard).mock.calls[0][0] as string
    expect(copied).toContain('Frontend bundle: assets/index-AbC123.js · hash unavailable')
    expect(copied).not.toContain('null')
  })

  it('activates copy from the keyboard on a touch-sized button', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '1.2.3', python: '3.12',
            extras: [], missing_required: [], source_revision: 'abc123',
            frontend: null,
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    vi.mocked(copyTextToClipboard).mockResolvedValue('copied')
    renderPane()
    const button = await screen.findByRole('button', { name: 'Copy build details' })
    expect(button.className.split(/\s+/)).toContain('min-h-11')
    button.focus()
    await userEvent.setup().keyboard('{Enter}')
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalledTimes(1))
  })

  it('keeps a later clipboard failure from being replaced by an earlier success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '1.2.3', python: '3.12',
            extras: [], missing_required: [], source_revision: 'abc123',
            frontend: null,
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    let resolveFirst: (value: 'copied' | 'failed') => void = () => {}
    vi.mocked(copyTextToClipboard)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce('failed')
    renderPane()
    const button = await screen.findByRole('button', { name: 'Copy build details' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(await screen.findByText(/Copy failed. Select the details below/)).toBeInTheDocument()
    await act(async () => { resolveFirst('copied') })
    expect(screen.queryByText('Build details copied')).toBeNull()
    expect(screen.getByText(/Copy failed. Select the details below/)).toBeInTheDocument()
  })

  it('does not schedule the success reset after the pane unmounts mid-copy', async () => {
    const setTimeoutSpy = vi.spyOn(window, 'setTimeout')
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '1.2.3', python: '3.12',
            extras: [], missing_required: [], source_revision: 'abc123',
            frontend: null,
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    let resolveCopy: (value: 'copied') => void = () => {}
    vi.mocked(copyTextToClipboard).mockImplementation(
      () => new Promise((resolve) => { resolveCopy = resolve }),
    )
    const { unmount } = renderPane()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy build details' }))
    unmount()
    const before = setTimeoutSpy.mock.calls.length
    await act(async () => { resolveCopy('copied') })
    const resetCalls = setTimeoutSpy.mock.calls.slice(before).filter((call) => call[1] === 2500)
    expect(resetCalls).toHaveLength(0)
    setTimeoutSpy.mockRestore()
  })

  it('shows a read-only selectable fallback rather than claiming clipboard success on failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '1.2.3', python: '3.12',
            extras: [], missing_required: [], source_revision: 'abc123',
            frontend: null,
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    vi.mocked(copyTextToClipboard).mockResolvedValue('failed')
    renderPane()
    fireEvent.click(await screen.findByRole('button', { name: 'Copy build details' }))
    expect(await screen.findByText(/Copy failed. Select the details below/)).toBeInTheDocument()
    expect(screen.queryByText('Build details copied')).toBeNull()
    const fallback = screen.getByRole('textbox', { name: 'Build details for manual copying' })
    expect(fallback).toHaveProperty('readOnly', true)
    expect((fallback as HTMLTextAreaElement).value).toContain('Backend revision: abc123')
    await waitFor(() => expect(fallback).toHaveFocus())
    const field = fallback as HTMLTextAreaElement
    expect(field.selectionStart).toBe(0)
    expect(field.selectionEnd).toBe(field.value.length)
  })

  it('does not allow copying build data when the API read fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')))
    renderPane()
    await screen.findByTestId('settings-build-error')
    expect(screen.queryByRole('button', { name: 'Copy build details' })).toBeNull()
    expect(copyTextToClipboard).not.toHaveBeenCalled()
  })

  it('copies lock prefixes from the same manifest the rows show', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) =>
      Promise.resolve(url.includes('/v1/system/build/')
        ? jsonResponse({
            distribution: 'os-core', version: '1.2.3', python: '3.12',
            extras: [], missing_required: [], source_revision: 'abc123def456',
            frontend: { index_sha256: 'deadbeefdeadbeef', assets: ['assets/index-AbC123.js'] },
            manifest: {
              contract: 'oswarm-build-identity/1',
              revision_state: 'known',
              locks: {
                'uv.lock': { name: 'uv.lock', present: true, sha256: 'a22ebd096986ffffffffffffffffffffffffffffffffffffffffffffffff' },
              },
              installed_code: { sha256: 'abc', origin: 'checkout' },
            },
          })
        : jsonResponse(LOCAL_STORE)),
    ))
    vi.mocked(copyTextToClipboard).mockResolvedValue('copied')
    renderPane()
    expect(await screen.findByTestId('settings-build-revision-state')).toHaveTextContent('known')
    expect(screen.getByTestId('settings-build-installed-origin')).toHaveTextContent('checkout')
    expect(screen.getByTestId('settings-build-locks')).toHaveTextContent('uv.lock a22ebd096986')
    fireEvent.click(screen.getByRole('button', { name: 'Copy build details' }))
    await waitFor(() => expect(copyTextToClipboard).toHaveBeenCalled())
    const copied = vi.mocked(copyTextToClipboard).mock.calls[0][0] as string
    expect(copied).toContain('Revision state: known')
    expect(copied).toContain('Installed code: checkout')
    expect(copied).toContain('Dependency locks: uv.lock a22ebd096986')
  })

})
