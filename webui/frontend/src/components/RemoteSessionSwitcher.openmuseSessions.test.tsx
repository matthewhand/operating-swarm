/**
 * A sessions-only remote must be able to reach ALL of its sessions from the
 * one control that is left — and must still reach them after the modal is
 * closed and re-opened, which is where a cached first page used to hide the
 * rest.
 *
 * The fixture is an OpenMuse instance with two tasks. Their titles are the
 * prompt strings an OpenMuse "agent" would have shown in the navbar Agent
 * picker; here they are session rows and they belong in this list. Both of
 * them, never the first one alone.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import RemoteSessionSwitcher from './RemoteSessionSwitcher'
import { rememberSession, remoteKey } from '../lib/selectedSessionLabel'

/** What `POST /v1/remotes/openmuse/operate/ {"op":"list"}` answers. */
const TWO_TASK_LIST = {
  remote: 'openmuse',
  op: 'list',
  ok: true,
  detail: 'OpenMuse listed 2 of 2 task(s) via GET /api/agent/tasks',
  http_status: 200,
  data: {
    tasks: [
      { id: 'task-a', title: 'Reply with exactly: OK', snippet: 'completed', source: 'openmuse' },
      {
        id: 'task-b',
        title: 'Reply with exactly the word PONG',
        snippet: 'running',
        source: 'openmuse',
      },
    ],
    rows_are: 'tasks',
    resume_key: 'task_id',
    sessions: [
      { id: 'task-a', title: 'Reply with exactly: OK', snippet: 'completed', source: 'openmuse' },
      {
        id: 'task-b',
        title: 'Reply with exactly the word PONG',
        snippet: 'running',
        source: 'openmuse',
      },
    ],
    // A sessions-only harness has no roster. Absent would be read as "unknown"
    // by `ombBotsFromOperate`; an explicit empty list is the honest answer.
    agents: [],
    bots: [],
    source: 'openmuse',
  },
}

function stubListFetch() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    return {
      ok: true,
      status: 200,
      json: async () => TWO_TASK_LIST,
      headers: { get: () => null },
      url,
    } as unknown as Response
  })
}

function mountSwitcher(onSelectSession = vi.fn(), selectedSession = '') {
  render(
    <RemoteSessionSwitcher
      selectedSession={selectedSession}
      remoteId="openmuse"
      remoteKind="openmuse"
      remoteTitle="OpenMuse"
      onSelectSession={onSelectSession}
    />,
  )
  return onSelectSession
}

async function openSessions() {
  fireEvent.click(screen.getByTestId('os-remote-session-switcher'))
  return screen.findByRole('dialog', { name: 'OpenMuse sessions' })
}

function listedRowIds(): Array<string | null> {
  return within(screen.getByRole('dialog'))
    .getAllByRole('option')
    .map((row) => row.getAttribute('data-session-id'))
}

beforeEach(() => {
  vi.stubGlobal('fetch', stubListFetch())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a sessions-only remote lists every session', () => {
  it('lists both tasks, not just the first', async () => {
    mountSwitcher()
    await openSessions()
    expect(listedRowIds()).toEqual(['openmuse:task-a', 'openmuse:task-b'])
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Reply with exactly: OK')).toBeInTheDocument()
    expect(within(dialog).getByText('Reply with exactly the word PONG')).toBeInTheDocument()
  })

  it('keeps a remembered session title in the tooltip and picker, not the navbar, and resumes by task id', async () => {
    rememberSession(remoteKey('openmuse', 'task-a'), { title: 'Reply with exactly: OK' })
    const onSelectSession = mountSwitcher(vi.fn(), 'task-a')
    const trigger = screen.getByRole('button', { name: 'Select OpenMuse session' })
    expect(trigger).toHaveAttribute('title', 'Reply with exactly: OK')
    expect(trigger).toHaveClass('btn-square')
    expect(trigger.textContent).toBe('')
    const dialog = await openSessions()
    expect(within(dialog).getByText('Reply with exactly: OK')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByText('Reply with exactly the word PONG'))
    expect(onSelectSession).toHaveBeenCalledWith('task-b')
  })

  it('still lists the full set after a close and re-open', async () => {
    // Reload-equivalent: the picker re-reads the remote on every open, so a
    // second open must not serve a stale first-only cache.
    mountSwitcher()
    await openSessions()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    await openSessions()
    expect(listedRowIds()).toEqual(['openmuse:task-a', 'openmuse:task-b'])
  })

  it('filters across the whole set rather than the first row', async () => {
    mountSwitcher()
    await openSessions()
    fireEvent.change(screen.getByRole('combobox', { name: /Filter sessions/i }), {
      target: { value: 'PONG' },
    })
    await waitFor(() => expect(listedRowIds()).toEqual(['openmuse:task-b']))
  })

  it('lists a long history whole, with no first-page cap', async () => {
    // A cap that quietly dropped the tail would look identical to "the sessions
    // surface only shows the first session", so the whole set is asserted.
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: `task-${String(i).padStart(2, '0')}`,
      title: `Session ${i}`,
      snippet: 'completed',
      source: 'openmuse',
    }))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          remote: 'openmuse',
          op: 'list',
          ok: true,
          detail: `OpenMuse listed ${many.length} of ${many.length} task(s)`,
          data: { sessions: many, tasks: many, agents: [], bots: [], rows_are: 'tasks' },
        }),
        headers: { get: () => null },
      })),
    )
    mountSwitcher()
    await openSessions()
    expect(listedRowIds()).toHaveLength(25)
  })
})
