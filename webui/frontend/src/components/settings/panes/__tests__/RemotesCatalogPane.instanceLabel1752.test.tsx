/**
 * #1752 — the configured-remotes row shows the INSTANCE's name, not its kind's.
 *
 * The defect
 * ----------
 * REQ-856 / #211 made a remote id either a bare kind (`trueforge`) or a NAMED
 * INSTANCE of one (`trueforge-2`, `trueforge_prod`), and `RemoteSpec.public_dict()`
 * emits a `label` that says which: `TrueForge` for the bare kind,
 * `TrueForge (trueforge-2)` for the instance. The frontend has three label
 * resolvers and the two that read `label` were right.
 *
 * `Settings → Remotes` was the one that was not: the pane's own dropdown asks
 * `remoteOptionLabel` (which reads `label`), and the row rendered directly beneath
 * it asked `remoteKindLabel` (which does not). So two instances of one kind were
 * two identical rows in the same pane, in the same response, under a dropdown that
 * read them correctly — which is success criterion 2 ("the suffix is shown where
 * the remote name is shown") failing on the one surface an operator configures
 * from.
 *
 * What this does and does not claim
 * ---------------------------------
 * It claims the row and the dropdown in the same pane agree, and that a payload
 * with no `label` still renders. It does NOT claim a `(dev)` suffix, deliberately:
 * `(dev)` is the operator's chosen display name, set in configuration and already
 * carried end to end by `title`/`label`. A suffix mechanism written in code would
 * be a second source of truth for a name the operator owns, which is the dead-knob
 * defect `lib/responsivePrefs.ts` documents at some length.
 *
 * The browser half of #1752 — a hero capture with both labels visible under a
 * dual-remote configuration — needs a dual-remote deployment and is not reachable
 * from a component test. It stays open; see the report.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RemotesCatalogPane } from '../RemotesCatalogPane'
import { ToastProvider } from '../../../DaisyUI'

/**
 * The two instances the server actually produces for one kind, with the `label`
 * `RemoteSpec.public_dict()` builds — written out rather than generated, because
 * the assertion is about the SPELLING an operator reads.
 */
const DUAL = [
  { id: 'trueforge', kind: 'trueforge', label: 'TrueForge', base_url: 'http://ops.invalid' },
  {
    id: 'trueforge-2',
    kind: 'trueforge',
    label: 'TrueForge (trueforge-2)',
    base_url: 'http://gpu.invalid',
  },
]
/**
 * A payload with NO `label` at all: a pre-#211 response, or a remote the server
 * has not been taught to label. The row must still render, and must still say the
 * kind, because "never shows a blank row" outranks "shows the instance".
 */
const UNLABELLED = [{ id: 'omb', kind: 'omb', base_url: 'http://single.invalid' }]

const KINDS = [{ id: 'trueforge', label: 'TrueForge' }, { id: 'omb', label: 'AnythingLLM' }]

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

async function renderPane(configured: unknown[]) {
  stubRemotes(configured)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RemotesCatalogPane />
      </ToastProvider>
    </QueryClientProvider>,
  )
  // The pane fetches its own catalog, so the row is not there until it lands.
  return screen.findByLabelText('Configured remotes')
}

/** The row headings, in DOM order — the thing an operator scans to tell two apart. */
function headings(): string[] {
  return Array.from(document.querySelectorAll('ul[aria-label="Configured remotes"] p.font-medium')).map(
    (el) => el.textContent || '',
  )
}

/** The dropdown's own option text, from the same payload and the same pane. */
function dropdownOptions(): string[] {
  return Array.from(document.querySelectorAll('option')).map((o) => o.textContent || '')
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('#1752 the configured-remotes row names the instance, not just the kind', () => {
  it('shows the SSH location of a named Herdr connection', async () => {
    const list = await renderPane([{
      id: 'herdr-west', kind: 'herdr', label: 'West', base_url: '',
      herdr_mode: 'ssh', ssh_host: 'west.invalid', ssh_user: 'qa', ssh_port: 2222,
    }])
    expect(list).toHaveTextContent('SSH qa@west.invalid:2222')
    expect(list).not.toHaveTextContent('localhost')
  })

  it('distinguishes two instances of one kind', async () => {
    await renderPane(DUAL)
    // Both names are present and they are DIFFERENT, which is the whole point:
    // before the fix this pane rendered "TrueForge" twice.
    expect(headings()).toEqual(['TrueForge', 'TrueForge (trueforge-2)'])
  })

  it('agrees with the dropdown in the same pane, which already read the label', async () => {
    await renderPane(DUAL)
    // Reading both from the DOM is what makes this a consistency claim between two
    // surfaces rather than a claim about one call site.
    expect(dropdownOptions()).toContain('TrueForge (trueforge-2)')
    expect(headings()).toEqual(dropdownOptions().filter((text) => text.startsWith('TrueForge')))
  })

  it('still renders a payload that carries no label', async () => {
    await renderPane(UNLABELLED)
    // AnythingLLM is the kind's own label, which is what a single remote has
    // always shown; the fix must not turn an unlabelled payload into a blank row.
    expect(headings()).toEqual(['AnythingLLM'])
  })

  it('projects one Hermes server, with distinct profile settings and other servers unchanged', async () => {
    const entries=[
      {id:'hermes',kind:'hermes',label:'Hermes GTX',base_url:'http://gpu.invalid:18642'},
      {id:'hermes-orchestrator',kind:'hermes',label:'Orchestrator',title:'Orchestrator',base_url:'http://localhost:18642/p/orchestrator'},
      {id:'hermes-worker',kind:'hermes',label:'Worker',title:'Worker',base_url:'http://localhost:18642/p/worker'},
      {id:'nemohermes',kind:'hermes',label:'Nemo',base_url:'http://localhost:8642'},
    ]
    const list=await renderPane(entries)
    expect(headings()).toEqual(['Hermes GTX','Hermes (localhost:18642)','Nemo'])
    expect(list).toHaveTextContent('2 profiles')
    expect(list).not.toHaveTextContent('Orchestrator')
    expect(list).not.toHaveTextContent('Worker')
    expect(dropdownOptions()).toEqual(expect.arrayContaining(['Hermes GTX','Hermes (localhost:18642)','Nemo']))
    expect(screen.queryByTestId('remote-remove-hermes-worker')).not.toBeInTheDocument()
    const {fireEvent}=await import('@testing-library/react')
    fireEvent.click(screen.getByRole('button',{name:'Configure'}))
    const profile=screen.getByLabelText('Profile configuration')
    expect(profile).toHaveValue('hermes-orchestrator')
    fireEvent.change(profile,{target:{value:'hermes-worker'}})
    expect(screen.getByText('http://localhost:18642/p/worker')).toBeInTheDocument()
    expect(screen.queryByRole('button',{name:'List'})).not.toBeInTheDocument()
    expect(screen.queryByRole('form',{name:'Diagnostic send'})).not.toBeInTheDocument()
  })
  it('shows a single remote exactly as before', async () => {
    await renderPane([DUAL[0]])
    expect(headings()).toEqual(['TrueForge'])
  })
})