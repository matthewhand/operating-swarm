/**
 * The Routines overlay is the product's only entry to routines, and it did not
 * present the operations the shared editor already offers.
 *
 * Measured before this change: nothing outside the proof pages opened
 * `RoutineEditorDialog` with `initial`, so pause / dry-run test / delete were
 * unreachable in the product; the only creation affordance was the per-day `+`,
 * which is `hidden group-hover/cell:block` and therefore invisible to a touch
 * screen and to a keyboard; and the details panel named the seat as "Assigned
 * Agent" with no indication of the last recorded outcome.
 *
 * These mount the real overlay. No routine is executed here — the Edit path
 * opens the shared editor and nothing here presses Save, Test, or any run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AgentCalendarView from './AgentCalendarView'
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
  history: [
    {
      id: 'h-2',
      ran_at: '2026-01-14T03:00:00',
      status: 'success',
      source: 'schedule',
    },
  ],
  when_to_run: 'Cron 0 3 * * *…',
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      if (path.startsWith('/v1/routines')) {
        return json({ object: 'routine_list', agent_id: '', routines: [SCHEDULED] })
      }
      return json({ object: 'list', profiles: [], tools: [], tool_suggestions: [], items: [] })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

function renderOverlay(entry = '/chat?blueprint=codey') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={client}>
        <AgentCalendarView now={NOW} open agents={SEATS} onClose={() => {}} />
      </QueryClientProvider>
    </MemoryRouter>,
  )
}

async function openDetails() {
  renderOverlay()
  const card = await screen.findAllByTestId('routine-card')
  fireEvent.click(card[0])
  await screen.findByTestId('routine-details-modal')
}

describe('Routines overlay presents the routine as trigger → action → seat', () => {
  it('answers the three questions in the details panel, in that order', async () => {
    await openDetails()
    const details = screen.getByTestId('routine-details-modal')

    const labels = within(details)
      .getAllByText(/^(when to run|what to do|runs as)$/i)
      .map((node) => node.textContent?.trim())

    expect(labels).toEqual(['When to run', 'What to do', 'Runs as'])
    expect(within(details).getByTestId('routine-details-instruction')).toHaveTextContent(
      'Review the day.',
    )
  })

  it('names the acting seat through the app display name and shows its id', async () => {
    await openDetails()
    const seat = within(screen.getByTestId('routine-details-modal')).getByTestId(
      'routine-details-seat',
    )
    expect(seat).toHaveTextContent('Codey')
    expect(
      within(screen.getByTestId('routine-details-modal')).getByText('codey'),
    ).toBeInTheDocument()
  })

  it('shows the last recorded outcome', async () => {
    await openDetails()
    expect(screen.getByTestId('routine-details-last-run')).toHaveTextContent('success')
  })

  it('says a routine has never run rather than showing an empty outcome', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?blueprint=codey']}>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AgentCalendarView
            now={NOW}
            open
            initialRoutines={[{ ...SCHEDULED, id: 'r-never', history: [] }]}
            agents={SEATS}
            onClose={() => {}}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    )
    const cards = await screen.findAllByTestId('routine-card')
    fireEvent.click(cards[0])
    expect(await screen.findByTestId('routine-details-last-run')).toHaveTextContent(
      /no runs recorded yet/i,
    )
  })

  it('states what the trigger is waiting for', async () => {
    await openDetails()
    expect(screen.getByTestId('routine-details-trigger-delivery')).toHaveTextContent(
      /server's own clock/i,
    )
  })
})

describe('Routines overlay reaches the operations the shared editor already offers', () => {
  it('opens the shared editor for an existing routine from the details panel', async () => {
    await openDetails()
    expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('routine-details-edit'))

    const dialog = await screen.findByTestId('routine-editor-dialog')
    // The same editor, carrying the row — not a second editor surface.
    expect(within(dialog).getByLabelText('Name')).toHaveValue('Nightly review')
    expect(within(dialog).getByTestId('routine-target-seat')).toHaveTextContent('codey')
    expect(within(dialog).queryByTestId('routine-seat-picker-toggle')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Delete' })).toBeInTheDocument()
  })

  it('creates a routine from the header without needing a hovered day cell', async () => {
    renderOverlay()
    // The per-day `+` is hover-gated; this is the entry a touch screen and a
    // keyboard can actually reach.
    fireEvent.click(screen.getByTestId('calendar-new-routine'))

    const dialog = await screen.findByTestId('routine-editor-dialog')
    expect(within(dialog).getByLabelText('Trigger')).toHaveValue('github_pr_merged')
    expect(within(dialog).queryByLabelText('Run at')).not.toBeInTheDocument()
    expect(within(dialog).getByTestId('routine-target-seat')).toHaveTextContent('codey')
  })

  it('hands the editor the seat catalog so creation can name the acting seat', async () => {
    renderOverlay()
    fireEvent.click(screen.getByTestId('calendar-new-routine'))

    const dialog = await screen.findByTestId('routine-editor-dialog')
    fireEvent.click(within(dialog).getByTestId('routine-seat-picker-toggle'))
    await waitFor(() =>
      expect(within(dialog).getByTestId('routine-seat-option-reviewer')).toBeInTheDocument(),
    )
  })
})