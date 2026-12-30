import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../api'
import * as agentFolder from '../agentFolder'
import { fetchCliSessions } from '../cliSessions'

/**
 * The rail's activity sweep reduces each session list to a single `updated_at`
 * and never reads a title. The qwen store builds one by opening every session
 * file and parsing its first 40 lines, so a store of a few thousand sessions
 * costs a few thousand opens and a hundred thousand parses to produce values this
 * path discards. The `titles=0` parameter is what avoids that, and it has to
 * reach the wire — a capability on the server that no caller asks for is not a
 * fix, it is a branch nobody takes.
 *
 * These pin the request shape. The behaviour they protect is pinned on the Python
 * side by the qwen title tests, which fail if the flag stops skipping the parse.
 */
const LIST = {
  object: 'cli_session_list',
  agent_id: 'cli_agent',
  cli: 'qwen',
  can_list: true,
  sessions: [],
  recent: [],
  empty_reason: null,
  activity_sot: 'swarm',
} as any

describe('fetchCliSessions title suppression', () => {
  let getSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    getSpy = vi.spyOn(api, 'apiGet').mockResolvedValue(LIST)
  })
  afterEach(() => vi.restoreAllMocks())

  const url = () => String(getSpy.mock.calls[0][0])

  it('omits titles by default, so the picker is byte-identical', async () => {
    await fetchCliSessions('cli_agent', 'qwen')
    expect(url()).not.toContain('titles')
  })

  it('sends titles=0 when the caller opts out', async () => {
    await fetchCliSessions('cli_agent', 'qwen', { titles: false })
    expect(url()).toContain('titles=0')
  })

  it('keeps titles for an explicit true, rather than treating it as absent', async () => {
    // A picker passing `titles: true` must not have its prompts suppressed by a
    // falsy check on the wrong side. The parameter only ever disables.
    await fetchCliSessions('cli_agent', 'qwen', { titles: true })
    expect(url()).not.toContain('titles')
  })

  it('suppresses titles without disturbing the folder parameter', async () => {
    // The two parameters are independent. A bug that rebuilt the query string
    // wholesale would keep `titles=0` and drop `folder`, and that is the
    // direction which silently lists the wrong sessions.
    vi.spyOn(agentFolder, 'folderRequestValue').mockReturnValue('/home/dev/tool')
    await fetchCliSessions('cli_agent', 'qwen', { titles: false })
    expect(url()).toContain('titles=0')
    expect(url()).toContain('folder=%2Fhome%2Fdev%2Ftool')
  })
})
