/**
 * The state resolvers, tested at the seam where the payload becomes a sentence.
 *
 * Both are pure functions over data the server actually sends, so every case
 * here is a payload shape rather than a mock of the conclusion. The point is the
 * ORDER of the questions: a request failure outranks the query, rows outrank
 * every message, and "not asked yet" is never "there is nothing".
 */
import { describe, expect, it } from 'vitest'
import {
  cliSessionListState,
  cliSessionPickerStatus,
  type CliSessionList,
} from '../cliSessions'
import { osSessionListState, osSessionPickerStatus } from '../agentSessions'

function list(over: Partial<CliSessionList> = {}): CliSessionList {
  return {
    object: 'cli_session_list',
    agent_id: 'cli_agent',
    cli: 'grok',
    can_list: true,
    list_capability: 'works',
    sessions: [],
    recent: [],
    empty_reason: null,
    warning: null,
    activity_sot: 'provider',
    ...over,
  }
}

describe('cliSessionListState', () => {
  it('reads "never asked yet" as loading, not as an empty store', () => {
    expect(cliSessionListState({ list: null })).toEqual({
      status: 'loading',
      message: 'Loading sessions…',
    })
    expect(cliSessionListState({ loading: true, list: list({ can_list: false }) }).status).toBe(
      'loading',
    )
  })

  it('keeps the transport’s words for a failed request', () => {
    expect(cliSessionListState({ error: 'Failed to fetch' })).toEqual({
      status: 'request-error',
      message: 'Failed to fetch',
    })
    // A load in flight outranks a stale error from a previous open.
    expect(cliSessionListState({ loading: true, error: 'Failed to fetch' }).status).toBe(
      'loading',
    )
  })

  it('separates the two declared capabilities from a failure', () => {
    expect(
      cliSessionListState({
        list: list({ can_list: false, list_capability: 'paste-only' }),
      }).status,
    ).toBe('paste-only')
    expect(
      cliSessionListState({
        list: list({ can_list: false, list_capability: 'unsupported' }),
      }).status,
    ).toBe('unsupported')
  })

  it('reports a failed provider list command instead of an empty store', () => {
    // What `list_cli_sessions` sends when the list command times out, exits
    // non-zero or is missing: can_list stays true and empty_reason still reads
    // "No sessions found", so only `warning` distinguishes them.
    const state = cliSessionListState({
      list: list({ warning: 'Session list timed out', empty_reason: 'No sessions found' }),
    })
    expect(state).toEqual({ status: 'list-failed', message: 'Session list timed out' })
  })

  it('lets rows outrank every message, keeping a warning as a note', () => {
    const rows = [
      { id: 'a', title: 'A', snippet: '', updated_at: '', source: 'provider' as const },
    ]
    expect(cliSessionListState({ list: list({ sessions: rows }) })).toEqual({
      status: 'rows',
      message: '',
    })
    expect(
      cliSessionListState({ list: list({ sessions: rows, warning: 'grok: list exited 1' }) }),
    ).toEqual({ status: 'rows', message: 'grok: list exited 1' })
  })

  it('prefers the server’s own sentence and falls back to a named default', () => {
    expect(
      cliSessionListState({ list: list({ empty_reason: 'No sessions for that folder' }) }),
    ).toEqual({ status: 'empty', message: 'No sessions for that folder' })
    expect(cliSessionListState({ list: list() })).toEqual({
      status: 'empty',
      message: 'No sessions found',
    })
  })
})

describe('cliSessionPickerStatus', () => {
  it('reports loading even while rows from a previous open are still on screen', () => {
    const state = cliSessionListState({ loading: true })
    expect(cliSessionPickerStatus(state, 0, '')).toEqual({
      status: 'loading',
      label: 'Loading sessions…',
    })
  })

  it('says no-match only when rows existed and the filter removed them', () => {
    const oneRow = {
      id: 'a',
      title: 'A',
      snippet: '',
      updated_at: '',
      source: 'provider' as const,
    }
    const withRows = cliSessionListState({ list: list({ sessions: [oneRow] }) })
    expect(withRows.status).toBe('rows')
    expect(cliSessionPickerStatus(withRows, 0, 'zzz')).toEqual({
      status: 'no-match',
      label: 'No sessions match “zzz”',
    })
    // A seat with no sessions at all stays `empty`: a keystroke cannot
    // manufacture the rows that a no-match presupposes, and the operator's
    // real answer is that the store is empty.
    const noRows = cliSessionListState({
      list: list({ sessions: [], empty_reason: 'No sessions found' }),
    })
    expect(cliSessionPickerStatus(noRows, 0, 'zzz')).toEqual({
      status: 'empty',
      label: 'No sessions found',
    })
  })

  it('lets a failure outrank the query, so a real error is not relabelled', () => {
    const failed = cliSessionListState({ error: '500 from /v1/cli-sessions/' })
    expect(cliSessionPickerStatus(failed, 0, 'zzz')).toEqual({
      status: 'request-error',
      label: '500 from /v1/cli-sessions/',
    })
    const listFailed = cliSessionListState({ list: list({ warning: 'list exited 1' }) })
    expect(cliSessionPickerStatus(listFailed, 0, 'zzz')).toEqual({
      status: 'list-failed',
      label: 'list exited 1',
    })
  })

  it('adds no row at all when there is nothing to report', () => {
    const rows = cliSessionListState({
      list: list({
        sessions: [{ id: 'a', title: 'A', snippet: '', updated_at: '', source: 'provider' as const }],
      }),
    })
    expect(cliSessionPickerStatus(rows, 2, '')).toBeNull()
    // …and exactly one when there is: the partial-list note, beside the rows.
    const partial = cliSessionListState({
      list: list({
        sessions: [{ id: 'a', title: 'A', snippet: '', updated_at: '', source: 'provider' as const }],
        warning: 'list exited 1',
      }),
    })
    expect(cliSessionPickerStatus(partial, 1, '')).toEqual({
      status: 'rows',
      label: 'list exited 1',
    })
  })
})

describe('osSessionListState', () => {
  it('reads not-asked-yet as loading and a failure as a failure', () => {
    expect(osSessionListState({ rows: null })).toEqual({
      status: 'loading',
      message: 'Loading sessions…',
    })
    expect(osSessionListState({ loading: true })).toEqual({
      status: 'loading',
      message: 'Loading sessions…',
    })
    expect(osSessionListState({ error: 'Not Found' })).toEqual({
      status: 'request-error',
      message: 'Not Found',
    })
  })

  it('distinguishes a loaded-empty seat from rows', () => {
    expect(osSessionListState({ rows: [] })).toEqual({
      status: 'empty',
      message: 'no sessions yet',
    })
    expect(osSessionListState({ rows: [{ id: 'c-1' }] })).toEqual({
      status: 'rows',
      message: '',
    })
  })
})

describe('osSessionPickerStatus', () => {
  it('reports loading, then no-match, then the seat’s own answer', () => {
    expect(osSessionPickerStatus(osSessionListState({ loading: true }), 0, '')).toEqual({
      status: 'loading',
      label: 'Loading sessions…',
    })
    const rows = osSessionListState({ rows: [{ id: 'c-1' }] })
    expect(osSessionPickerStatus(rows, 0, 'zzz')).toEqual({
      status: 'no-match',
      label: 'No sessions match “zzz”',
    })
    expect(osSessionPickerStatus(rows, 1, 'zzz')).toBeNull()
    expect(osSessionPickerStatus(osSessionListState({ rows: [] }), 0, 'zzz')).toEqual({
      status: 'empty',
      label: 'no sessions yet',
    })
  })

  it('lets a failure outrank the query', () => {
    const failed = osSessionListState({ error: 'Not Found' })
    expect(osSessionPickerStatus(failed, 0, 'zzz')).toEqual({
      status: 'request-error',
      label: 'Not Found',
    })
  })
})