import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { ChatWorkspace } from './ChatWorkspace'
vi.mock('./AgentDockProfile',()=>({
  AgentDockActivity:()=>null, AgentDockHeader:()=>null, AgentDockRoutines:()=>null,
  AgentDockSettings:()=>null, AgentDockWorkspace:()=>null,
}))

const baseProps = {
  visible: true,
  narrow: false,
  seat: 'Paperclip',
  provider: 'paperclip',
  folder: '',
  conversation: 'remote-paperclip-1',
  scope: 'paperclip',
  workbench: {
    team: null,
    teams: [],
    target: '',
    ready: false,
    turns: [],
    onDraft: vi.fn(),
    onOpenTeam: vi.fn(),
    onSelectTarget: vi.fn(),
  } as never,
}

describe('ChatWorkspace capability gating (#2763)', () => {
  it('hides tab switcher when only one view applies', () => {
    render(
      <ChatWorkspace {...baseProps} showChat={true} showTeam={false}>
        <div>Thread</div>
      </ChatWorkspace>,
    )
    expect(screen.queryByRole('button', { name: 'Chat' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Inbox' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Team' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Conversation details' })).toBeInTheDocument()
  })

  it('retains Clear chat for conversation-capable seats', () => {
    const onClearChat = vi.fn()
    render(
      <ChatWorkspace {...baseProps} showChat={true} showTeam={false} onClearChat={onClearChat}>
        <div>Stale transcript</div>
      </ChatWorkspace>,
    )
    screen.getByRole('button', { name: 'Clear local chat' }).click()
    expect(onClearChat).toHaveBeenCalledTimes(1)
  })

  it('offers no Clear chat action for a task-only seat with saved history', () => {
    const onClearChat = vi.fn()
    render(<ChatWorkspace {...baseProps} taskOnly showTeam={false} onClearChat={onClearChat}>
      <div>Saved history</div>
    </ChatWorkspace>)
    expect(screen.getByText('Saved history')).toBeVisible()
    expect(screen.queryByRole('button', {name: 'Clear local chat'})).not.toBeInTheDocument()
    expect(onClearChat).not.toHaveBeenCalled()
  })
})

it('docks conversation details on desktop and preserves the composer when collapsed', () => {
  render(
    <ChatWorkspace {...baseProps} showTeam={false}>
      <textarea defaultValue="keep me" />
    </ChatWorkspace>,
  )
  const draft = screen.getByRole('textbox')
  const toggle = screen.getByRole('button', { name: 'Conversation details' })
  fireEvent.click(toggle)
  const details = screen.getByRole('complementary', { name: 'Conversation details' })
  expect(details).not.toHaveTextContent('remote-paperclip-1')
  expect(screen.getByRole('button', { name: 'Copy conversation ID' })).toBeVisible()
  fireEvent.click(toggle)
  expect(screen.queryByRole('complementary')).toBeNull()
  expect(screen.getByRole('textbox')).toBe(draft)
})

it('keeps history out of both inspector navigation surfaces and never treats a queued draft as a task', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  try {
    const workbench = { ...baseProps.workbench as object, team: {id:'team', members:[{id:'worker', name:'Jo'}]},
      ready:true, turns:[], legs:[], queue:[{id:'draft', text:'Unsent'}], messages:[] }
    const renderDock = (messages: unknown[]) => (
      <ChatWorkspace {...baseProps} navigationHost={host} inspector showTeam
        workbench={{ ...workbench, messages } as never}><textarea aria-label="Draft" /></ChatWorkspace>)
    const { rerender } = render(renderDock([]))
    fireEvent.click(screen.getByRole('button', {name:'Expand agent panel'}))
    fireEvent.click(screen.getByText('Preferences'))
    expect(screen.queryByText('Sessions')).toBeNull()
    expect(screen.queryByText('Agents')).toBeNull()
    expect(screen.queryByText('Open a team')).toBeNull()
    expect(screen.queryByText('Inbox')).toBeNull()
    expect(screen.queryByText('Tasks')).toBeNull()
    const task = {role:'status', key:'one', teammateTask:{ teamId:'other', workerId:'worker', title:'Test', status:'done' }}
    rerender(renderDock([task]))
    expect(screen.queryByText('Tasks')).toBeNull()
    rerender(renderDock([{ ...task, teammateTask: { ...task.teammateTask, teamId:'team' } }]))
    expect(screen.queryByText('Tasks')).toBeNull()
    expect(screen.queryByText('Test · Jo · done')).toBeNull()
    expect(screen.queryByText(/Unsent/)).toBeNull()
  } finally { host.remove() }
})

it('orders the actual API lifecycle tabs and retains Settings first for non-API profiles',()=>{
  const host = document.createElement('div')
  document.body.appendChild(host)
  try {
    const apiProfile={name:'API',editableId:'api_agent',activitySupported:true,ideas:true,routines:true,activity:{conversationId:'thread',messages:[]}}
    const view=(profile:typeof apiProfile|{name:string})=><ChatWorkspace {...baseProps} navigationHost={host} inspector profile={profile} showTeam={false}><div>Chat</div></ChatWorkspace>
    const {rerender}=render(view(apiProfile))
    fireEvent.click(screen.getByRole('button',{name:'Expand agent panel'}))
    const tabs=()=>within(screen.getByRole('group',{name:'Agent tools'})).getAllByRole('button').map(x=>x.textContent)
    expect(tabs()).toEqual(['Ideas','Goals','Routines','Activity','Settings'])
    expect(screen.getByRole('button',{name:'Settings'})).toHaveAttribute('aria-pressed','true')
    rerender(view({...apiProfile,ideas:false}))
    expect(tabs()).toEqual(['Settings','Activity','Routines'])
    fireEvent.click(screen.getByRole('button',{name:'Activity'}))
    expect(screen.getByRole('button',{name:'Activity'})).toHaveAttribute('aria-pressed','true')
    rerender(view({name:'CLI'}))
    expect(tabs()).toEqual(['Settings'])
    expect(screen.getByRole('button',{name:'Settings'})).toHaveAttribute('aria-pressed','true')
  } finally {host.remove()}
})

it('makes native provider setup directly actionable in Settings, not buried or duplicated in Advanced', () => {
  const host=document.createElement('div');document.body.appendChild(host)
  try {
    const open=vi.fn()
    render(<ChatWorkspace {...baseProps} navigationHost={host} inspector profile={{name:'CLI'}} showTeam={false}
      providerControls={<button type="button" onClick={open}>Manage native provider</button>}><div>Chat</div></ChatWorkspace>)
    fireEvent.click(screen.getByRole('button',{name:'Expand agent panel'}))
    const action=screen.getByRole('button',{name:'Manage native provider'})
    expect(action).toBeVisible()
    fireEvent.click(action)
    expect(open).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('Advanced'))
    expect(screen.getAllByRole('button',{name:'Manage native provider'})).toHaveLength(1)
  } finally {host.remove()}
})
