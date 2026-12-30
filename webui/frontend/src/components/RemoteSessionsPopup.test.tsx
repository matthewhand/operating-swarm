import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import RemoteSessionsPopup, { cleanRemoteUrl, isBrowsableRemote } from './RemoteSessionsPopup'
import type { RemoteConnection } from '../lib/api'

describe('REQ-118: RemoteSessionsPopup', () => {
  it('cleanRemoteUrl strips sensitive credentials from query string', () => {
    const raw = 'http://127.0.0.1:8802/chat?token=secret123&safe=val&api_key=mykey'
    const cleaned = cleanRemoteUrl(raw)
    expect(cleaned).not.toContain('secret123')
    expect(cleaned).not.toContain('mykey')
    expect(cleaned).toContain('safe=val')
  })

  it('isBrowsableRemote checks for http/https URLs', () => {
    expect(isBrowsableRemote({ id: '1', title: 'R1', base_url: 'http://localhost:8000' })).toBe(true)
    expect(isBrowsableRemote({ id: '2', title: 'R2', base_url: 'https://remote.example.com' })).toBe(true)
    expect(isBrowsableRemote({ id: '3', title: 'R3', base_url: '' })).toBe(false)
    expect(isBrowsableRemote({ id: '4', title: 'R4', base_url: 'invalid' })).toBe(false)
  })

  it('renders empty state when no browsable remotes are configured', () => {
    const onOpenSettings = vi.fn()
    const onClose = vi.fn()

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={onClose}
        remotes={[]}
        onOpenSettingsRemotes={onOpenSettings}
      />,
    )

    expect(screen.getByTestId('remotes-empty-state')).toBeInTheDocument()
    expect(screen.getByText('No remotes configured')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Configure in Settings'))
    expect(onClose).toHaveBeenCalled()
    expect(onOpenSettings).toHaveBeenCalled()
  })

  it('#933: a Manage Remotes affordance opens Settings → Remotes when remotes exist', () => {
    const onOpenSettings = vi.fn()
    const onClose = vi.fn()
    const remotes: RemoteConnection[] = [
      { id: 'omb', title: 'omb', base_url: 'http://127.0.0.1:8802' },
    ]

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={onClose}
        remotes={remotes}
        onOpenSettingsRemotes={onOpenSettings}
      />,
    )

    const manage = screen.getByTestId('manage-remotes-link')
    fireEvent.click(manage)
    expect(onClose).toHaveBeenCalled()
    expect(onOpenSettings).toHaveBeenCalled()
  })

  it('renders browsable remotes with clean URLs and OpenMousBot naming', () => {
    const remotes: RemoteConnection[] = [
      {
        id: 'omb',
        title: 'omb',
        base_url: 'http://127.0.0.1:8802?token=secret-token',
      },
      {
        id: 'hermes',
        title: 'Hermes Box',
        base_url: 'http://198.51.100.25:8801',
      },
    ]

    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={vi.fn()}
        remotes={remotes}
        onOpenSettingsRemotes={vi.fn()}
      />,
    )

    // OpenMousBot naming requirement (#409)
    expect(screen.getByText('OpenMousBot')).toBeInTheDocument()
    expect(screen.queryByText(/^omb$/i)).toBeNull()
    expect(screen.getByText('Hermes Box')).toBeInTheDocument()

    // Scoped to the session list: the popup also carries the #933
    // Manage Remotes menuitem, which is a button, not an <a>.
    const links = screen.getAllByRole('menuitem').filter(
      (el) => el.tagName === 'A',
    )
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute('target', '_blank')
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer')
    expect(links[0]).toHaveAttribute('href', 'http://127.0.0.1:8802/')
    expect(links[0].getAttribute('href')).not.toContain('secret-token')
  })

  it('closes on Escape key', () => {
    const onClose = vi.fn()
    render(
      <RemoteSessionsPopup
        isOpen={true}
        onClose={onClose}
        remotes={[]}
        onOpenSettingsRemotes={vi.fn()}
      />,
    )

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })

  it('closes on pointerdown outside', () => {
    const onClose = vi.fn()
    render(
      <div>
        <div data-testid="outside">Outside</div>
        <RemoteSessionsPopup
          isOpen={true}
          onClose={onClose}
          remotes={[]}
          onOpenSettingsRemotes={vi.fn()}
        />
      </div>,
    )

    fireEvent.pointerDown(screen.getByTestId('outside'))
    expect(onClose).toHaveBeenCalled()
  })
})

it('one instance switch menu includes SSH-only remotes without probing or guessing health',()=>{
  const change=vi.fn(), close=vi.fn()
  const remotes:RemoteConnection[]=[
    {id:'swarm-office',kind:'swarm',title:'Office Swarm',base_url:'http://office.local'},
    {id:'ssh-only',kind:'herdr',title:'Host bridge',base_url:'',transport:'ssh'},
    {id:'orca',kind:'orca',title:'Orca remote',base_url:'http://orca.local'},
  ]
  render(<RemoteSessionsPopup isOpen onClose={close} remotes={remotes}
    localInstanceTitle="Local Swarm" selectedInstanceId="swarm-office" onSwitchInstance={change}
    onOpenSettingsRemotes={vi.fn()}/>)
  const instances=screen.getByRole('group',{name:'Operating Swarm instances'})
  const remoteList=screen.getByRole('group',{name:'Configured remotes'})
  expect(within(instances).getByRole('menuitemradio',{name:/Office Swarm/})).toHaveAttribute('aria-checked','true')
  expect(within(remoteList).getByText('Host bridge')).toBeVisible()
  expect(within(remoteList).getAllByText('Unknown')).toHaveLength(2)
  expect(within(remoteList).queryByText('Office Swarm')).toBeNull()
  fireEvent.click(within(instances).getByRole('menuitemradio',{name:/Office Swarm/}))
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(within(instances).getByRole('menuitemradio',{name:/Local Swarm/}))
  expect(change).toHaveBeenCalledWith('')
  expect(close).toHaveBeenCalled()
})

it('never paints previous catalog identity or links after a failed read',()=>{
  const remotes:RemoteConnection[]=[
    {id:'swarm-previous',kind:'swarm',title:'Previous owner Swarm',base_url:'http://previous.invalid'},
    {id:'remote-previous',kind:'hermes',title:'Previous owner Hermes',base_url:'http://previous.invalid'},
  ]
  const change=vi.fn()
  render(<RemoteSessionsPopup isOpen onClose={vi.fn()} remotes={remotes} catalogState="error"
    selectedInstanceId="swarm-previous" onSwitchInstance={change} onOpenSettingsRemotes={vi.fn()}/>)
  expect(screen.queryByText('Previous owner Swarm')).not.toBeInTheDocument()
  expect(screen.queryByText('Previous owner Hermes')).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Configuration unavailable')
  expect(screen.queryByText('No remotes configured')).not.toBeInTheDocument()
})
