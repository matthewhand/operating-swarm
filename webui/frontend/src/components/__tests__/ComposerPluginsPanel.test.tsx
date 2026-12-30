import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComposerPluginsPanel } from '../ComposerPluginsPanel'
import { useAgentStore } from '../../lib/agent-store'
import * as currentAgentModule from '../../lib/currentAgent'
import * as chatPluginToolsModule from '../../lib/chatPluginTools'

describe('ComposerPluginsPanel (#2308, #2311)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders scope heading with agent display name and dismiss button (#2308, #2311)', async () => {
    vi.spyOn(currentAgentModule, 'useCurrentAgent').mockReturnValue({
      id: 'support',
      kind: 'api',
    })

    useAgentStore.setState({
      agents: [
        {
          agent_id: 'support',
          name: 'Support Agent',
          specialty: 'Support',
          color: '#000',
          icon: 'bot',
          type: 'api',
          customName: 'Customer Support',
          role: 'support',
        },
      ],
    })

    const onClose = vi.fn()
    render(<ComposerPluginsPanel onClose={onClose} />)

    await waitFor(() => {
      expect(screen.getByTestId('composer-plugins-heading')).toHaveTextContent(
        'Plugins · Customer Support',
      )
    })

    // Verify dismiss button exists and functions
    const closeBtn = screen.getByLabelText('Close plugins panel')
    expect(closeBtn).toBeInTheDocument()
    fireEvent.click(closeBtn)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes panel when Escape is pressed (#2311)', async () => {
    vi.spyOn(currentAgentModule, 'useCurrentAgent').mockReturnValue({
      id: 'support',
      kind: 'api',
    })

    const onClose = vi.fn()
    render(<ComposerPluginsPanel onClose={onClose} />)

    await waitFor(() => {
      expect(screen.getByTestId('composer-plugins-heading')).toBeInTheDocument()
    })

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('displays sample tools badge when using fixture catalog (#2308)', async () => {
    vi.spyOn(currentAgentModule, 'useCurrentAgent').mockReturnValue({
      id: 'coder',
      kind: 'api',
    })

    vi.spyOn(chatPluginToolsModule, 'loadPluginCatalog').mockResolvedValue({
      tools: [
        {
          id: 'test_tool',
          name: 'Code Search',
          description: 'Search repository code',
          serverId: 'code_srv',
          serverName: 'Code Server',
        },
      ],
      source: 'fixture',
    })

    render(<ComposerPluginsPanel onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText(/Sample tools/i)).toBeInTheDocument()
    })

    expect(screen.getByText(/Code Search/i)).toBeInTheDocument()
    expect(screen.getByText(/Search repository code/i)).toBeInTheDocument()
  })

  it('discloses technical server and scope details on demand (#2308)', async () => {
    vi.spyOn(currentAgentModule, 'useCurrentAgent').mockReturnValue({
      id: 'coder',
      kind: 'api',
    })

    vi.spyOn(chatPluginToolsModule, 'loadPluginCatalog').mockResolvedValue({
      tools: [],
      source: 'live',
    })

    render(<ComposerPluginsPanel onClose={vi.fn()} />)

    await waitFor(() => {
      expect(screen.getByText('Server and scope details')).toBeInTheDocument()
    })
    expect(screen.getByTestId('composer-plugins-source')).toBeInTheDocument()
  })
})
