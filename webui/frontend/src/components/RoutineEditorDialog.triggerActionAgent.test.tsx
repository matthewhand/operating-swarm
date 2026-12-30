/**
 * The routine editor answers three questions, in this order: when it runs,
 * what it does, and which seat acts.
 *
 * Before this the body rendered Name → Agent Instructions → When to run, so the
 * action came before its own trigger, and the acting seat was resolved into a
 * variable (`targetAgent`) that no JSX ever read — a routine opened with nothing
 * in context was saved under the literal `api_agent` while the editor said
 * nothing about it.
 *
 * These mount the real dialog and drive the real `lib/routines` client against
 * an authenticated fetch fixture, so the paths, verbs and tokens asserted here
 * are the ones a browser sends. No routine is ever executed: this file never
 * calls `run-now`, and `Test` stays the server's dry-run preview.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { RoutineEditorDialog } from './RoutineEditorDialog'
import type { Routine, RoutineSeatRow } from '../lib/routines'

const TOKEN = 'fixture-token'
const TOKEN_KEY = 'swarm_api_token'

interface Call {
  method: string
  path: string
  authorization: string | null
  body: unknown
}

const calls: Call[] = []
/** Held closed until a test releases it, so a save can be caught in flight. */
let patchGate: Promise<void> | null = null

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function record(input: RequestInfo | URL, init?: RequestInit): Call {
  const raw = typeof init?.body === 'string' ? init.body : null
  const call: Call = {
    method: (init?.method || 'GET').toUpperCase(),
    path: String(input),
    authorization: ((init?.headers || {}) as Record<string, string>).Authorization || null,
    body: raw ? JSON.parse(raw) : null,
  }
  calls.push(call)
  return call
}

const SEAT_ROWS: RoutineSeatRow[] = [
  { id: 'codey', name: 'Codey', kind: 'api' },
  { id: 'reviewer', name: 'Reviewer', kind: 'cli' },
  { id: 'release-bot', kind: 'api' },
]

const PERSISTED: Routine = {
  id: 'r-1',
  name: 'Ship notes',
  instruction: 'Summarize the merge.',
  active: true,
  agent_id: 'codey',
  model: '',
  trigger: { kind: 'cron', expression: '0 3 * * *' },
  history: [],
}

/**
 * The fixture the browser talks to: real `Response`s, a bearer token read from
 * the same storage key `lib/api/client.ts` reads, and a switchable gate on
 * PATCH so the in-flight case can be closed underneath the dialog.
 */
function installFixture(overrides: Partial<Record<string, (call: Call) => Response>> = {}) {
  calls.length = 0
  patchGate = null
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call = record(input, init)
      const override = overrides[`${call.method} ${call.path}`] || overrides[call.method]
      if (override) return override(call)
      if (call.path.endsWith('/test-run/')) {
        return json({ ...PERSISTED, object: 'routine_dry_run', dry_run: true, preview: {} })
      }
      if (call.method === 'POST' && /\/v1\/agents\/[^/]+\/routines\/$/.test(call.path)) {
        const agentId = decodeURIComponent(call.path.split('/')[3])
        return json({ ...PERSISTED, id: 'r-new', agent_id: agentId, active: true }, 201)
      }
      if (call.method === 'PATCH') {
        if (patchGate) await patchGate
        return json({ ...PERSISTED, ...((call.body || {}) as Partial<Routine>) })
      }
      if (call.method === 'DELETE') return new Response(null, { status: 204 })
      if (call.method === 'GET') {
        return json({ object: 'list', profiles: [], tools: [], tool_suggestions: [], items: [] })
      }
      return json({ error: 'Unexpected fixture call' }, 500)
    }),
  )
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem(TOKEN_KEY, TOKEN)
  installFixture()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

function createDialog(props: {
  prefill?: { date?: string; agentId?: string } | null
  initial?: Routine | null
  agentId?: string
  agents?: RoutineSeatRow[]
  onClose?: () => void
  onSaved?: (routine: Routine) => void
} = {}) {
  return render(
    <RoutineEditorDialog
      open
      onClose={props.onClose ?? (() => {})}
      onSaved={props.onSaved}
      prefill={props.prefill ?? null}
      initial={props.initial ?? null}
      agentId={props.agentId}
      agents={props.agents}
    />,
  )
}

/**
 * A `<fieldset>`'s accessible name comes from its `<legend>`, and the step
 * number inside it is `aria-hidden`, so each stage is reachable by the name an
 * operator would say rather than by a test id.
 */
function stageByName(name: string): HTMLElement {
  return screen.getByRole('group', { name })
}

describe('routine editor frames a routine as trigger → action → acting seat', () => {
  it('orders the three stages the way a routine is decided', () => {
    createDialog({ prefill: { agentId: 'codey' } })

    // DOM order, not source order: a fieldset moved back below the instruction
    // block has to turn this red.
    const triggerStage = stageByName('When to run')
    const actionStage = stageByName('What to do')
    const agentStage = stageByName('Runs as')

    expect(
      triggerStage.compareDocumentPosition(actionStage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      actionStage.compareDocumentPosition(agentStage) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    // Inside the stage, the instruction is the action — not the gate.
    expect(
      triggerStage.compareDocumentPosition(screen.getByLabelText('Agent Instructions')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(stageByName('What to do')).toContainElement(
      screen.getByLabelText('Agent Instructions'),
    )
  })

  it('names the acting seat the host resolved, using the catalog display name', () => {
    createDialog({ prefill: { agentId: 'codey' }, agents: SEAT_ROWS })

    const target = screen.getByTestId('routine-target-seat')
    expect(target).toHaveTextContent('Codey')
    expect(target).toHaveTextContent('codey')
    expect(screen.queryByTestId('routine-seat-fallback')).not.toBeInTheDocument()
  })

  it('names the api_agent fallback instead of applying it silently', () => {
    // No prefill seat and no `agentId` prop: the old code POSTed to
    // 'api_agent' and rendered nothing at all.
    createDialog({ prefill: {}, agents: SEAT_ROWS })

    expect(screen.getByTestId('routine-target-seat')).toHaveTextContent('api_agent')
    expect(screen.getByTestId('routine-seat-fallback')).toHaveTextContent('api_agent')
  })

  it('offers no seat picker for a persisted routine and shows the seat that owns it', () => {
    createDialog({ initial: { ...PERSISTED, agent_id: 'reviewer' }, agents: SEAT_ROWS })

    expect(screen.getByTestId('routine-target-seat')).toHaveTextContent('Reviewer')
    expect(screen.queryByTestId('routine-seat-picker-toggle')).not.toBeInTheDocument()
    expect(screen.getByTestId('routine-seat-help')).toHaveTextContent(/cannot be changed here/i)
  })

  it('filters the existing seats and files the routine under the one picked', async () => {
    createDialog({ prefill: {}, agents: SEAT_ROWS })

    fireEvent.click(screen.getByTestId('routine-seat-picker-toggle'))
    fireEvent.change(screen.getByLabelText('Search seats'), { target: { value: 'rel' } })
    expect(screen.getByTestId('routine-seat-option-release-bot')).toBeInTheDocument()
    expect(screen.queryByTestId('routine-seat-option-codey')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('routine-seat-option-release-bot'))
    expect(screen.getByTestId('routine-target-seat')).toHaveTextContent('release-bot')
    // The seat is no longer a default nobody chose.
    expect(screen.queryByTestId('routine-seat-fallback')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('routine-editor-save'))

    // The pick is the URL the routine is filed under, not a local-only field.
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true))
    const post = calls.find((call) => call.method === 'POST')!
    expect(post.path).toBe('/v1/agents/release-bot/routines/')
    expect(post.authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('reports an empty seat search instead of rendering an empty list', () => {
    createDialog({ prefill: {}, agents: SEAT_ROWS })
    fireEvent.click(screen.getByTestId('routine-seat-picker-toggle'))
    fireEvent.change(screen.getByLabelText('Search seats'), { target: { value: 'zzz' } })
    expect(screen.getByTestId('routine-seat-empty')).toHaveTextContent('zzz')
    expect(screen.getByTestId('routine-seat-picker-toggle')).toBeInTheDocument()
  })
})

describe('routine editor states what each trigger kind actually waits for', () => {
  it('says a GitHub trigger needs a delivered event', () => {
    createDialog({ prefill: { agentId: 'codey' } })
    expect(screen.getByTestId('routine-trigger-delivery')).toHaveTextContent(
      /only when a merge event is delivered/i,
    )

    fireEvent.change(screen.getByLabelText('Trigger'), { target: { value: 'github_event' } })
    expect(screen.getByTestId('routine-trigger-delivery')).toHaveTextContent(
      /only when a matching GitHub webhook is delivered/i,
    )
  })

  it('says a clock trigger is fired by the server process, not by a subscription', () => {
    createDialog({ prefill: { agentId: 'codey' } })
    fireEvent.change(screen.getByLabelText('Trigger'), { target: { value: 'cron' } })
    expect(screen.getByTestId('routine-trigger-delivery')).toHaveTextContent(
      /server's own clock/i,
    )
  })

  it('says a mailbox trigger needs a delivered message', () => {
    createDialog({ prefill: { agentId: 'codey' } })
    fireEvent.change(screen.getByLabelText('Trigger'), { target: { value: 'mailbox_message' } })
    expect(screen.getByTestId('routine-trigger-delivery')).toHaveTextContent(
      /only when a matching mailbox message is delivered/i,
    )
  })
})

describe('routine editor writes through the same authenticated routine endpoints', () => {
  it('pauses a persisted routine with a PATCH against its own seat', async () => {
    createDialog({ initial: PERSISTED })

    fireEvent.click(screen.getByRole('switch', { name: 'Armed' }))

    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true))
    const patch = calls.find((call) => call.method === 'PATCH')!
    expect(patch.path).toBe('/v1/agents/codey/routines/r-1/')
    expect(patch.authorization).toBe(`Bearer ${TOKEN}`)
    expect(patch.body).toEqual({ active: false })
  })

  it('surfaces the server message when a save is refused, and keeps the draft open', async () => {
    installFixture({
      PATCH: () => json({ error: 'Routine is locked by a running job.' }, 409),
    })
    const onClose = vi.fn()
    createDialog({ initial: PERSISTED, onClose })

    fireEvent.click(screen.getByRole('switch', { name: 'Armed' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Routine is locked by a running job.')
    expect(screen.getByTestId('routine-editor-dialog')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reports a refused delete and does not close', async () => {
    installFixture({
      DELETE: () => json({ error: 'Routine not found.' }, 404),
    })
    const onClose = vi.fn()
    const onSaved = vi.fn()
    createDialog({ initial: PERSISTED, onClose, onSaved })

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Routine not found.')
    expect(onSaved).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByTestId('routine-editor-dialog')).toBeInTheDocument()
  })

  it('re-reads the server row after a save, so what is shown afterwards is what was stored', async () => {
    // The fixture answers the PATCH with a renamed row; the editor must take
    // the server's value rather than keep its local draft.
    installFixture({
      PATCH: () => json({ ...PERSISTED, name: 'Server name' }),
    })
    createDialog({ initial: PERSISTED })

    fireEvent.click(screen.getByTestId('routine-editor-save'))
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('Server name'))
  })
})

describe('routine editor in-flight and unmount handling', () => {
  it('does not call back into a host that closed the dialog mid-save', async () => {
    let release = (): void => {}
    patchGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const onSaved = vi.fn()
    const onClose = vi.fn()
    const view = createDialog({ initial: PERSISTED, onSaved, onClose })

    fireEvent.click(screen.getByTestId('routine-editor-save'))
    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true))

    // The calendar closes the editor by unmounting it, not by hiding it.
    view.unmount()
    onSaved.mockClear()
    onClose.mockClear()

    await act(async () => {
      release()
      await Promise.resolve()
    })

    expect(onSaved).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    patchGate = null
  })

  it('still reports a save that fails after the dialog was closed, without throwing', async () => {
    installFixture({
      PATCH: () => json({ error: 'Routine is locked by a running job.' }, 409),
    })
    const view = createDialog({ initial: PERSISTED })

    fireEvent.click(screen.getByRole('switch', { name: 'Armed' }))
    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true))
    view.unmount()

    // The rejection is consumed by the component; nothing escapes to the host.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(screen.queryByTestId('routine-editor-dialog')).not.toBeInTheDocument()
  })
})
it('global routine creation preserves the named legacy CLI target, and labels native scheduling separately', async()=>{
  installFixture({
    'GET /v1/agents/reviewer/activity/?capability=1':()=>json({supported:false,computer_supported:false}),
    'GET /v1/agents/reviewer/profile-routines/':()=>json({supported:false}),
    'GET /v1/agents/codey/activity/?capability=1':()=>json({supported:true,computer_supported:true}),
    'GET /v1/agents/codey/profile-routines/':()=>json({supported:true}),
  })
  render(<RoutineEditorDialog open onClose={vi.fn()} showGlobalProviderCapability
    prefill={{agentId:'reviewer'}} agents={SEAT_ROWS}/>)
  expect(await screen.findByText(/Native scheduler and conversation schedules are not exposed/)).toBeVisible()
  const save=screen.getByTestId('routine-editor-save')
  expect(save).toBeEnabled()
  fireEvent.click(screen.getByTestId('routine-seat-picker-toggle'))
  fireEvent.click(screen.getByTestId('routine-seat-option-codey'))
  expect(await screen.findByText('API seat · conversation schedules supported.')).toBeVisible()
  expect(save).toBeEnabled()
  fireEvent.click(screen.getByTestId('routine-seat-picker-toggle'))
  fireEvent.click(screen.getByTestId('routine-seat-option-reviewer'))
  await screen.findByText(/Native scheduler and conversation schedules are not exposed/)
  fireEvent.click(save)
  await waitFor(()=>expect(calls.some(call=>call.method==='POST'&&call.path==='/v1/agents/reviewer/routines/')).toBe(true))
})
