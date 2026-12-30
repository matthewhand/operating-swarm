/**
 * #2567 — the Routines editor timezone picker defaults to the browser zone
 * and shows the next run in that zone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { RoutineEditorDialog } from './RoutineEditorDialog'
import type { Routine } from '../lib/routines'

const TOKEN_KEY = 'swarm_api_token'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(TOKEN_KEY, 'fixture-token')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => json({ object: 'list', profiles: [], tools: [], items: [] })),
  )
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
    locale: 'en-AU',
    calendar: 'gregory',
    numberingSystem: 'latn',
    timeZone: 'Australia/Sydney',
  } as Intl.ResolvedDateTimeFormatOptions)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('routine cron timezone picker', () => {
  it('defaults a new cron trigger to the browser timezone', () => {
    render(
      <RoutineEditorDialog
        open
        onClose={() => {}}
        prefill={{ agentId: 'codey' }}
      />,
    )

    fireEvent.change(screen.getByLabelText('Trigger'), { target: { value: 'cron' } })

    const picker = screen.getByTestId('routine-timezone-picker')
    expect(picker).toHaveValue('Australia/Sydney')
    expect(screen.getByLabelText('Timezone')).toBe(picker)
  })

  it('shows the next run in the selected timezone', () => {
    const initial: Routine = {
      id: 'r-1',
      name: 'Monthly standup',
      instruction: 'Draft the standup notes.',
      active: true,
      agent_id: 'codey',
      model: '',
      trigger: {
        kind: 'cron',
        expression: '0 9 1 * *',
        timezone: 'Australia/Sydney',
      },
      next_run: '2026-11-01T09:00:00+11:00',
      history: [],
    }

    render(<RoutineEditorDialog open onClose={() => {}} initial={initial} />)

    expect(screen.getByTestId('routine-timezone-picker')).toHaveValue('Australia/Sydney')
    const nextRun = screen.getByTestId('routine-next-run')
    expect(nextRun).toHaveTextContent(/next run/i)
    expect(nextRun.textContent).toMatch(/2026-11-01/)
    expect(nextRun.textContent).toMatch(/09:00/)
    expect(nextRun.textContent).toMatch(/\+11:00|AEDT|GMT\+11/)
  })

  it('keeps the stored civil time when the picker changes before save', () => {
    const initial: Routine = {
      id: 'r-1',
      name: 'Monthly standup',
      instruction: 'Draft the standup notes.',
      active: true,
      agent_id: 'codey',
      model: '',
      trigger: {
        kind: 'cron',
        expression: '0 9 1 * *',
        timezone: 'Australia/Sydney',
      },
      next_run: '2026-11-01T09:00:00+11:00',
      history: [],
    }

    render(<RoutineEditorDialog open onClose={() => {}} initial={initial} />)
    fireEvent.change(screen.getByTestId('routine-timezone-picker'), {
      target: { value: 'UTC' },
    })

    const nextRun = screen.getByTestId('routine-next-run')
    expect(nextRun.textContent).toMatch(/2026-11-01/)
    expect(nextRun.textContent).toMatch(/09:00/)
    expect(nextRun.textContent).toMatch(/\+11:00|GMT\+11/)
    expect(nextRun.textContent).not.toMatch(/22:00/)
  })

  it('treats a legacy cron without timezone as UTC', () => {
    const initial: Routine = {
      id: 'r-legacy',
      name: 'Legacy monthly',
      instruction: 'Keep UTC.',
      active: true,
      agent_id: 'codey',
      model: '',
      trigger: { kind: 'cron', expression: '0 9 1 * *' },
      next_run: '2026-11-01T09:00:00+00:00',
      history: [],
    }

    render(<RoutineEditorDialog open onClose={() => {}} initial={initial} />)

    expect(screen.getByTestId('routine-timezone-picker')).toHaveValue('UTC')
    expect(screen.getByTestId('routine-next-run').textContent).toMatch(/\+00:00|UTC|GMT/)
  })
})
