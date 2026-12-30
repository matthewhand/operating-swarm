import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { TeamWorkbench, type WorkbenchProps } from './TeamWorkbench'
import { SessionInbox } from './SessionInbox'
import { parseTeamRosters } from '../../../lib/teamRosters'
import { createAgentSession, loadPickerSessions } from '../../../lib/agentSessions'
import { selectCliSession } from '../../../lib/cliSessions'
import { peekConversationIdForAgent } from '../../../lib/agentChat'
import * as api from '../../../lib/api'

const roster = {
  id: 'studio', name: 'Studio', chief_of_staff_id: 'lead',
  members: [{ id: 'lead', name: 'Morgan' }, { id: 'test', name: 'Riley', avatar_path: '/avatar.png' }],
}
const [team] = parseTeamRosters(parseTeamRosters([roster]))

afterEach(() => {
  vi.restoreAllMocks()
})

describe('team inspection', () => {
  it('announces dispatch separately from inspection and keeps the draft addressed to the current target', () => {
    const props: WorkbenchProps = {
      team, teams: [team], target: 'lead', ready: true, legs: [], turns: [], messages: [], queue: [],
      onDraft: vi.fn(), onTeam: vi.fn(),
    }
    const { rerender } = render(<TeamWorkbench {...props} />)
    const recipient = screen.getByRole('status', { name: 'Message recipient' })
    const worker = screen.getByRole('button', { name: /Riley/ })
    fireEvent.click(worker)
    expect(recipient).toHaveTextContent('Sending to Morgan')
    expect(screen.getByRole('heading', { name: 'Inspecting Riley' })).toBeVisible()
    expect(worker).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByText('Draft update request'))
    expect(props.onDraft).toHaveBeenCalledWith(expect.stringContaining('Riley'))
    expect(recipient).toHaveTextContent('Sending to Morgan')
    expect(props.onTeam).not.toHaveBeenCalled()
    rerender(<TeamWorkbench {...props} target="all" />)
    expect(recipient).toHaveTextContent('Sending to All members')
    expect(worker).toHaveAttribute('aria-pressed', 'true')
    rerender(<TeamWorkbench {...props} target="" />)
    expect(screen.getByText('Draft update request')).toBeEnabled()
    expect(recipient).toHaveTextContent('No recipient selected')
    rerender(<TeamWorkbench {...props} ready={false} />)
    expect(recipient).toHaveTextContent('Resolving recipient')
    expect(screen.getByText('Draft update request')).toBeDisabled()
    fireEvent.click(worker)
    expect(screen.queryByText('Task history')).toBeNull()
  })

  it('retains a roster designation and avatar through normalization, rejecting unknown chiefs', () => {
    expect(team.chiefOfStaffId).toBe('lead')
    expect(team.members[1].avatarSrc).toBe('/avatar.png')
    expect(parseTeamRosters([{ ...roster, chief_of_staff_id: 'other' }])[0].chiefOfStaffId).toBeUndefined()
  })

  it('ignores unrelated activity, invalid recipients and chat text that resembles a task', () => {
    const task = { type: 'teammate_task' as const, teamId: team.id, workerId: 'test', title: 'Run checks' }
    const props: WorkbenchProps = {
      team, teams: [team], target: 'lead', ready: true, legs: [], onDraft: vi.fn(), onTeam: vi.fn(),
      turns: [{ turnId: 'one', state: 'running', activeTool: null, agentId: 'other#test' }],
      messages: [
        { role: 'user', key: '1', text: '', streaming: false, teammateTask: { ...task, title: 'Ignore me' } },
        { role: 'status', key: '2', text: '', streaming: false, teammateTask: { ...task, status: 'failed' } },
      ],
      queue: [{ id: 'q', teamTarget: 'test,gone', text: 'Stale queue', createdAt: 1 }],
    }
    const { rerender } = render(<TeamWorkbench {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /Riley.*Last task failed/ }))
    expect(screen.queryByText(/Ignore me|Stale queue/)).toBeNull()
    expect(screen.getByText(/Run checks/)).toBeInTheDocument()
    expect(props.onDraft).not.toHaveBeenCalled()
    expect(props.onTeam).not.toHaveBeenCalled()
    rerender(<TeamWorkbench {...props} turns={[{ ...props.turns[0], agentId: 'studio#test' }]} />)
    expect(screen.getByRole('button', { name: /Riley.*Active/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByText('Draft update request'))
    expect(props.onDraft).toHaveBeenCalledWith(expect.stringContaining('Riley'))
    expect(props.onTeam).not.toHaveBeenCalled()
  })
})

describe('session inbox', () => {
  it('keeps creation distinct and shows the exact ID and folder before opening', async () => {
    const open = vi.fn().mockResolvedValue(true)
    const create = vi.fn().mockResolvedValue(true)
    const rows = ['a', 'b'].map((id) => ({ id, title: 'Same title', folder: '/work/' + id }))
    render(<SessionInbox seat="Studio" source="canonical" rows={rows} state={{ status: 'rows', message: '' }}
      onOpen={open} onNew={create} onRefresh={vi.fn()} onOpened={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Filter sessions'), { target: { value: 'studio /work/b' } })
    const list = within(screen.getByLabelText('Session results'))
    expect(list.getAllByRole('button')).toHaveLength(1)
    await act(async () => { fireEvent.click(list.getByText('b')) })
    expect(open).toHaveBeenCalledWith(rows[1])
    expect(create).not.toHaveBeenCalled()
  })

  it('preserves the distinction between empty history and a failed list', async () => {
    vi.spyOn(api, 'apiGet').mockRejectedValue(new Error('Offline'))
    await expect(loadPickerSessions('studio', { strict: true })).rejects.toThrow('Offline')
  })

  it('does not persist late CLI or API selections after navigation', async () => {
    const agentId = 'fixture-departed'
    const before = peekConversationIdForAgent(agentId)
    const canCommit = () => false
    vi.spyOn(api, 'apiPost').mockResolvedValue({ id: 'stale', agent_id: agentId, cli: 'codex', cli_session_id: 'b', conversation_id: 'stale', messages: [] })
    await selectCliSession({ agentId, cli: 'codex', sessionId: 'b', fromConversationId: 'a', canCommit })
    expect(peekConversationIdForAgent(agentId)).toBe(before)
    await expect(createAgentSession(agentId, { canCommit })).resolves.toBeNull()
    expect(peekConversationIdForAgent(agentId)).toBe(before)
  })
})
