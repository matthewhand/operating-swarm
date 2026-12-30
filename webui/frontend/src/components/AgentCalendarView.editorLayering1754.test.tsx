/**
 * #1754 — the routine editor, opened through the Routines overlay.
 *
 * The defect this pins
 * --------------------
 * `AgentCalendarView` rendered the shared `RoutineEditorDialog` as a SIBLING
 * *before* the overlay, and both layers are `fixed inset-0 z-50`. Equal
 * `z-index` leaves document order as the only tiebreak, so the overlay painted
 * over the entire editor and took every pointer event. Measured on a deployed
 * build at 1440x900: the editor's DOM rect was the viewport, every stage and
 * control was present, and **0 of 25** `elementFromPoint` samples across the
 * editor's root, panel, three stages, Trigger select, Test and Close reached it;
 * the top interceptor was the overlay's own `calendar-grid`; real clicks on it
 * timed out at 6 s; 24 `Tab` presses never entered it; and the full-viewport
 * pixel diff between "overlay alone" and "overlay + editor open" was 1.47 % —
 * the editor's scrim and nothing else. `getByTestId('routine-editor-dialog')`
 * found it the whole time.
 *
 * What jsdom can and cannot hold here
 * -----------------------------------
 * jsdom has no layout engine and no hit testing, so the paint order itself is
 * NOT asserted in this file and is not claimed: it belongs to
 * `scripts/measure-routines-editor-1754.mjs`, which drives Chromium against the
 * compiled stylesheet. What this file holds is everything that made the defect
 * possible and everything that has to keep working once it is fixed — the
 * STRUCTURE (the editor is a child of the overlay that opened it, after its
 * panel, not a sibling that competes with it), the OWNERSHIP of Escape and the
 * focus trap, and the whole async contract around a write: navigation in, a
 * create against the seat the operator picked, a refused write that keeps the
 * draft, and an overlay that unmounts mid-save.
 *
 * Every request goes to a stubbed in-page fixture. Nothing here creates a
 * routine anywhere, runs one, or calls a model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AgentCalendarView, { localDateKey } from './AgentCalendarView'
import type { Routine } from '../lib/routines'

/** Mid-month in a 31-day month: past days and future days both exist. */
const NOW = new Date(2026, 0, 15)
const SEATS = [
  { id: 'codey', name: 'Codey', kind: 'api' },
  { id: 'reviewer', name: 'Reviewer', kind: 'cli' },
]
const SCHEDULED: Routine = {
  id: 'r-cron',
  name: 'Nightly review',
  instruction: 'Review the day.',
  active: true,
  agent_id: 'codey',
  trigger: { kind: 'cron', expression: '0 3 * * *' },
  history: [],
  when_to_run: 'Cron 0 3 * * *…',
} as unknown as Routine

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

interface Deferred {
  promise: Promise<Response>
  resolve: (body: unknown, status?: number) => void
}

/**
 * The disposable fixture. `deferNextCreate` holds a create open so a test can
 * unmount the host while the write is still in flight — the case the editor's
 * own `mounted` ref exists for, and the one a green "it saved" test never
 * reaches.
 */
let fetchMock: ReturnType<typeof vi.fn>
let createCalls: Array<{ url: string; body: Record<string, unknown> }>
let deferred: Deferred | null
let createStatus: number

beforeEach(() => {
  localStorage.clear()
  createCalls = []
  deferred = null
  createStatus = 200
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method || 'GET'
    if (method === 'GET' && url.startsWith('/v1/routines')) {
      return json({ object: 'routine_list', agent_id: '', routines: [SCHEDULED] })
    }
    if (method === 'POST' && url.includes('/routines/')) {
      const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>
      createCalls.push({ url, body })
      if (deferred) return deferred.promise
      if (createStatus >= 400) return json({ error: 'fixture refused the write' }, createStatus)
      return json({ ...SCHEDULED, ...body, id: 'r-created' })
    }
    if (method === 'GET') return json({ object: 'list', profiles: [], tools: [], items: [] })
    return json({ error: `fixture: ${method} ${url} is not served` }, 404)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

function deferNextCreate(): Deferred {
  let resolve!: (body: unknown, status?: number) => void
  const promise = new Promise<Response>((ok) => {
    resolve = (body, status = 200) => ok(json(body, status))
  })
  deferred = { promise, resolve }
  return deferred
}

/**
 * The product's own shape: `AgentSidebar` mounts the overlay from a fragment and
 * UNMOUNTS it on close, so the editor's teardown path is a real unmount rather
 * than a hidden component. `onClose` here flips `open` off, which is what the
 * rail does.
 */
function renderOverlay(extra: { initialRoutines?: Routine[] } = {}) {
  const onOverlayClose = vi.fn()
  function Host() {
    const [open, setOpen] = useState(true)
    return (
      <MemoryRouter initialEntries={['/chat?blueprint=codey']}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          {open ? (
            <div data-testid="rail-dock-row">
              <AgentCalendarView
                now={NOW}
                open
                agents={SEATS}
                initialRoutines={extra.initialRoutines}
                onClose={() => {
                  onOverlayClose()
                  setOpen(false)
                }}
              />
            </div>
          ) : (
            <p>overlay closed</p>
          )}
        </QueryClientProvider>
      </MemoryRouter>
    )
  }
  const utils = render(<Host />)
  return { ...utils, onOverlayClose }
}

async function openFromHeader() {
  fireEvent.click(screen.getByTestId('calendar-new-routine'))
  return screen.findByTestId('routine-editor-dialog')
}

describe('#1754 the editor is a layer of the overlay that opened it', () => {
  it('renders inside the overlay, after its panel — not as a sibling that competes with it', async () => {
    renderOverlay()
    const dialog = await openFromHeader()
    const overlay = screen.getByTestId('agent-calendar-overlay')
    const panel = screen.getByTestId('agent-calendar-view')

    // Containment, not a class name: the editor is in the overlay's own subtree,
    // so no z-index on either layer can put the overlay's panel over it.
    expect(overlay).toContainElement(dialog)
    // Order inside that subtree: after the panel. Two fixed layers at the same
    // z-index are separated by document order, which is the whole defect.
    expect(panel.compareDocumentPosition(dialog) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The ancestor chain names the overlay, and names it BEFORE any host
    // container. The deployed chain was
    // `routine-editor-dialog → rail-dock-row → div → div`: the editor's parent was
    // the rail's dock row, so the overlay was a sibling and the two `fixed
    // inset-0 z-50` layers were separated by document order alone.
    const chain: string[] = []
    for (let node: HTMLElement | null = dialog; node && node !== document.body; node = node.parentElement) {
      chain.push(node.getAttribute('data-testid') || node.tagName.toLowerCase())
    }
    expect(chain).toContain('agent-calendar-overlay')
    expect(chain.indexOf('agent-calendar-overlay')).toBeLessThan(chain.indexOf('rail-dock-row'))
    expect(chain[0]).toBe('routine-editor-dialog')
    expect(chain[1]).toBe('agent-calendar-overlay')
  })

  it('opens the same editor from a day cell, in the same place', async () => {
    renderOverlay()
    const todayKey = localDateKey(NOW)
    const cell = Array.from(screen.getByTestId('calendar-grid').querySelectorAll('[data-date]')).find(
      (node) => (node.getAttribute('data-date') || '') > todayKey,
    )
    expect(cell).toBeTruthy()
    const plus = within(cell as HTMLElement).getByRole('button', {
      name: `Add routine on ${cell!.getAttribute('data-date')}`,
    })
    fireEvent.click(plus)
    const dialog = await screen.findByTestId('routine-editor-dialog')
    // #513: the day's date arrives as a one-shot `run_at`.
    expect(within(dialog).getByLabelText('Run at')).toBeInTheDocument()
    expect(screen.getByTestId('agent-calendar-overlay')).toContainElement(dialog)
  })
})

describe('#1754 Escape and the backdrop belong to the open editor first', () => {
  it('closes the editor on the first Escape and the overlay on the second', async () => {
    const { onOverlayClose } = renderOverlay()
    await openFromHeader()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument())
    // The calendar is still there, and it did not close behind the editor's back.
    expect(screen.getByTestId('agent-calendar-overlay')).toBeInTheDocument()
    expect(onOverlayClose).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(onOverlayClose).toHaveBeenCalled())
    expect(screen.queryByTestId('agent-calendar-overlay')).not.toBeInTheDocument()
  })

  it("closes only the editor when its own backdrop is clicked", async () => {
    const { onOverlayClose } = renderOverlay()
    const dialog = await openFromHeader()

    // The backdrop IS the dialog root: the click lands on the layer, not on the
    // panel inside it.
    fireEvent.click(dialog)
    await waitFor(() => expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('agent-calendar-overlay')).toBeInTheDocument()
    expect(onOverlayClose).not.toHaveBeenCalled()
  })

  it('closes only the editor on Cancel, and the header entry opens it again', async () => {
    const { onOverlayClose } = renderOverlay()
    let dialog = await openFromHeader()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('agent-calendar-overlay')).toBeInTheDocument()
    expect(onOverlayClose).not.toHaveBeenCalled()

    dialog = await openFromHeader()
    expect(within(dialog).getByLabelText('Name')).toHaveValue('New routine')
    // Reopened, not re-created from a stale draft: the default name is back.
    expect(createCalls).toHaveLength(0)
  })

  it('closes only the editor on its own Close control', async () => {
    const { onOverlayClose } = renderOverlay()
    const dialog = await openFromHeader()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close routine editor' }))
    await waitFor(() => expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('agent-calendar-overlay')).toBeInTheDocument()
    expect(onOverlayClose).not.toHaveBeenCalled()
  })
})

describe('#1754 the write the editor can now reach', () => {
  it('creates the routine against the seat the operator picked, through the calendar entry', async () => {
    renderOverlay()
    const dialog = await openFromHeader()

    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Nightly digest' } })
    fireEvent.change(within(dialog).getByLabelText('Agent Instructions'), {
      target: { value: 'Summarise the day.' },
    })
    fireEvent.click(within(dialog).getByTestId('routine-seat-picker-toggle'))
    const reviewer = await screen.findByTestId('routine-seat-option-reviewer')
    fireEvent.click(reviewer)
    await waitFor(() => expect(within(dialog).getByTestId('routine-target-seat')).toHaveTextContent('reviewer'))

    fireEvent.click(within(dialog).getByTestId('routine-editor-save'))
    await waitFor(() => expect(createCalls).toHaveLength(1))
    // The seat in the URL is the seat on screen. A visible target that the write
    // ignores is the defect #513 was filed about.
    expect(createCalls[0].url).toBe('/v1/agents/reviewer/routines/')
    expect(createCalls[0].body).toMatchObject({ name: 'Nightly digest', instruction: 'Summarise the day.' })
    await waitFor(() => expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument())
    // The calendar survives the save; only the editor went away.
    expect(screen.getByTestId('agent-calendar-overlay')).toBeInTheDocument()
  })

  it('keeps the draft and reports the refusal when the create is rejected', async () => {
    createStatus = 503
    renderOverlay()
    const dialog = await openFromHeader()
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Nightly digest' } })

    fireEvent.click(within(dialog).getByTestId('routine-editor-save'))
    // A refusal keeps the dialog open and says so: "it did not save" must never
    // read like "it saved".
    const alert = await within(dialog).findByRole('alert')
    expect(alert).toHaveTextContent(/refused|error|could not/i)
    expect(screen.getByTestId('routine-editor-dialog')).toBeInTheDocument()
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Nightly digest')
    expect(screen.getByTestId('agent-calendar-overlay')).toBeInTheDocument()
  })

  it('does not call back into a host that unmounted the editor mid-save', async () => {
    const hold = deferNextCreate()
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { onOverlayClose } = renderOverlay()
    const dialog = await openFromHeader()
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Nightly digest' } })
    fireEvent.click(within(dialog).getByTestId('routine-editor-save'))
    expect(createCalls).toHaveLength(1)

    // The operator closes the calendar while the POST is still open. The overlay
    // UNMOUNTS (the product's shape), so the editor's `mounted` ref is what
    // stands between a resolved write and a setState on a dead component.
    fireEvent.click(screen.getByTestId('agent-calendar-overlay'))
    await waitFor(() => expect(screen.queryByTestId('agent-calendar-overlay')).not.toBeInTheDocument())
    // Called at least once. `OverlayFocusTrap` also fires `onDeactivate` when the
    // trap tears down on unmount, so the count is not this test's claim — the
    // unmount is.
    expect(onOverlayClose).toHaveBeenCalled()

    await act(async () => {
      hold.resolve({ ...SCHEDULED, id: 'r-created', name: 'Nightly digest' })
      await hold.promise
    })

    // No throw, and no React warning about updating an unmounted component.
    const complaints = consoleError.mock.calls.map((call) => String(call[0]))
    expect(complaints.filter((line) => /unmounted|not wrapped in act|state update/i.test(line))).toEqual([])
  })

  it('leaves no trap behind when the editor closes and the overlay stays open', async () => {
    const { onOverlayClose } = renderOverlay()
    const dialog = await openFromHeader()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument())

    // The overlay's own Escape still works after the nested trap has gone: a trap
    // that leaked would swallow it, and one that never deactivated would close
    // the calendar on the editor's behalf.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(onOverlayClose).toHaveBeenCalled())
  })
})
